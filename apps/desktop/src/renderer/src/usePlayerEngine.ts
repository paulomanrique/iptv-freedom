import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Account, StreamType } from "@iptv/contracts";
import mpegts from "mpegts.js";

// Pre-cache (buffer) presets for live playback via mpegts.js.
// stashInitialSize = initial buffer; latencyChasing trims the buffer to lower latency.
// Each preset label comes from i18n (player.buffer.<key>).
const BUFFER_PRESETS = {
  low: {
    enableStashBuffer: true,
    stashInitialSize: 384 * 1024,
    liveBufferLatencyChasing: true,
    liveBufferLatencyMaxLatency: 4.0,
    liveBufferLatencyMinRemain: 1.0,
  },
  balanced: {
    enableStashBuffer: true,
    stashInitialSize: 1024 * 1024,
    liveBufferLatencyChasing: false,
  },
  high: {
    enableStashBuffer: true,
    stashInitialSize: 4 * 1024 * 1024,
    liveBufferLatencyChasing: false,
  },
} as const;

export type BufferPreset = keyof typeof BUFFER_PRESETS;
export const BUFFER_ORDER: BufferPreset[] = ["low", "balanced", "high"];

const BUFFER_KEY = "iptvfreedom.bufferPreset";
const AUTO_KEY = "iptvfreedom.bufferAuto";
const AUTO_WINDOW_MS = 20000; // stall observation window
const AUTO_MAX_STALLS = 2; // stalls within the window before moving up a level

/** Anything the player can be pointed at: live channel, VOD, or a local file. */
export interface PlayerItem {
  account: Account;
  type: StreamType;
  id: string | number;
  ext?: string;
  name?: string;
  icon?: string | null;
  live?: boolean;
  /** Ready-made URL (local recording playback); skips Xtream URL resolution. */
  url?: string;
}

export interface PlayerStats {
  mbps: number;
  buffer: number;
  dropped: number;
}

/**
 * Owns playback for one item: resolves the source (live goes through the
 * main-process session proxy so playback and recording share one upstream
 * connection), drives mpegts.js/`<video>`, and tracks live statistics.
 *
 * The returned `videoRef` must be attached to a `<video>` that stays mounted —
 * unmounting it tears the stream down.
 */
export function usePlayerEngine(item: PlayerItem | Record<string, any> | null) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const statsRef = useRef<Record<string, any>>({}); // latest STATISTICS_INFO (speed in KB/s, etc.)
  const rebufferTimes = useRef<number[]>([]);
  const loadStamp = useRef(0);
  const sessionIdRef = useRef<string | null>(null);
  const sourceFailed = useRef(false);

  const recoveryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryCount = useRef(0);
  const recoveryScope = useRef<"player" | "source">("player");
  const closingSession = useRef<Promise<unknown>>(Promise.resolve());
  const [attempt, setAttempt] = useState(0);
  const [playerAttempt, setPlayerAttempt] = useState(0);
  const [stats, setStats] = useState<PlayerStats | null>(null);
  const [status, setStatus] = useState("loading"); // loading | playing | reconnecting | error
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [source, setSource] = useState<{ item: typeof item; attempt: number; url: string } | null>(
    null,
  );
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [auto, setAuto] = useState(() => localStorage.getItem(AUTO_KEY) !== "false");
  const [buffer, setBuffer] = useState<BufferPreset>(() => {
    const saved = localStorage.getItem(BUFFER_KEY);
    return localStorage.getItem(AUTO_KEY) !== "false"
      ? "low"
      : saved === "low" || saved === "high"
        ? saved
        : "balanced";
  });

  const isLive = Boolean(item?.live || item?.type === "live" || item?.ext === "ts");

  // Strip source URLs and credentials from diagnostics before showing/copying.
  const describeError = useCallback(
    (value: unknown): string => {
      let message = String(value instanceof Error ? value.message : value).replace(
        /(?:https?|file):\/\/[^\s"'<>]+/gi,
        "[source]",
      );
      for (const secret of [item?.account?.password, item?.account?.username]) {
        if (secret) message = message.split(String(secret)).join("[redacted]");
      }
      return message.slice(0, 1000);
    },
    [item],
  );

  const clearRecovery = useCallback((): void => {
    if (recoveryTimer.current !== null) clearTimeout(recoveryTimer.current);
    recoveryTimer.current = null;
  }, []);

  const reportError = useCallback(
    (message: string, recoverable = true, scope: "player" | "source" = "source"): void => {
      setError(message);
      if (!isLive || !recoverable) {
        clearRecovery();
        setStatus("error");
        return;
      }
      // The session poll may identify the upstream cause after a local media error.
      if (recoveryTimer.current !== null) {
        if (scope === "source") recoveryScope.current = "source";
        return;
      }
      if (recoveryCount.current >= 5) {
        setStatus("error");
        return;
      }
      const delay = Math.min(1500 * 2 ** recoveryCount.current, 15000);
      recoveryCount.current++;
      recoveryScope.current = scope;
      setStatus("reconnecting");
      recoveryTimer.current = setTimeout(() => {
        recoveryTimer.current = null;
        if (recoveryScope.current === "source") setAttempt((previous) => previous + 1);
        else setPlayerAttempt((previous) => previous + 1);
      }, delay);
    },
    [isLive, clearRecovery],
  );

  useEffect(() => {
    recoveryCount.current = 0;
    return clearRecovery;
  }, [item, clearRecovery]);

  // Only stable playback replenishes the retry budget, not a brief playing event.
  useEffect(() => {
    if (status !== "playing") return;
    const timer = setTimeout(() => {
      recoveryCount.current = 0;
    }, 30000);
    return () => clearTimeout(timer);
  }, [status, item]);

  const retry = (): void => {
    clearRecovery();
    recoveryCount.current = 0;
    setAttempt((previous) => previous + 1);
  };

  // Manual buffer selection (turns off automatic mode)
  const pickBuffer = (key: BufferPreset): void => {
    setAuto(false);
    localStorage.setItem(AUTO_KEY, "false");
    localStorage.setItem(BUFFER_KEY, key);
    setBuffer(key);
  };

  // Toggles automatic mode (starts at low latency and rises if it stalls)
  const toggleAuto = (): void => {
    const next = !auto;
    setAuto(next);
    localStorage.setItem(AUTO_KEY, String(next));
    if (next) {
      rebufferTimes.current = [];
      setBuffer("low");
    }
  };

  // Acquire the stream URL. Live goes through the main-process session proxy
  // (one upstream connection, shared with any recording); VOD uses the direct
  // URL. Reacquire on item changes or explicit retry, never on buffer changes.
  useEffect(() => {
    if (!item) return;
    let cancelled = false;
    sourceFailed.current = false;
    setSource(null);
    setStatus("loading");
    setError(null);

    async function acquire() {
      try {
        await closingSession.current;
        if (cancelled) return;
        if (item!.url) {
          // Already-resolved source (e.g. replaying a local recording).
          if (!cancelled) setSource({ item, attempt, url: item!.url });
        } else if (isLive) {
          const s = await window.api.live.open(item!.account, item!.id);
          if (cancelled) {
            await window.api.live.close(s.sessionId);
            return;
          }
          sessionIdRef.current = s.sessionId;
          setSessionId(s.sessionId);
          setSource({ item, attempt, url: s.url });
        } else {
          const url = await window.api.xtream.streamUrl(
            item!.account,
            item!.type,
            item!.id,
            item!.ext,
          );
          if (!cancelled) setSource({ item, attempt, url });
        }
      } catch (e: unknown) {
        if (!cancelled) {
          reportError(`Source: ${describeError(e)}`);
        }
      }
    }
    const acquired = acquire();

    return () => {
      cancelled = true;
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      setSessionId(null);
      // Closing detaches this player; an in-progress recording keeps the
      // upstream alive in the main process and continues in the background.
      closingSession.current = acquired
        .then(() => (sid ? window.api.live.close(sid) : undefined))
        .catch(() => {});
    };
  }, [item, attempt, isLive, describeError, reportError]);

  // Polling preserves errors that happen before the renderer receives the
  // session ID, unlike a one-shot IPC event during live.open().
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let pending = false;
    const check = async (): Promise<void> => {
      if (pending) return;
      pending = true;
      try {
        const failure = await window.api.live.failure(sessionId);
        if (!cancelled && sessionIdRef.current === sessionId && failure && !sourceFailed.current) {
          sourceFailed.current = true;
          const http = Number(/HTTP (\d+)/.exec(failure.detail || "")?.[1]);
          const recoverable =
            failure.code !== "http" || http >= 500 || http === 408 || http === 429;
          reportError(
            `${t(`player.failures.${failure.code}`)}${failure.detail ? ` (${failure.detail})` : ""}`,
            recoverable,
          );
        }
      } catch (e) {
        if (!cancelled) {
          reportError(`Diagnostics: ${describeError(e)}`);
        }
      } finally {
        pending = false;
      }
    };
    void check();
    const timer = setInterval(() => void check(), 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId, t, describeError, reportError]);

  // Build the player from the resolved URL. Rebuilds on buffer change WITHOUT
  // touching the live session, so changing the buffer never opens a 2nd
  // connection (important while recording).
  useEffect(() => {
    if (!item || !source || source.item !== item || source.attempt !== attempt) return;
    const playUrl = source.url;
    let mpegtsPlayer: ReturnType<typeof mpegts.createPlayer> | null = null;
    let cancelled = false;
    rebufferTimes.current = [];
    const video = videoRef.current;
    if (!video) return;

    let failed = false;
    let watchdog: ReturnType<typeof setTimeout>;
    const fail = (message: string, recoverable = true): void => {
      if (cancelled || failed) return;
      failed = true;
      clearTimeout(watchdog);
      reportError(message, recoverable, "player");
    };
    const armWatchdog = (): void => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => fail(t("player.failures.playbackTimeout")), 20000);
    };
    const onPlaying = (): void => {
      if (failed || cancelled || sourceFailed.current) return;
      clearTimeout(watchdog);
      clearRecovery();
      setStatus("playing");
    };
    const onWaiting = (): void => {
      if (failed || cancelled || sourceFailed.current) return;
      setStatus("loading");
      armWatchdog();
    };
    const onPause = (): void => clearTimeout(watchdog);
    const onMediaError = (): void => {
      const mediaError = video.error;
      if (!mediaError) return;
      const reason =
        ["", "aborted", "network", "decode", "unsupported"][mediaError.code] || "network";
      fail(
        `MediaError ${mediaError.code}: ${t(`player.failures.${reason}`)}${mediaError.message ? ` (${describeError(mediaError.message)})` : ""}`,
        mediaError.code !== 4,
      );
    };
    const onEnded = (): void => {
      clearTimeout(watchdog);
      if (isLive) fail(t("player.failures.ended"));
    };
    video.addEventListener("playing", onPlaying);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("play", onWaiting);
    video.addEventListener("pause", onPause);
    video.addEventListener("error", onMediaError);
    video.addEventListener("ended", onEnded);
    setError(null);
    setStatus("loading");
    armWatchdog();

    const play = (): void => {
      video.play().catch((e: unknown) => {
        if (e instanceof DOMException && e.name === "AbortError") return;
        fail(
          `Playback: ${describeError(e)}`,
          !(e instanceof DOMException && e.name === "NotAllowedError"),
        );
      });
    };
    try {
      if (isLive && mpegts.isSupported()) {
        const cfg = BUFFER_PRESETS[buffer] || BUFFER_PRESETS.balanced;
        mpegtsPlayer = mpegts.createPlayer(
          { type: "mpegts", isLive: true, url: playUrl },
          {
            lazyLoad: false,
            // Timestamp discontinuities in live feeds can make mpegts.js build
            // unbounded silence arrays and overflow push.apply's argument stack.
            fixAudioTimestampGap: false,
            ...cfg,
          },
        );
        mpegtsPlayer.attachMediaElement(video);
        mpegtsPlayer.on(mpegts.Events.ERROR, (type, detail, info) => {
          const extra = [info?.code, info?.msg].filter(Boolean).join(" · ");
          fail(
            `mpegts: ${describeError(type)} / ${describeError(detail)}${extra ? ` (${describeError(extra)})` : ""}`,
            ![401, 403, 404, 407].includes(Number(info?.code)),
          );
        });
        mpegtsPlayer.on(mpegts.Events.STATISTICS_INFO, (info) => {
          statsRef.current = info;
        });
        mpegtsPlayer.load();
        play();
      } else {
        video.src = playUrl;
        play();
      }
      loadStamp.current = Date.now();
    } catch (e: unknown) {
      fail(`Player: ${describeError(e)}`);
    }

    return () => {
      cancelled = true;
      clearTimeout(watchdog);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("play", onWaiting);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("error", onMediaError);
      video.removeEventListener("ended", onEnded);
      if (mpegtsPlayer) {
        try {
          mpegtsPlayer.destroy();
        } catch {
          /* noop */
        }
      }
      const v = video;
      if (v) {
        try {
          v.pause();
          v.removeAttribute("src");
          v.load();
        } catch {
          /* noop */
        }
      }
    };
  }, [
    item,
    source,
    buffer,
    isLive,
    t,
    describeError,
    attempt,
    playerAttempt,
    reportError,
    clearRecovery,
  ]);

  // Live statistics (download speed + buffer ahead)
  useEffect(() => {
    if (!item || !isLive) {
      setStats(null);
      return;
    }
    statsRef.current = {};
    const id = setInterval(() => {
      const v = videoRef.current;
      let ahead = 0;
      if (v && v.buffered && v.buffered.length) {
        for (let i = 0; i < v.buffered.length; i++) {
          if (v.currentTime >= v.buffered.start(i) && v.currentTime <= v.buffered.end(i)) {
            ahead = v.buffered.end(i) - v.currentTime;
            break;
          }
        }
      }
      const info = statsRef.current || {};
      // info.speed comes in KB/s; convert to Mbps
      const mbps = info.speed ? (info.speed * 8) / 1000 : 0;
      setStats({ mbps, buffer: ahead, dropped: info.droppedFrames || 0 });
    }, 1000);
    return () => clearInterval(id);
  }, [item, isLive]);

  // Automatic mode: raises the buffer level when it stalls too often
  useEffect(() => {
    if (!item || !isLive || !auto) return;
    const v = videoRef.current;
    if (!v) return;
    const onWaiting = () => {
      if (recoveryTimer.current !== null || sourceFailed.current) return;
      if (Date.now() - loadStamp.current < 3000) return; // ignore the initial buffering
      const now = Date.now();
      rebufferTimes.current = rebufferTimes.current.filter((ts) => now - ts < AUTO_WINDOW_MS);
      rebufferTimes.current.push(now);
      if (rebufferTimes.current.length >= AUTO_MAX_STALLS) {
        const i = BUFFER_ORDER.indexOf(buffer);
        if (i < BUFFER_ORDER.length - 1) {
          const next = BUFFER_ORDER[i + 1];
          rebufferTimes.current = [];
          setBuffer(next); // restart the stream with more buffer
          setNotice(t("player.autoBuffering", { label: t(`player.buffer.${next}`) }));
        }
      }
    };
    v.addEventListener("waiting", onWaiting);
    return () => v.removeEventListener("waiting", onWaiting);
  }, [item, isLive, auto, buffer, t]);

  // Hide the notice automatically
  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(null), 3500);
    return () => clearTimeout(id);
  }, [notice]);

  return {
    videoRef,
    status,
    error,
    stats,
    notice,
    isLive,
    sessionId,
    buffer,
    auto,
    pickBuffer,
    toggleAuto,
    retry,
  };
}

import { useState, useEffect, useCallback } from "react";
import type { Kind } from "@iptv/contracts";
import {
  loadFavorites,
  saveFavorites,
  isFavorite,
  toggleFavorite,
  FAVORITES_CHANGED,
  type FavoriteItem,
} from "./favorites";

// Keeps every view of an account's favorites synchronized with localStorage.
export function useFavorites(accountId: string | null) {
  const [favorites, setFavorites] = useState<FavoriteItem[]>(() => loadFavorites(accountId));

  useEffect(() => {
    const refresh = (): void => setFavorites(loadFavorites(accountId));
    refresh();
    window.addEventListener(FAVORITES_CHANGED, refresh);
    return () => window.removeEventListener(FAVORITES_CHANGED, refresh);
  }, [accountId]);

  const isFav = useCallback(
    (kind: Kind, id: string | number) => isFavorite(favorites, kind, id),
    [favorites],
  );

  const toggle = useCallback(
    (item: FavoriteItem) => {
      const next = toggleFavorite(loadFavorites(accountId), item);
      saveFavorites(accountId, next);
      setFavorites(next);
    },
    [accountId],
  );

  return { favorites, isFav, toggle };
}

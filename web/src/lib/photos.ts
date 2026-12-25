import { useEffect } from 'react';
import { infiniteQueryOptions, queryOptions, useQuery } from '@tanstack/react-query';
import type { PhotosPage } from '@netfish/shared';
import { api } from '../api';

/** The top of Photos (the libraries, or what's in the only one): for the menu and Home. */
export const photosTopQuery = queryOptions({ queryKey: ['photos', ''], queryFn: () => api.photos(), staleTime: 10 * 60_000 });
export const usePhotosTop = () => useQuery(photosTopQuery);

/** Any photo library at all (Jellyfin's Photos or Home videos) with something in it. */
export const hasPhotos = (top?: PhotosPage): top is PhotosPage => Boolean(top && (top.folders.length || top.photos.length));

/**
 * Whether Photos is in the menu: as it was last time on this device until the server answers
 * (a slow Jellyfin takes seconds), so the menu doesn't change under your hand.
 */
export function usePhotosInMenu(userId: string): boolean {
  const top = usePhotosTop().data;
  const key = `netfish.photos.${userId}`;
  const now = top && hasPhotos(top);
  useEffect(() => {
    if (now === undefined) return;
    try {
      if (now) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch {
      /* storage blocked */
    }
  }, [key, now]);
  if (now !== undefined) return now;
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

/** A folder (or the top), a page at a time; the top is kept while Netfish is open, so it's there at once (lib/preload.ts). */
export const photosQuery = (id = '') =>
  infiniteQueryOptions({
    queryKey: ['photos', id, 'pages'],
    queryFn: ({ pageParam }) => api.photos(id || undefined, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.photos.length, 0);
      return loaded < last.total ? loaded : undefined;
    },
    ...(id ? {} : { gcTime: Infinity }),
  });

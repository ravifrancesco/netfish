import type { Photo, PhotosPage } from '@netfish/shared';
import type { SessionUser } from '../auth';
import { jellyfin, ticksToSeconds, type JfItemsResult } from '../clients/jellyfin';
import { HOUR, MINUTE, TTLCache } from '../lib/cache';
import { keptAnswers } from '../lib/kept';
import { jfImage, JF_PREFIX } from '../lib/images';
import { HttpError } from '../lib/upstream';

/** Jellyfin's libraries of photos (and home videos, which hold photos too). */
const KINDS = new Set(['photos', 'homevideos']);
const PAGE = 120;
const NONE: JfItemsResult = { Items: [], TotalRecordCount: 0 };

const libraries = new TTLCache<Array<{ id: string; name: string; cover?: string }>>(100);
/** The person's photo libraries, kept a few minutes. */
export const photoLibraries = (user: SessionUser) =>
  libraries.wrap(user.id, 5 * MINUTE, async () =>
    (await jellyfin.views(user.token, user.id)).Items.filter((v) => KINDS.has(v.CollectionType ?? '')).map((v) => ({
      id: v.Id,
      name: v.Name,
      cover: jfImage(v.Id, 'Primary', v.ImageTags?.Primary, { maxWidth: 640 }),
    })),
  );

/** The photo's own file: Jellyfin can know a photo without having a picture of it (its own pages do the same). */
const original = (id: string) => `${JF_PREFIX}/Items/${id}/File`;

const covers = new TTLCache<string | undefined>(2000);
/** An album without a cover: a photo from it. */
const coverFrom = (user: SessionUser, id: string) =>
  covers
    .wrap(`${user.id}-${id}`, HOUR, async () => {
      const [p] = (await jellyfin.items(user.token, { userId: user.id, parentId: id, recursive: true, includeItemTypes: 'Photo', limit: 1, enableImageTypes: 'Primary', enableUserData: false })).Items;
      return p && (jfImage(p.Id, 'Primary', p.ImageTags?.Primary, { maxWidth: 640 }) ?? original(p.Id));
    })
    .catch(() => undefined);

/**
 * A folder of a photo library: its albums and folders by name, then its photos and videos, newest
 * first, a page at a time (`start`). At the top, the libraries, or with only one, what's in it.
 */
export async function photos(user: SessionUser, folderId: string | undefined, start = 0): Promise<PhotosPage> {
  const all = await photoLibraries(user);
  if (!all.length) return { folders: [], photos: [], total: 0 };
  if (!folderId && all.length > 1) return { folders: all, photos: [], total: 0 };
  const id = folderId ?? all[0].id;
  const fields = 'Width,Height,DateCreated,PremiereDate,ChildCount';
  const library = all.some((l) => l.id === id);
  const [folder, above, folders, files] = await Promise.all([
    jellyfin.item(user.token, user.id, id),
    // An album's own ParentId can be the folder on disk; its ancestors lead to the library.
    library ? [] : jellyfin.ancestors(user.token, user.id, id).catch(() => []),
    start
      ? NONE
      : jellyfin.items(user.token, { userId: user.id, parentId: id, filters: 'IsFolder', sortBy: 'SortName', fields, enableImageTypes: 'Primary', imageTypeLimit: 1 }),
    jellyfin.items(user.token, {
      userId: user.id,
      parentId: id,
      filters: 'IsNotFolder',
      mediaTypes: 'Photo,Video',
      sortBy: 'PremiereDate,DateCreated,SortName',
      sortOrder: 'Descending',
      startIndex: start,
      limit: PAGE,
      fields,
      enableImageTypes: 'Primary',
      imageTypeLimit: 1,
      enableUserData: false,
    }),
  ]);
  // Asked what's in something that isn't a folder, Jellyfin answers with the whole library.
  if (folder.IsFolder === false) throw new HttpError(404, 'Not found');
  const albums = await Promise.all(
    folders.Items.map(async (f) => ({
      id: f.Id,
      name: f.Name,
      cover: jfImage(f.Id, 'Primary', f.ImageTags?.Primary, { maxWidth: 640 }) ?? (await coverFrom(user, f.Id)),
      ...(f.ChildCount !== undefined ? { count: f.ChildCount } : {}),
    })),
  );
  return {
    // Up: to the folder above, within the library (above a library: the libraries, or Home).
    folder: { id, name: folder.Name, ...(above[0] ? { parentId: above[0].Id } : {}) },
    folders: albums,
    photos: files.Items.map(
      (p): Photo => ({
        id: p.Id,
        name: p.Name,
        thumb: jfImage(p.Id, 'Primary', p.ImageTags?.Primary, { maxWidth: 480 }) ?? (p.MediaType === 'Video' ? undefined : original(p.Id)),
        full: p.MediaType === 'Video' ? undefined : (jfImage(p.Id, 'Primary', p.ImageTags?.Primary, { maxWidth: 2560 }) ?? original(p.Id)),
        ...(p.MediaType === 'Video' ? { video: true } : {}),
        date: p.PremiereDate ?? p.DateCreated,
        width: p.Width,
        height: p.Height,
        ...(p.MediaType === 'Video' && p.RunTimeTicks ? { seconds: ticksToSeconds(p.RunTimeTicks) } : {}),
      }),
    ),
    total: files.TotalRecordCount,
  };
}

const known = keptAnswers<boolean>('photos', () => 10 * MINUTE);
/**
 * Whether someone has photos, for the menu: as last known, at once, and looked up again in the
 * background. The very first time it's waited for, but not for long.
 */
export const photosKnown = (user: SessionUser): Promise<boolean | undefined> =>
  Promise.race([
    known(user.id, async () => {
      const top = await photos(user, undefined);
      return top.folders.length + top.photos.length > 0;
    }),
    new Promise<undefined>((done) => setTimeout(done, 1500, undefined)),
  ]).catch(() => undefined);

import fs from 'node:fs';
import path from 'node:path';
import type { NotFoundItem, NotFoundLook, NotFoundResponse } from '@netfish/shared';
import type { SessionUser } from '../auth';
import { config, has } from '../config';
import { radarr, sonarr, type ArrRelease } from '../clients/arr';
import { settle } from '../lib/async';
import { log } from '../lib/log';
import { writeJson } from '../lib/storage';
import { radarrMovie, sonarrSeries } from './arrLookup';
import { goneKeys } from './manage';
import { listRequests } from './requests';

/**
 * Couldn't find (Settings, admins): what people asked for that nothing has been found for. Out
 * already (not waiting for its release), approved, nothing downloading, not (all) here, asked for
 * more than 6 hours ago. Look again searches each once more, through Radarr or Sonarr, and keeps
 * what came back (shown, and said in the log): nobody had a copy, or copies none of which were
 * wanted, and why.
 */

const AFTER = 6 * 3600_000;
const FILE = path.join(config.dataDir, 'not-found.json');

let looks: Record<string, NotFoundLook> = (() => {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8')) as Record<string, NotFoundLook>;
  } catch {
    return {};
  }
})();
const save = () => {
  try {
    writeJson(FILE, looks);
  } catch {
    /* shown again next time */
  }
};

/** Still to look again for, in order. */
const queue = new Map<string, NotFoundItem>();

async function stuck(user: SessionUser): Promise<NotFoundItem[]> {
  if (!has.seerr()) return [];
  const [requests, gone] = await Promise.all([listRequests(user, 'all'), settle(goneKeys(user), new Set<string>())]);
  const now = Date.now();
  // One line each, however many times it was asked for.
  const seen = new Set<string>();
  const items = requests.flatMap((r): NotFoundItem[] => {
    const key = `${r.mediaType}-${r.tmdbId}`;
    if (r.requestStatus !== 'approved' || r.status === 'available' || r.download || r.notOut || gone.has(key) || seen.has(key)) return [];
    if (now - Date.parse(r.createdAt) < AFTER) return [];
    seen.add(key);
    return [{ key, mediaType: r.mediaType, tmdbId: r.tmdbId, tvdbId: r.tvdbId, title: r.title, year: r.year, poster: r.poster, requestedBy: r.requestedBy, since: r.createdAt, seasons: r.seasons, look: looks[key] }];
  });
  // A show partly here: only when a season asked for is still missing episodes.
  const missing = await Promise.all(items.map(async (i) => (i.mediaType === 'movie' ? true : (await missingSeasons(i)) !== 0)));
  return items.filter((_, n) => missing[n]);
}

/** The seasons asked for that Sonarr is missing episodes of (undefined: Sonarr doesn't have the show). */
async function missingSeasons(item: NotFoundItem) {
  const series = await settle(sonarrSeries(item.tvdbId), null);
  if (!series) return undefined;
  return (series.seasons ?? []).filter(
    (s) => s.seasonNumber > 0 && s.monitored && (!item.seasons?.length || item.seasons.includes(s.seasonNumber)) && (s.statistics?.episodeFileCount ?? 0) < (s.statistics?.episodeCount ?? 0),
  ).length;
}

export async function notFound(user: SessionUser): Promise<NotFoundResponse> {
  const items = await stuck(user);
  // Found since, or no longer stuck: what was said about them goes.
  const keys = new Set(items.map((i) => i.key));
  const before = Object.keys(looks).length;
  looks = Object.fromEntries(Object.entries(looks).filter(([k]) => keys.has(k)));
  if (Object.keys(looks).length !== before) save();
  return { items: items.map((i) => ({ ...i, look: looks[i.key] })), looking: [...queue.keys()] };
}

/** What a search brought back: how many copies, how many wanted, and the main reasons the rest weren't. */
function counted(releases: ArrRelease[]): Pick<NotFoundLook, 'copies' | 'wanted' | 'reasons'> {
  const reasons = new Map<string, number>();
  for (const r of releases) if (r.rejected) for (const why of new Set(r.rejections ?? [])) reasons.set(why, (reasons.get(why) ?? 0) + 1);
  return {
    copies: releases.length,
    wanted: releases.filter((r) => !r.rejected).length,
    reasons: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([why, n]) => ({ why, n })),
  };
}

/** The log's line for it. */
function told(look: NotFoundLook): string {
  if (look.unknown) return `${look.unknown === 'radarr' ? 'Radarr' : 'Sonarr'} doesn't have it`;
  if (look.allThere) return 'Sonarr has every episode asked for';
  if (look.wanted) return `found ${look.wanted} of ${look.copies} copies wanted: downloading the best`;
  if (!look.copies) return 'nobody has a copy';
  return `${look.copies} copies, none wanted: ${look.reasons.map((r) => `${r.why} (${r.n})`).join('; ')}`;
}

async function lookAgainFor(item: NotFoundItem, by: string) {
  let look: NotFoundLook;
  if (item.mediaType === 'movie') {
    const movie = await radarrMovie(item.tmdbId);
    if (!movie) look = { at: Date.now(), copies: 0, wanted: 0, reasons: [], unknown: 'radarr' };
    else {
      look = { at: Date.now(), ...counted(await radarr.releases(movie.id)) };
      // Radarr picks the best of what it may take.
      if (look.wanted) await radarr.search([movie.id]);
    }
  } else {
    const series = await sonarrSeries(item.tvdbId);
    if (!series) look = { at: Date.now(), copies: 0, wanted: 0, reasons: [], unknown: 'sonarr' };
    else {
      const missing = (series.seasons ?? []).filter(
        (s) => s.seasonNumber > 0 && s.monitored && (!item.seasons?.length || item.seasons.includes(s.seasonNumber)) && (s.statistics?.episodeFileCount ?? 0) < (s.statistics?.episodeCount ?? 0),
      );
      const all: ArrRelease[] = [];
      for (const s of missing) {
        const releases = await sonarr.releases(series.id, s.seasonNumber);
        all.push(...releases);
        if (releases.some((r) => !r.rejected)) await sonarr.searchSeason(series.id, s.seasonNumber);
      }
      look = { at: Date.now(), ...counted(all), ...(missing.length ? {} : { allThere: true }) };
    }
  }
  looks[item.key] = look;
  save();
  log.info('not found', `${by} looked again for "${item.title}"${item.year ? ` (${item.year})` : ''}: ${told(look)}`);
}

/** Look again for one (its key) or all of them, one at a time (indexers don't like a flood). */
export async function lookAgain(user: SessionUser, key?: string): Promise<NotFoundResponse> {
  const items = await stuck(user);
  const idle = !queue.size;
  for (const i of items) if ((!key || i.key === key) && !queue.has(i.key)) queue.set(i.key, i);
  if (idle && queue.size) {
    void (async () => {
      for (const [k, next] of queue) {
        await settle(lookAgainFor(next, user.name), undefined, (err) => log.warn('not found', `Looking again for "${next.title}" failed`, err));
        queue.delete(k);
      }
    })();
  }
  return { items: items.map((i) => ({ ...i, look: looks[i.key] })), looking: [...queue.keys()] };
}

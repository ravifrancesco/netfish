import { has } from '../config';
import { radarr, radarr2, sonarr, sonarr2, type RadarrMovie, type SonarrSeries } from '../clients/arr';
import { onConnectionChange } from '../connections';
import { MINUTE, TTLCache } from '../lib/cache';

/** Find the Radarr movie / Sonarr series behind a TMDB/TVDB id (cached). */

const movies = new TTLCache<RadarrMovie | null>(500);
const seconds = new TTLCache<RadarrMovie | null>(500);
const series = new TTLCache<SonarrSeries | null>(500);
const secondShows = new TTLCache<SonarrSeries | null>(500);
onConnectionChange((id) => {
  if (id === 'radarr') movies.clear();
  if (id === 'radarr2') seconds.clear();
  if (id === 'sonarr') series.clear();
  if (id === 'sonarr2') secondShows.clear();
});

export function radarrMovie(tmdbId: number): Promise<RadarrMovie | null> {
  if (!has.radarr()) return Promise.resolve(null);
  return movies.wrap(String(tmdbId), 2 * MINUTE, async () => (await radarr.movieByTmdb(tmdbId)) ?? null);
}

/** The same movie in the second Radarr, if there is one. */
export function secondMovie(tmdbId: number): Promise<RadarrMovie | null> {
  if (!has.radarr2()) return Promise.resolve(null);
  return seconds.wrap(String(tmdbId), 2 * MINUTE, async () => (await radarr2.movieByTmdb(tmdbId)) ?? null);
}

export function sonarrSeries(tvdbId: number | undefined): Promise<SonarrSeries | null> {
  if (!has.sonarr() || !tvdbId) return Promise.resolve(null);
  return series.wrap(String(tvdbId), 10 * MINUTE, async () => (await sonarr.seriesByTvdb(tvdbId)) ?? null);
}

/** The same show in the second Sonarr, if there is one. */
export function secondSeries(tvdbId: number | undefined): Promise<SonarrSeries | null> {
  if (!has.sonarr2() || !tvdbId) return Promise.resolve(null);
  return secondShows.wrap(String(tvdbId), 10 * MINUTE, async () => (await sonarr2.seriesByTvdb(tvdbId)) ?? null);
}

export function forgetRadarrMovie(tmdbId: number) {
  movies.delete(String(tmdbId));
  seconds.delete(String(tmdbId));
}

export function forgetSonarrSeries(tvdbId: number | undefined) {
  if (!tvdbId) return;
  series.delete(String(tvdbId));
  secondShows.delete(String(tvdbId));
}

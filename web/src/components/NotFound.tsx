import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SearchX, RotateCw } from 'lucide-react';
import type { NotFoundItem, NotFoundResponse } from '@netfish/shared';
import { api } from '../api';
import { ago } from '../lib/format';
import { Img, Spinner, useToast } from './ui';
import { t, tn } from '../i18n';

/** What looking again found last time, in a line. */
function said(i: NotFoundItem): string {
  const l = i.look;
  if (!l) return t('Asked for by {name} {when}', { name: i.requestedBy, when: ago(i.since) });
  const when = ago(new Date(l.at).toISOString());
  if (l.unknown) return `${l.unknown === 'radarr' ? t("Radarr doesn't have it") : t("Sonarr doesn't have it")} · ${when}`;
  if (l.allThere) return `${t('Sonarr has every episode')} · ${when}`;
  if (l.wanted) return `${t('Found a copy: downloading')} · ${when}`;
  if (!l.copies) return `${t('Nobody has a copy')} · ${when}`;
  const reasons = l.reasons.map((r) => `${r.why} (${r.n})`).join('; ');
  return `${tn(l.copies, '{n} copy, none wanted', '{n} copies, none wanted')}: ${reasons} · ${when}`;
}

/**
 * Settings, for admins: what people asked for that nothing has been found for in hours, with Look
 * again (one, or all of them one at a time). Shown only when there's something.
 */
export function NotFound() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({
    queryKey: ['not-found'],
    queryFn: api.notFound,
    refetchInterval: (query) => (query.state.data?.looking.length ? 3000 : false),
  });
  const look = useMutation({
    mutationFn: (key?: string) => api.lookAgain(key),
    onSuccess: (r: NotFoundResponse) => qc.setQueryData(['not-found'], r),
    onError: (err) => toast('error', (err as Error).message),
  });
  const items = q.data?.items ?? [];
  const looking = new Set(q.data?.looking ?? []);
  if (!items.length) return null;
  return (
    <section className="panel" id="not-found">
      <h2>{t("Couldn't find")}</h2>
      <p className="muted small">{t('Asked for more than 6 hours ago, out already, and nothing found for it yet. Look again searches once more; what it finds shows under each.')}</p>
      <div className="cleanup">
        <div className="cleanup__head">
          <SearchX size={18} />
          <strong>{tn(items.length, '{n} title', '{n} titles')}</strong>
          <span className="spacer" />
          <button className="btn btn--ghost btn--sm" disabled={look.isPending || looking.size > 0} onClick={() => look.mutate(undefined)}>
            {looking.size ? <Spinner size={15} /> : <RotateCw size={15} />} {looking.size ? tn(looking.size, 'Looking · one to go', 'Looking · {n} to go') : t('Look again')}
          </button>
        </div>
        <ul className="bigs">
          {items.map((i) => (
            <li key={i.key} className="big">
              <Img src={i.poster} className="big__poster" fallback={<span>{i.title[0]}</span>} />
              <span className="big__title">
                <Link to={`/title/${i.mediaType}/${i.tmdbId}`} className="name-link">
                  {i.title}
                </Link>{' '}
                {i.year && <span className="muted">({i.year})</span>}
                <span className="big__why muted small">{said(i)}</span>
              </span>
              {looking.has(i.key) ? (
                <Spinner size={16} />
              ) : (
                <button className="link-btn small" disabled={look.isPending || looking.size > 0} onClick={() => look.mutate(i.key)}>
                  {t('Look again')}
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

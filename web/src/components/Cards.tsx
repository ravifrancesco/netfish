import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ChevronLeft, ChevronRight, Info, Play, X } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import type { Card, Row as RowData } from '@netfish/shared';
import { duration, titleHref } from '../lib/format';
import { Img, Progress, StatusChip } from './ui';
import { t } from '../i18n';
import { isTV } from '../lib/tv';

/** Jellyfin has no poster for it, or can't give it: TMDB's, else the title. */
function OtherPoster({ card }: { card: Card }) {
  const name = <span className="card__fallback">{card.title}</span>;
  return card.tmdbId ? <Img src={`/api/poster/${card.mediaType}/${card.tmdbId}`} className="card__img" fallback={name} /> : name;
}

/** `markAvailable`: say which titles are on the server (search, a person's page), where not all of them are. */
export function PosterCard({ card, showLength, markAvailable }: { card: Card; showLength?: boolean; markAvailable?: boolean }) {
  const downloading = card.downloadProgress !== undefined && card.status !== 'available';
  return (
    <Link to={titleHref(card)} className="card" aria-label={`${card.title}${card.year ? ` (${card.year})` : ''}${card.subtitle ? `. ${card.subtitle}` : ''}`}>
      <div className="card__frame">
        <Img src={card.poster} className="card__img" fallback={<OtherPoster card={card} />} />
        <div className="card__chip">
          <StatusChip status={card.status} progress={card.downloadProgress} compact showAvailable={markAvailable} />
        </div>
        {downloading && <Progress value={card.downloadProgress!} className="card__bar" />}
        {showLength && card.runtimeMinutes && <span className="card__length">{duration(card.runtimeMinutes * 60)}</span>}
        <div className="card__hover">
          <span className="card__hover-title">{card.title}</span>
          {card.year && <span className="card__hover-year">{card.year}</span>}
          {card.subtitle && <span className="card__hover-note">{card.subtitle}</span>}
        </div>
      </div>
    </Link>
  );
}

/** Continue watching: plays straight away; the (i) goes to the details page. */
export function WideCard({ card }: { card: Card }) {
  return (
    <div className="wide">
      <Link to={card.playItemId ? `/watch/${card.playItemId}` : titleHref(card)} className="wide__frame" aria-label={t('Play {title}', { title: card.title })}>
        <Img src={card.thumb ?? card.backdrop} className="wide__img" fallback={<span className="card__fallback">{card.title}</span>} />
        <span className="wide__play" aria-hidden="true">
          <Play size={22} fill="currentColor" />
        </span>
        {card.progress !== undefined && <Progress value={card.progress} tone="watch" className="wide__bar" />}
      </Link>
      <div className="wide__meta">
        <div className="wide__text">
          <span className="wide__title">{card.title}</span>
          {card.subtitle && <span className="wide__subtitle">{card.subtitle}</span>}
        </div>
        <Link to={titleHref(card)} className="icon-btn icon-btn--sm" aria-label={t('More about {title}', { title: card.title })}>
          <Info size={18} />
        </Link>
        {card.jellyfinId && <HideFromContinue id={card.jellyfinId} title={card.title} />}
      </div>
    </div>
  );
}

/** Takes it off Continue Watching until it's played again. */
function HideFromContinue({ id, title }: { id: string; title: string }) {
  const qc = useQueryClient();
  const hide = useMutation({
    mutationFn: () => api.hideFromContinue(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['home'] }),
  });
  return (
    <button
      type="button"
      className="icon-btn icon-btn--sm"
      disabled={hide.isPending}
      onClick={() => hide.mutate()}
      aria-label={t('Remove {title} from Continue Watching', { title })}
      title={t('Remove from Continue Watching')}
    >
      <X size={18} />
    </button>
  );
}

export function Row({ row }: { row: RowData }) {
  const track = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  const update = () => {
    const el = track.current;
    if (!el) return;
    setEdges({ left: el.scrollLeft > 4, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 4 });
  };
  useEffect(() => {
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [row.items.length]);

  const page = (dir: 1 | -1) => track.current?.scrollBy({ left: dir * track.current.clientWidth * 0.85, behavior: 'smooth' });

  return (
    <section className={`row row--${row.style}`}>
      <div className="row__head">
        <h2 className="row__title">{row.title}</h2>
        {row.href && (
          <Link to={row.href} className="row__more">
            {t('See all')} <ChevronRight size={16} />
          </Link>
        )}
      </div>
      <div className="row__viewport">
        {edges.left && (
          <button className="row__arrow row__arrow--left" onClick={() => page(-1)} aria-label={t('Scroll left')} tabIndex={-1}>
            <ChevronLeft size={32} />
          </button>
        )}
        <div className="row__track" ref={track} onScroll={update}>
          {row.items.map((card) =>
            row.style === 'wide' ? <WideCard key={card.key + (card.playItemId ?? '')} card={card} /> : <PosterCard key={card.key} card={card} />,
          )}
        </div>
        {edges.right && (
          <button className="row__arrow row__arrow--right" onClick={() => page(1)} aria-label={t('Scroll right')} tabIndex={-1}>
            <ChevronRight size={32} />
          </button>
        )}
      </div>
    </section>
  );
}

/** `showLength`: each poster shows its length (when the list is sorted by it). */
export function Grid({ cards, showLength, markAvailable }: { cards: Card[]; showLength?: boolean; markAvailable?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const near = useNearbyRows(box, cards.length);
  return (
    <div ref={box} className="grid">
      {near.above > 0 && <div className="grid__room" style={{ height: near.above }} aria-hidden />}
      {cards.slice(near.from, near.to).map((card) => (
        <PosterCard key={card.key} card={card} showLength={showLength} markAvailable={markAvailable} />
      ))}
      {near.below > 0 && <div className="grid__room" style={{ height: near.below }} aria-hidden />}
    </div>
  );
}

/** Grids longer than this draw only the rows on screen and a few screens' worth round them. */
const LONG = 120;
const AROUND = 6;

/**
 * A long grid's cards near the screen (from, to) and the room kept for the rows above and below
 * them, so a library of thousands opens at once and scrolls (and its scrollbar drags) evenly. Not
 * on TVs: the remote moves from card to card, and every card stays there for it.
 */
function useNearbyRows(box: React.RefObject<HTMLDivElement | null>, count: number) {
  const long = count > LONG && !isTV();
  const [near, setNear] = useState({ from: 0, to: Math.min(count, 60), above: 0, below: 0 });
  useEffect(() => {
    const grid = box.current;
    if (!long || !grid) return;
    // What scrolls: a box inside the page, else the page itself (the window).
    let scroller: HTMLElement | null = grid.parentElement;
    while (scroller && scroller !== document.body && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (scroller === document.body) scroller = null;
    let frame = 0;
    const update = () => {
      frame = 0;
      const drawn = grid.querySelectorAll<HTMLElement>(':scope > :not(.grid__room)');
      if (!drawn.length) return;
      // Columns: the cards on the first drawn row; a row's height: from one row to the next.
      const first = drawn[0].offsetTop;
      let cols = 0;
      while (cols < drawn.length && drawn[cols].offsetTop === first) cols++;
      const gap = parseFloat(getComputedStyle(grid).rowGap) || 0;
      const pitch = drawn[0].offsetHeight + gap;
      if (!cols || pitch < 20) return;
      const rows = Math.ceil(count / cols);
      const top = grid.getBoundingClientRect().top - (scroller ? scroller.getBoundingClientRect().top : 0);
      const height = scroller?.clientHeight ?? window.innerHeight;
      const firstRow = Math.max(0, Math.floor(-top / pitch) - AROUND);
      const lastRow = Math.min(rows, Math.ceil((height - top) / pitch) + AROUND);
      const from = firstRow * cols;
      const to = Math.min(count, Math.max(lastRow, firstRow + 1) * cols);
      const above = firstRow ? firstRow * pitch - gap : 0;
      const below = lastRow < rows ? (rows - lastRow) * pitch - gap : 0;
      setNear((n) => (n.from === from && n.to === to && n.above === above && n.below === below ? n : { from, to, above, below }));
    };
    const soon = () => void (frame ||= requestAnimationFrame(update));
    update();
    (scroller ?? window).addEventListener('scroll', soon, { passive: true });
    window.addEventListener('resize', soon);
    return () => {
      cancelAnimationFrame(frame);
      (scroller ?? window).removeEventListener('scroll', soon);
      window.removeEventListener('resize', soon);
    };
  }, [box, long, count]);
  return long ? near : { from: 0, to: count, above: 0, below: 0 };
}


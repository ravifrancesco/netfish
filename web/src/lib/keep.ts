import { dehydrate, hydrate, type DehydratedState, type Query, type QueryClient } from '@tanstack/react-query';
import { desktop } from './desktop';

/**
 * In the apps only (a browser keeps nothing of Netfish's): the pages as they were last time, kept
 * on this device for the person signed in. Netfish opens on them at once (Home, the library, the
 * guide, the titles seen lately) and brings them up to date as the server answers. Gone when they
 * sign out; another person signing in starts afresh.
 *
 * Each page is kept on its own in the browser's database (a library's pages are more than plain
 * storage allows), read as Netfish starts, so it's ready when pages draw.
 */

const DB = 'netfish';
const STORE = 'pages';
const WHO = 'netfish.pages.who';
/** Kept whole. */
const LISTS = new Set(['config', 'home', 'library', 'requests', 'channels', 'removed']);
/** Kept for the ones seen most recently. */
const PAGES = new Set(['title', 'season', 'person', 'ratings']);
const RECENT = 60;

type Kept = { who: string; at: number; query: DehydratedState['queries'][number] };

const isApp = () => Boolean(desktop());
/** Photos: its first page only. */
const photosTop = (q: Query) => q.queryKey[0] === 'photos' && q.queryKey[1] === '';
const kind = (q: Query) => String(q.queryKey[0]);

function open(): Promise<IDBDatabase> {
  return new Promise((done, fail) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => done(req.result);
    req.onerror = () => fail(req.error);
  });
}
let db: Promise<IDBDatabase> | undefined;
const base = () => (db ??= open().catch((err: unknown) => ((db = undefined), Promise.reject(err))));

async function all(): Promise<Kept[]> {
  const d = await base();
  return new Promise((done) => {
    const req = d.transaction(STORE).objectStore(STORE).getAll();
    req.onsuccess = () => done(req.result as Kept[]);
    req.onerror = () => done([]);
  });
}
async function write(change: (store: IDBObjectStore) => void) {
  const d = await base();
  await new Promise<void>((done) => {
    const tx = d.transaction(STORE, 'readwrite');
    change(tx.objectStore(STORE));
    tx.oncomplete = tx.onerror = tx.onabort = () => done();
  });
}

// Read as soon as Netfish starts, for whoever was signed in last: by the time they're known, it's here.
let early: Promise<Kept[]> | undefined;
try {
  if (isApp() && localStorage.getItem(WHO)) early = all().catch(() => []);
} catch {
  /* storage blocked */
}

let stop: (() => void) | undefined;

/** Opens on what this person saw last time, and keeps what they see from now on. */
export function keepPages(client: QueryClient, userId: string) {
  stop?.();
  if (!isApp()) return;
  let who: string | null = null;
  try {
    who = localStorage.getItem(WHO);
    localStorage.setItem(WHO, userId);
  } catch {
    /* blocked */
  }
  if (who === userId) {
    void (early ?? all())
      .then((kept) => {
        const queries = kept.filter((k) => k.who === userId).map((k) => k.query);
        // Only over what's older: a page the server answered meanwhile stays as it is.
        if (queries.length) hydrate(client, { mutations: [], queries });
      })
      .catch(() => undefined);
  } else void write((s) => s.clear()).catch(() => undefined);
  early = undefined;

  const due = new Map<string, Query>();
  let timer: number | undefined;
  const save = () => {
    timer = undefined;
    const now = new Set(due.values());
    due.clear();
    const state = dehydrate(client, { shouldDehydrateQuery: (q) => now.has(q) && q.state.status === 'success' });
    void write((s) => {
      for (const query of state.queries) s.put({ who: userId, at: query.state.dataUpdatedAt, query } satisfies Kept, query.queryHash);
    })
      .then(prune)
      .catch(() => undefined);
  };
  const unsubscribe = client.getQueryCache().subscribe((e) => {
    if (e.type !== 'updated' || e.action.type !== 'success') return;
    if (!LISTS.has(kind(e.query)) && !PAGES.has(kind(e.query)) && !photosTop(e.query)) return;
    due.set(e.query.queryHash, e.query);
    timer ??= window.setTimeout(save, 1500);
  });
  stop = () => {
    unsubscribe();
    window.clearTimeout(timer);
  };
}

/** Only the most recent of the titles and people seen are kept. */
let pruned = 0;
async function prune() {
  if (Date.now() - pruned < 60_000) return;
  pruned = Date.now();
  const old = (await all())
    .filter((k) => PAGES.has(String(k.query.queryKey[0])))
    .sort((a, b) => b.at - a.at)
    .slice(RECENT);
  if (old.length) await write((s) => old.forEach((k) => s.delete(k.query.queryHash)));
}

/** Signed out: nothing of theirs stays on the device. */
export function forgetPages() {
  stop?.();
  stop = undefined;
  early = undefined;
  try {
    localStorage.removeItem(WHO);
  } catch {
    /* blocked */
  }
  if (isApp()) void write((s) => s.clear()).catch(() => undefined);
}

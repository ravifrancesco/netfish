import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { writeJson } from './storage';

/**
 * Answers kept on disk (slow to work out, like each person's Home): given at once, and worked out
 * again in the background once older than `fresh(value)` ms or once something changed (`outdate`).
 * Pages that ask them open quickly, even on a Raspberry Pi. Answers nobody asked for in a month are
 * dropped.
 */
export function keptAnswers<T>(name: string, fresh: (value: T) => number) {
  const file = () => path.join(config.dataDir, 'cache', `${name}.json`);
  let all: Record<string, { at: number; value: T }> | undefined;
  const load = () => {
    if (!all) {
      try {
        all = JSON.parse(fs.readFileSync(file(), 'utf8')) as typeof all;
      } catch {
        all = {};
      }
    }
    return all!;
  };
  let timer: NodeJS.Timeout | undefined;
  const save = () =>
    void (timer ??= setTimeout(() => {
      timer = undefined;
      try {
        const all = load();
        for (const [key, hit] of Object.entries(all)) if (Date.now() - hit.at > MONTH) delete all[key];
        writeJson(file(), all);
      } catch {
        /* a cache only */
      }
    }, 2000));
  const busy = new Map<string, Promise<T>>();
  const changed = new Map<string, number>();
  let allChanged = 0;
  const ask = (key: string, fetch: () => Promise<T>): Promise<T> => {
    const hit = load()[key];
    const look = () => {
      let p = busy.get(key);
      if (!p) {
        // As of when it started: a change made while it was looking still counts.
        const at = Date.now();
        p = fetch()
          .then((value) => {
            load()[key] = { at, value };
            save();
            return value;
          })
          .finally(() => busy.delete(key));
        busy.set(key, p);
      }
      return p;
    };
    if (!hit) return look();
    if (Date.now() - hit.at > fresh(hit.value) || Math.max(changed.get(key) ?? 0, allChanged) >= hit.at) void look().catch(() => undefined);
    return Promise.resolve(hit.value);
  };
  return Object.assign(ask, {
    /** Something changed: the next ask looks again (giving the kept answer meanwhile). */
    outdate: (key: string) => void changed.set(key, Date.now()),
    /** Something everyone's answers depend on changed. */
    outdateAll: () => void (allChanged = Date.now()),
    /** Whether it's being looked up again right now. */
    looking: (key: string) => busy.has(key),
  });
}

const MONTH = 30 * 86_400_000;

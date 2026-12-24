import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import Fastify, { LogController, type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { config } from './config';
import { JF_PREFIX } from './lib/images';
import { fastifyLogStream, log } from './lib/log';
import { registerJellyfinProxy } from './lib/jellyfinProxy';
import { isOlderTv } from './lib/olderTv';
import { HttpError, NotConfiguredError, UpstreamError } from './lib/upstream';
import { apiRoutes } from './routes';
import { inLanguage, languageFrom, t } from './lib/i18n';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** A request's address for the log: no query, and no cast link's token. */
const pathOf = (url: string) => url.split('?')[0].replace(/(\/cast\/)[^/]+/i, '$1…');

export async function buildApp() {
  const app = Fastify({
    // Readable lines in the container log, like Netfish's own (lib/log).
    logger: { level: config.logLevel, stream: fastifyLogStream },
    // Fastify's own lines say nothing a person can use: requests get Netfish's own line (below).
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
  });

  await app.register(cookie);

  // With LOG_LEVEL=debug, a line for each request: what was asked (never what's after the "?", where
  // keys go), the answer and how long it took.
  if (config.logLevel === 'debug')
    app.addHook('onResponse', async (req, reply) => log.debug('requests', `${req.method} ${pathOf(req.url)} ${reply.statusCode} (${Math.round(reply.elapsedTime)} ms)`));

  // Everything a request produces for people comes out in its language (see lib/i18n).
  app.addHook('onRequest', (req, _reply, done) => {
    inLanguage(languageFrom(req.headers['x-netfish-lang'] ?? req.headers['accept-language']), done);
  });

  app.setErrorHandler((err: FastifyError | Error, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof NotConfiguredError) return reply.code(503).send({ error: err.message, service: err.service });
    if (err instanceof UpstreamError) {
      // A rejected Jellyfin token means the session is over; anything else is the service's problem, not the user's.
      const status =
        err.service === 'Jellyfin' && err.status === 401 ? 401 : [400, 403, 404, 409, 422].includes(err.status) ? err.status : 502;
      if (status === 502) log.warn('services', `${err.service} failed (${err.status || 'no answer'}) for ${req.method} ${pathOf(req.url)}`, err.message);
      return reply.code(status).send({ error: err.message, service: err.service });
    }
    const status = (err as FastifyError).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: err.message });
    log.error('server', `${req.method} ${pathOf(req.url)} failed`, err);
    return reply.code(500).send({ error: t('Something went wrong on the Netfish server') });
  });

  // Cookie-authenticated writes must come from our own app: browsers won't send this
  // header (or a JSON body) cross-site without a CORS preflight we never approve.
  app.addHook('onRequest', async (req) => {
    if (!MUTATING.has(req.method) || !req.url.startsWith('/api/')) return;
    const json = (req.headers['content-type'] ?? '').includes('application/json');
    if (json || req.headers['x-netfish'] || req.headers.authorization?.startsWith('Bearer ')) return;
    throw new HttpError(403, 'Missing X-Netfish header');
  });

  // The server's answers packed small (a library page is tens of kB of text, a fraction of it
  // packed): they come much faster over mobile data and the tunnel.
  // Not an async hook: that loses the films and pictures passed on from Jellyfin (streams).
  app.addHook('onSend', (req, reply, payload, done) => {
    if (typeof payload !== 'string' || payload.length < 1500 || reply.getHeader('content-encoding')) return done(null, payload);
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) return done(null, payload);
    if (!String(reply.getHeader('content-type') ?? '').includes('json')) return done(null, payload);
    reply.header('content-encoding', 'gzip');
    reply.header('vary', 'accept-encoding');
    reply.removeHeader('content-length');
    zlib.gzip(payload, { level: 5 }, (err, packed) => (err ? done(err) : done(null, packed)));
  });

  await app.register(apiRoutes, { prefix: '/api' });

  registerJellyfinProxy(app);

  if (config.publicDir) {
    const older = fs.existsSync(path.join(config.publicDir, 'older.html'));
    await app.register(fastifyStatic, {
      root: config.publicDir,
      wildcard: false,
      index: false, // "/" goes to the app shell below, which depends on the browser
      setHeaders: (reply, filePath) => {
        // Vite fingerprints everything under assets/, so those can be cached forever.
        reply.header('cache-control', /[\\/]assets[\\/]/.test(filePath) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    // Client-side routes (/title/movie/123, /watch/…) all load the app shell.
    app.setNotFoundHandler((req, reply) => {
      if (req.method !== 'GET' || req.url.startsWith('/api/') || req.url.startsWith(`${JF_PREFIX}/`)) {
        return reply.code(404).send({ error: t('Not found') });
      }
      const page = older && isOlderTv(req.headers['user-agent']) ? 'older.html' : 'index.html';
      return reply.header('cache-control', 'no-cache').header('vary', 'user-agent').sendFile(page);
    });
  }

  return app;
}

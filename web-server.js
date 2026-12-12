/**
 * The HTTP server the Lambda Web Function runs (loaded through index.js).
 * Run it locally with `node index.js`.
 *
 * Lambda routes requests to an environment as soon as the server listens and
 * requires that within 10 s, so the server listens first and every request
 * waits for the app (secrets, then the Express import). If startup failed,
 * requests get a 503 and a new attempt starts, at most every 5 s.
 */

import http from 'node:http';

import { createApp } from './config/bootstrap.js';
import { flushEdgeInvalidations } from './server/helpers/edge-invalidation.js';

const RETRY_AFTER_MS = 5000;
const SHUTDOWN_GRACE_MS = 900; // Lambda allows about 1 s after SIGTERM

// A request that hasn't arrived completely 15 s after it started gets 408,
// and its connection closes (Node's default: 300 s, checked every 30 s).
// In production the Web Function front end passes a request on only once its
// body is complete, so this limits only requests that reach Node incomplete
// (locally, in tests, or should the platform ever stream bodies); how long
// the platform waits for a body is not set here. It covers only receiving
// the request: a handler may take longer once the body is in. headersTimeout
// follows as min(60 s, requestTimeout) = 15 s; keepAliveTimeout (idle
// connections between requests, which neither timeout covers) keeps Node's
// 5 s.
const REQUEST_TIMEOUT_MS = 15000;
const CONNECTIONS_CHECKING_INTERVAL_MS = 1000;

const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT || '127.0.0.1:3000';
const separator = endpoint.lastIndexOf(':');
const host = endpoint.slice(0, separator);
const port = Number(endpoint.slice(separator + 1));

let app = null;
let starting = null;
let lastFailureAt = 0;

function start() {
  starting = createApp()
    .then((created) => {
      app = created;
      return created;
    })
    .catch((error) => {
      lastFailureAt = Date.now();
      console.error('Startup failed:', error.name, error.message);
      throw error;
    })
    .finally(() => {
      starting = null;
    });
  return starting;
}

function ready() {
  if (app) return Promise.resolve(app);
  if (starting) return starting;
  if (Date.now() - lastFailureAt < RETRY_AFTER_MS) return Promise.reject(new Error('startup failed recently'));
  return start();
}

const server = http.createServer({
  requestTimeout: REQUEST_TIMEOUT_MS,
  connectionsCheckingInterval: CONNECTIONS_CHECKING_INTERVAL_MS
}, (req, res) => {
  ready().then(
    created => created(req, res),
    () => {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '5' });
      res.end(JSON.stringify({ message: 'Service is starting, try again shortly.' }));
    }
  );
});

server.listen(port, host, () => {
  console.log(`Listening on ${host}:${port}`);
  start().catch(() => {});
});

// The CloudFront invalidations this environment still owes go out right
// away; the request keeps the process alive until it is done or the grace
// period ends.
process.on('SIGTERM', () => {
  server.close();
  server.closeIdleConnections();
  flushEdgeInvalidations();
  setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
});

const describeError = error => ({ name: error?.name, message: error?.message ?? String(error), stack: error?.stack });

// Every concurrent request in an environment shares this process, and Node
// exits on an unhandled rejection by default, which would fail all of them.
// A rejection nobody handled belongs to one request: log it, keep serving.
process.on('unhandledRejection', (reason) => {
  console.error({ msg: 'unhandledRejection', ...describeError(reason) });
});

// After an uncaught exception the process state is unknown. Stop taking
// requests, give the in-flight ones the shutdown grace period, then exit so
// Lambda replaces the environment.
process.on('uncaughtException', (error) => {
  console.error({ msg: 'uncaughtException', ...describeError(error) });
  server.close();
  server.closeIdleConnections();
  flushEdgeInvalidations();
  setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS);
});

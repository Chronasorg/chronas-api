/**
 * CORS for the API.
 *
 * Any https://*.chronas.org origin is allowed, plus the comma-separated
 * ALLOWED_ORIGINS list. A disallowed origin gets a normal response without
 * Access-Control-Allow-Origin, so the browser blocks it; it is not an error,
 * because a 500 would be cached by CloudFront for the error-caching TTL.
 *
 * The public cache policy keys on Origin, so a response without
 * Access-Control-Allow-Origin must never be stored under the key of an
 * allowed origin. Node joins repeated headers into one value
 * ("https://chronas.org, https://other.example") while the edge may key on
 * one of the lines. So a request whose Origin is anything but exactly one
 * allowed origin (repeated lines, a joined or changed value, "null", an empty
 * or disallowed origin) gets no CORS headers and `Cache-Control: no-store`,
 * whatever a handler sets later (refuseCachingUnlessOriginAllowed).
 * Requests without Origin and with one allowed Origin are not affected.
 */
import cors from 'cors';

const CHRONAS_ORIGIN = /^https:\/\/([a-z0-9-]+\.)?chronas\.org$/;
const DEFAULT_ALLOWED_ORIGINS = 'http://localhost:3000,http://localhost:5173';

export function isAllowedOrigin(origin, allowedOrigins = process.env.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS) {
  if (typeof origin !== 'string' || origin === '') return false;
  return allowedOrigins.split(',').includes(origin) || CHRONAS_ORIGIN.test(origin);
}

/** The values of the request's Origin header lines, as received. */
export function originLines(req) {
  const raw = req.rawHeaders;
  if (!Array.isArray(raw)) return req.headers?.origin === undefined ? [] : [req.headers.origin];
  const values = [];
  for (let i = 0; i < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() === 'origin') values.push(raw[i + 1]);
  }
  return values;
}

/**
 * 'none' without an Origin header, 'allowed' for exactly one Origin line
 * that is an allowed origin as sent, 'refused' for anything else.
 */
export function originStatus(req) {
  const values = originLines(req);
  if (values.length === 0) return 'none';
  if (values.length === 1 && values[0] === req.headers.origin && isAllowedOrigin(values[0])) return 'allowed';
  return 'refused';
}

const isCacheControl = name => typeof name === 'string' && name.toLowerCase() === 'cache-control';

/**
 * Keep `Cache-Control: no-store` on this response, whatever is set later:
 * by a handler, by headers passed to writeHead, or by the error handler.
 */
export function keepNoStore(res) {
  const { setHeader, appendHeader, writeHead } = res;
  res.setHeader = function setHeaderKeepingNoStore(name, value) {
    return setHeader.call(this, name, isCacheControl(name) ? 'no-store' : value);
  };
  if (typeof appendHeader === 'function') {
    res.appendHeader = function appendHeaderKeepingNoStore(name, value) {
      if (isCacheControl(name)) return setHeader.call(this, 'Cache-Control', 'no-store');
      return appendHeader.call(this, name, value);
    };
  }
  // The last chance before the headers go out, also after a removeHeader().
  // Headers passed here go through setHeader (an object) or appendHeader (an
  // array), both kept above, because a header has been set already.
  res.writeHead = function writeHeadKeepingNoStore(...args) {
    if (!this.headersSent) setHeader.call(this, 'Cache-Control', 'no-store');
    return writeHead.apply(this, args);
  };
  setHeader.call(res, 'Cache-Control', 'no-store');
}

/** Express middleware: no-store for every response whose request has a refused Origin. */
export function refuseCachingUnlessOriginAllowed(req, res, next) {
  if (originStatus(req) === 'refused') keepNoStore(res);
  next();
}

/**
 * The cors middleware, deciding per request: no Origin and one allowed
 * Origin get the headers they always got (Vary: Origin, credentials, and the
 * origin itself when there is one); a refused Origin gets none.
 */
export function corsForRequest() {
  return cors((req, callback) => callback(null, {
    origin: originStatus(req) !== 'refused',
    credentials: true
  }));
}

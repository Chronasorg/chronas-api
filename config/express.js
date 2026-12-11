import express from 'express';
import logger from 'morgan';
// body-parser is now built into Express 4.16+
import compress from 'compression';
import httpStatus from 'http-status';
import expressWinston from 'express-winston';
import expressValidation from 'express-validation';
import helmet from 'helmet';

import routes from '../server/routes/index.route.js';
import APIError from '../server/helpers/APIError.js';
import { trackDataAge } from '../server/helpers/edge-cache.js';

import winstonInstance from './winston.js';
import { config } from './config.js';
import { corsForRequest, refuseCachingUnlessOriginAllowed } from './cors.js';
import { buildErrorLoggerOptions } from './error-logger-options.js';
import { log5xxResponses } from './http-5xx-log.js';
import { createPerformanceMiddleware } from './performance.js';

const KB = 1024;
// Bodies of requests without an Authorization header: the only anonymous
// route that takes one is POST /v1/auth/login. With one, 5 MB: admin area
// range edits need it.
export const ANONYMOUS_BODY_LIMIT = 16 * KB;
export const BODY_LIMIT = 5 * KB * KB;

const app = express();

// Express would add X-Powered-By to every response, and helmet only removes
// it from the responses it sees.
app.disable('x-powered-by');
app.set('trust proxy', 2);

// Nothing is cacheable unless a handler opts in with `Cache-Control: public`
// (the public map-data reads). CloudFront and browsers must never store
// identity-dependent or dynamic responses, including errors and preflights.
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// A request whose Origin is anything but exactly one allowed origin stays
// no-store whatever a handler sets: the edge keys public responses on Origin
// (config/cors.js).
app.use(refuseCachingUnlessOriginAllowed);

// One console.error line per 5xx response (config/http-5xx-log.js).
app.use(log5xxResponses());

if (config.env === 'development') {
  app.use(logger('dev'));
}

// Security headers and CORS come before the body parsers, so the errors
// those answer (malformed JSON, a body that is too large) carry them too.
app.use(helmet());
app.use(corsForRequest());

const bodyLimit = req => (req.headers.authorization ? BODY_LIMIT : ANONYMOUS_BODY_LIMIT);

// A body announced larger than the limit is refused before any of it is
// read. The parsers would refuse it too, but only after reading off the
// whole announced length. In production the platform hands a request to
// Node only once its body has arrived, so there this saves reading and
// parsing a body that is too large. The connection closes after this
// answer, so unread bytes can't become the next request.
app.use((req, res, next) => {
  const length = Number(req.headers['content-length']);
  if (!(length > bodyLimit(req))) return next();
  res.set('Connection', 'close');
  return next(new APIError('request entity too large', httpStatus.REQUEST_ENTITY_TOO_LARGE));
});

// parse body params and attach them to req.body (built into Express 4.16+),
// with the limit above for bodies sent without a Content-Length.
const byAuthorization = (anonymous, authorized) => (req, res, next) =>
  (req.headers.authorization ? authorized : anonymous)(req, res, next);
app.use(byAuthorization(
  express.json({ limit: ANONYMOUS_BODY_LIMIT }),
  express.json({ limit: BODY_LIMIT })
));
app.use(byAuthorization(
  express.urlencoded({ extended: true, limit: ANONYMOUS_BODY_LIMIT }),
  express.urlencoded({ extended: true, limit: BODY_LIMIT })
));

app.use(compress());
// No method-override: Lambda strips X-HTTP-Method-Override and its variants.

// Warn about requests slower than 5 s (Web Functions have no latency metric).
app.use(createPerformanceMiddleware());


// // enable detailed API logging in dev env
if (config.env === 'development') {
  expressWinston.requestWhitelist.push('body');
  expressWinston.responseWhitelist.push('body');
  app.use(expressWinston.logger({
    winstonInstance,
    meta: true, // optional: log meta data about request (defaults to true)
    msg: 'HTTP {{req.method}} {{req.url}} {{res.statusCode}} {{res.responseTime}}ms',
    colorStatus: true // Color the status code (default green, 3XX cyan, 4XX yellow, 5XX red).
  }));
}

// Records how old the data of each response is, so a public response built
// from an older in-process cache entry gets a shorter edge lifetime
// (server/helpers/edge-cache.js). After the body parsers: their stream
// callbacks would run outside the request's context.
app.use(trackDataAge);

// route for v1 (current) requests
app.use('/v1', routes);

// for the default route return the version - Disabled for Lambda
// app.use('/', versionRoutes)

// if error is not an instanceOf APIError, convert it.
app.use((err, req, res, next) => {
  if (err instanceof expressValidation.ValidationError) {
    // validation error contains errors which is an array of error each containing message[]
    const unifiedErrorMessage = err.errors.map(error => error.messages.join('. ')).join(' and ');
    const error = new APIError(unifiedErrorMessage, err.status, true);
    return next(error);
  } else if (!(err instanceof APIError)) {
    const apiError = new APIError(err.message, err.status, err.isPublic);
    return next(apiError);
  }
  return next(err);
});

// catch 404 and forward to error handler
app.use((req, res, next) => {
  const err = new APIError(`${req.url} - ` + 'API not found. Check the url, example: /v1/health', httpStatus.NOT_FOUND);
  return next(err);
});

// log error in winston transports except when executing test suite.
// Emit a structured payload (stack, message, status, request path/method, AWS
// SDK metadata) instead of the bare literal "middlewareError" — see issue #158.
// Options live in a shared module so this and the test stay in sync.
if (config.env !== 'test') {
  app.use(expressWinston.errorLogger(buildErrorLoggerOptions(winstonInstance)));
}


// error handler, send stacktrace only during development
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  res.set('Cache-Control', 'no-store');
  res.status(err.status).json({
    message: err.isPublic ? err.message : httpStatus[err.status],
    stack: config.env === 'development' || config.env === 'test' ? err.stack : {}
  });
});

export default app;

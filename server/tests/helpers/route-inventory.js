/**
 * The endpoints the API registers, read from the Express router itself, and
 * the endpoint a request reaches. Used to measure what the Postman
 * collection covers (server/tests/integration/postman-collection.test.js).
 *
 * An endpoint is one method of one route ("GET /v1/areas/:areaId"). A route
 * that answers every method (the retired APIs) is one endpoint, "ALL". The
 * routes adminWrites() registers only check the token and pass on, so they
 * are not endpoints; they make the endpoints after them admin-only.
 *
 * Express 5 keeps no path for a mounted router, so mount paths are found by
 * trying `hints` (the paths the route files pass to `use()`).
 */
import { requireAdmin } from '../../helpers/require-auth.js';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

const isRouter = handle => typeof handle === 'function' && Array.isArray(handle.stack);
const checksToken = layer => requireAdmin.includes(layer.handle);
const isGuard = route => route.stack.every(checksToken);
// `.all()` after the method handlers (or alone) answers every other method;
// `.all()` before them only prepares the request.
const answersEveryMethod = route => route.methods._all && route.stack.at(-1).method === undefined;

function methodsOf(route) {
  const methods = HTTP_METHODS.filter(method => route.methods[method]).map(method => method.toUpperCase());
  if (answersEveryMethod(route)) methods.push('ALL');
  return methods;
}

function methodFor(route, method) {
  const wanted = method.toLowerCase() === 'head' && !route.methods.head ? 'get' : method.toLowerCase();
  if (route.methods[wanted]) return wanted.toUpperCase();
  return answersEveryMethod(route) ? 'ALL' : null;
}

const join = (prefix, routePath) => (`${prefix}${routePath}`.replace(/\/+$/, '') || '/');

/**
 * Every endpoint under `router`: [{ id, route, method, admin }], id like
 * "GET /v1/areas/:areaId"; admin when it needs an admin token.
 */
export function listEndpoints(router, { base = '', hints = [] } = {}) {
  const endpoints = [];
  let unknown = 0;
  const walk = (stack, prefix) => {
    const guarded = new Set();
    for (const layer of stack) {
      if (layer.route && isGuard(layer.route)) {
        HTTP_METHODS.filter(method => layer.route.methods[method]).forEach(method => guarded.add(method));
      } else if (layer.route) {
        for (const method of methodsOf(layer.route)) {
          const own = layer.route.stack.some(l => checksToken(l) && l.method === method.toLowerCase());
          endpoints.push({
            id: `${method} ${join(prefix, layer.route.path)}`,
            route: layer.route,
            method,
            admin: own || guarded.has(method.toLowerCase())
          });
        }
      } else if (isRouter(layer.handle)) {
        const mount = hints.find(hint => layer.match(hint) && layer.path === hint);
        unknown += mount ? 0 : 1;
        walk(layer.handle.stack, prefix + (mount ?? `/<router ${unknown}>`));
      }
    }
  };
  walk(router.stack, base);
  return endpoints;
}

/**
 * The endpoint `method path` reaches: the first route that matches and is not
 * a token check, as Express would dispatch it. `path` is relative to the
 * router. Null when no route answers (unknown paths, CORS preflights, and
 * requests a middleware answers first).
 */
export function resolveEndpoint(router, method, path) {
  const walk = (stack, rest) => {
    for (const layer of stack) {
      if (!layer.match(rest)) continue;
      if (layer.route) {
        if (isGuard(layer.route)) continue;
        const handled = methodFor(layer.route, method);
        if (handled) return { route: layer.route, method: handled };
      } else if (isRouter(layer.handle)) {
        const found = walk(layer.handle.stack, rest.slice(layer.path.length) || '/');
        if (found) return found;
      }
    }
    return null;
  };
  return walk(router.stack, path);
}

/**
 * The endpoints with the status codes `requests` got from each.
 * @param requests [{ method, path, status }], path relative to the router
 * @returns [{ id, admin, statuses }] in the order the router registers them
 */
export function endpointCoverage(router, requests, options) {
  const endpoints = listEndpoints(router, options).map(endpoint => ({ ...endpoint, statuses: [] }));
  for (const { method, path, status } of requests) {
    const hit = resolveEndpoint(router, method, path);
    const endpoint = hit && endpoints.find(e => e.route === hit.route && e.method === hit.method);
    if (endpoint) endpoint.statuses.push(status);
  }
  return endpoints.map(({ id, admin, statuses }) => ({ id, admin, statuses }));
}

/** A request got past the token check: the endpoint's own code answered. */
export const wasReached = endpoint => endpoint.statuses.some(status => status !== 401 && status !== 403);

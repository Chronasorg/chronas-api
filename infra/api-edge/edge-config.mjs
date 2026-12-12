#!/usr/bin/env node
/**
 * Target CloudFront configuration for api.chronas.org
 * (docs/API_CLOUDFRONT_WEB_FUNCTIONS_PLAN.md §6), as pure functions so PR CI
 * can test them against a fixture of the live config.
 *
 *   node edge-config.mjs render   --live live.json --dynamic-id ID --public-id ID --response-headers-id ID
 *                                 [--assign default=WebFunctionOrigin,...] [--web-origin DOMAIN --oac ID]
 *                                 [--drop-api-gateway] [--temporary] [--test-distribution]
 *   node edge-config.mjs validate --config target.json --dynamic-id ID --public-id ID --response-headers-id ID|none
 *                                 [--test-distribution] [--require-origin-http2]
 *   node edge-config.mjs policy-spec dynamic|public|publicV3
 *   node edge-config.mjs previous-policy-name public
 *   node edge-config.mjs check-policy --spec dynamic|public|publicV3 --config policy.json
 *   node edge-config.mjs response-headers-policy-spec
 *   node edge-config.mjs check-response-headers-policy --config policy.json
 *
 * `live.json` is the output of `aws cloudfront get-distribution-config`
 * (with or without the ETag wrapper). Output is a DistributionConfig.
 */

import { readFileSync, realpathSync } from 'fs';
import { pathToFileURL } from 'url';

export const API_GATEWAY_ORIGIN_ID = 'ApiGatewayOrigin';
export const WEB_FUNCTION_ORIGIN_ID = 'WebFunctionOrigin';
// Managed-AllViewerExceptHostHeader: forwards CORS preflight headers,
// Content-Type and cookies, and sets Host to the origin's own domain.
export const ALL_VIEWER_EXCEPT_HOST_ID = 'b689b0a8-53d0-40ab-baf2-68738e2966ac';
export const ALIAS = 'api.chronas.org';

// Order matters: CloudFront uses the first matching pattern.
export const TEMPORARY_PATHS = ['/v1/health', '/v1/version'];
export const PUBLIC_PATHS = ['/v1/areas/*', '/v1/metadata*', '/v1/markers*'];
const BEHAVIOR_KEYS = { '/v1/health': 'health', '/v1/version': 'version', '/v1/areas/*': 'areas', '/v1/metadata*': 'metadata', '/v1/markers*': 'markers' };

// D7: CloudFront ignores no-store on these codes, so only a TTL of 0 keeps
// them out of the cache. 404/410/414/501 honor the origin's no-store.
export const NO_ERROR_CACHING_CODES = [500, 502, 503, 504];

const encodingsAndKey = headers => ({
  EnableAcceptEncodingGzip: true,
  EnableAcceptEncodingBrotli: true,
  HeadersConfig: { HeaderBehavior: 'whitelist', Headers: { Quantity: headers.length, Items: headers } },
  CookiesConfig: { CookieBehavior: 'none' },
  QueryStringsConfig: { QueryStringBehavior: 'all' }
});

export const POLICY_SPECS = {
  // Default behavior. The origin sends no-store, so nothing is effectively
  // cached; Authorization is in the key so it is forwarded on every method
  // (required for Lambda Web Function origins with OAC). MaxTTL 1 because
  // CachingDisabled can't carry headers, and 0/0/0 can't enable encodings.
  dynamic: {
    Name: 'ChronasApiDynamicV3',
    Comment: 'api.chronas.org default: origin sends no-store; Authorization forwarded and in key',
    MinTTL: 0,
    DefaultTTL: 0,
    MaxTTL: 1,
    ParametersInCacheKeyAndForwardedToOrigin: encodingsAndKey(['Authorization'])
  },
  // Public map data. DefaultTTL 0: only responses with an explicit public
  // Cache-Control are cached. Anonymous requests share one entry. MaxTTL
  // 7 days: the API invalidates these paths after every write
  // (server/helpers/edge-invalidation.js), so responses keep their s-maxage
  // of up to 7 days. Policies are never edited in place, so a TTL change is
  // a new name.
  public: {
    Name: 'ChronasApiPublicV4',
    Comment: 'api.chronas.org public map data: cached only when the origin says public, up to 7 days',
    MinTTL: 0,
    DefaultTTL: 0,
    MaxTTL: 604800,
    ParametersInCacheKeyAndForwardedToOrigin: encodingsAndKey(['Authorization', 'Origin'])
  },
  // The public policy before V4 (at most 1 day), used by the live
  // distribution until apply-cloudfront.sh moves it to V4.
  publicV3: {
    Name: 'ChronasApiPublicV3',
    Comment: 'api.chronas.org public map data: cached only when the origin says public',
    MinTTL: 0,
    DefaultTTL: 0,
    MaxTTL: 86400,
    ParametersInCacheKeyAndForwardedToOrigin: encodingsAndKey(['Authorization', 'Origin'])
  }
};

// Specs a valid live distribution may still use instead of the target one:
// a known state for apply-cloudfront.sh's drift check, not drift.
export const PREVIOUS_POLICY_SPECS = { public: 'publicV3' };

/**
 * Response headers policy on every behavior. It only removes two headers that
 * clients have no use for: lambda-web-logstream (added by the Web Function
 * runtime) and X-Powered-By (added by Express; helmet removes it, but not
 * from responses that fail before helmet runs, such as a body that isn't
 * JSON). CloudFront removes them from cached and uncached responses alike. It
 * sets no header, so the app's own headers (helmet, CORS, Cache-Control) and
 * lambda-web-request-id, which support requests quote, stay as they are.
 * Never edited in place, like the cache policies: a change gets a new name.
 * Response headers policies cost nothing.
 */
export const RESPONSE_HEADERS_POLICY_SPEC = {
  Name: 'ChronasApiResponseHeadersV1',
  Comment: 'api.chronas.org: removes lambda-web-logstream and X-Powered-By, sets nothing',
  RemoveHeadersConfig: {
    Quantity: 2,
    Items: [{ Header: 'lambda-web-logstream' }, { Header: 'X-Powered-By' }]
  }
};

// For validateDistributionConfig: no response headers policy on any
// behavior, the state before ChronasApiResponseHeadersV1. A known state for
// apply-cloudfront.sh's drift check, not drift; never a render target.
export const RESPONSE_HEADERS_NONE = 'none';

const clone = value => JSON.parse(JSON.stringify(value));
const unwrap = live => (live.DistributionConfig ? live.DistributionConfig : live);

function behaviorFrom(template, { pathPattern, cachePolicyId, targetOriginId, responseHeadersPolicyId }) {
  const behavior = {
    ...(pathPattern ? { PathPattern: pathPattern } : {}),
    TargetOriginId: targetOriginId,
    TrustedSigners: { Enabled: false, Quantity: 0 },
    TrustedKeyGroups: { Enabled: false, Quantity: 0 },
    ViewerProtocolPolicy: 'redirect-to-https',
    AllowedMethods: {
      Quantity: 7,
      Items: ['HEAD', 'DELETE', 'POST', 'GET', 'OPTIONS', 'PUT', 'PATCH'],
      CachedMethods: { Quantity: 2, Items: ['HEAD', 'GET'] }
    },
    SmoothStreaming: false,
    Compress: true,
    // Lambda@Edge origin triggers are rejected for Web Function origins.
    LambdaFunctionAssociations: { Quantity: 0 },
    FunctionAssociations: { Quantity: 0 },
    FieldLevelEncryptionId: '',
    CachePolicyId: cachePolicyId,
    OriginRequestPolicyId: ALL_VIEWER_EXCEPT_HOST_ID,
    ResponseHeadersPolicyId: responseHeadersPolicyId
  };
  if (template.GrpcConfig) behavior.GrpcConfig = { Enabled: false };
  return behavior;
}

/**
 * CloudFront offers HTTP/2 to the Web Function endpoint (ALPN) and falls back
 * to HTTP/1.1 when the origin doesn't accept it; no charge either way. On
 * 2026-12-07 the endpoint accepted only http/1.1, so this takes effect when
 * Lambda adds HTTP/2 (#241). An UpdateDistribution that omits the field puts
 * the origin back on HTTP/1.1, so every render sets it, and the AWS CLI that
 * applies or restores a config must know the field (lib.sh checks).
 */
export const ORIGIN_HTTP_VERSION = 'http2';

/**
 * Origin for a Lambda Web Function endpoint behind OAC. Not used before P8;
 * re-check the CloudFront Web Function origin docs before relying on it.
 */
export function webFunctionOrigin({ domainName, originAccessControlId }) {
  return {
    Id: WEB_FUNCTION_ORIGIN_ID,
    DomainName: domainName,
    OriginPath: '',
    CustomHeaders: { Quantity: 0 },
    CustomOriginConfig: {
      HTTPPort: 80,
      HTTPSPort: 443,
      OriginProtocolPolicy: 'https-only',
      OriginSslProtocols: { Quantity: 1, Items: ['TLSv1.2'] },
      OriginReadTimeout: 30,
      OriginKeepaliveTimeout: 5,
      OriginHttpVersion: ORIGIN_HTTP_VERSION
    },
    ConnectionAttempts: 3,
    ConnectionTimeout: 10,
    OriginShield: { Enabled: false },
    OriginAccessControlId: originAccessControlId
  };
}

/**
 * @param live DistributionConfig (or get-distribution-config output)
 * @param options.policyIds { dynamic, public } cache policy ids and { responseHeaders }, the
 *   id of ChronasApiResponseHeadersV1, which every behavior gets
 * @param options.assign origin id per behavior key: default, areas, metadata, markers, health, version
 * @param options.temporary add the /v1/health and /v1/version behaviors (P8a)
 * @param options.webFunction { domainName, originAccessControlId } adds WebFunctionOrigin
 * @param options.testDistribution throwaway P3 copy: no alias, default certificate
 * @param options.dropApiGateway remove ApiGatewayOrigin (API Gateway is retired)
 */
export function renderDistributionConfig(live, {
  policyIds, assign = {}, temporary = false, webFunction = null, testDistribution = false, dropApiGateway = false, callerReference
} = {}) {
  if (!policyIds?.dynamic || !policyIds?.public || !policyIds?.responseHeaders) {
    throw new Error('policyIds.dynamic, policyIds.public and policyIds.responseHeaders are required');
  }
  if (policyIds.responseHeaders === RESPONSE_HEADERS_NONE) throw new Error('a render always attaches the response headers policy');
  const config = clone(unwrap(live));
  const template = config.DefaultCacheBehavior;
  const originFor = key => assign[key] || assign.default || API_GATEWAY_ORIGIN_ID;
  const responseHeadersPolicyId = policyIds.responseHeaders;

  if (webFunction) {
    const others = config.Origins.Items.filter(o => o.Id !== WEB_FUNCTION_ORIGIN_ID);
    config.Origins = { Quantity: others.length + 1, Items: [...others, webFunctionOrigin(webFunction)] };
  }

  const paths = [...(temporary ? TEMPORARY_PATHS : []), ...PUBLIC_PATHS];
  const behaviors = paths.map(pathPattern => behaviorFrom(template, {
    pathPattern,
    cachePolicyId: TEMPORARY_PATHS.includes(pathPattern) ? policyIds.dynamic : policyIds.public,
    targetOriginId: originFor(BEHAVIOR_KEYS[pathPattern]),
    responseHeadersPolicyId
  }));
  config.CacheBehaviors = { Quantity: behaviors.length, Items: behaviors };
  config.DefaultCacheBehavior = behaviorFrom(template, { cachePolicyId: policyIds.dynamic, targetOriginId: originFor('default'), responseHeadersPolicyId });

  if (dropApiGateway) {
    const used = new Set([config.DefaultCacheBehavior.TargetOriginId, ...behaviors.map(b => b.TargetOriginId)]);
    if (used.has(API_GATEWAY_ORIGIN_ID)) throw new Error('a behavior still targets ApiGatewayOrigin');
    const kept = config.Origins.Items.filter(o => o.Id !== API_GATEWAY_ORIGIN_ID);
    config.Origins = { Quantity: kept.length, Items: kept };
  }

  // Also for an origin copied from the live config, which may not have it yet.
  for (const origin of config.Origins.Items) {
    if (origin.Id === WEB_FUNCTION_ORIGIN_ID && origin.CustomOriginConfig) origin.CustomOriginConfig.OriginHttpVersion = ORIGIN_HTTP_VERSION;
  }

  config.CustomErrorResponses = {
    Quantity: NO_ERROR_CACHING_CODES.length,
    // UpdateDistribution rejects items without the two (empty) page fields;
    // CreateDistribution fills them in itself.
    Items: NO_ERROR_CACHING_CODES.map(code => ({ ErrorCode: code, ResponsePagePath: '', ResponseCode: '', ErrorCachingMinTTL: 0 }))
  };

  if (testDistribution) {
    config.CallerReference = callerReference || `chronas-api-p3-test-${Date.now()}`;
    config.Comment = 'chronas-api P3 throwaway test distribution (delete after use)';
    config.Aliases = { Quantity: 0 };
    config.ViewerCertificate = { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1', CertificateSource: 'cloudfront' };
  }
  return config;
}

/**
 * @param options.policyIds { dynamic, public, responseHeaders }: the response
 *   headers policy every behavior must have, or RESPONSE_HEADERS_NONE for
 *   none on any (the state before the policy). Required.
 * @param options.requireOriginHttp2 also require OriginHttpVersion http2 on
 *   WebFunctionOrigin. Off by default: a live config from before the setting
 *   existed is still a valid §6 config for the drift check.
 * @returns {string[]} violated §6 invariants; empty when the config is valid
 */
export function validateDistributionConfig(input, { policyIds, testDistribution = false, requireOriginHttp2 = false } = {}) {
  if (!policyIds?.responseHeaders) throw new Error(`policyIds.responseHeaders is required: a response headers policy id, or ${RESPONSE_HEADERS_NONE}`);
  const config = unwrap(input);
  const errors = [];
  const originIds = new Set((config.Origins?.Items || []).map(o => o.Id));

  const checkBehavior = (behavior, label, cachePolicyId) => {
    if (behavior.CachePolicyId !== cachePolicyId) errors.push(`${label}: cache policy ${behavior.CachePolicyId}, expected ${cachePolicyId}`);
    const headersPolicy = behavior.ResponseHeadersPolicyId || RESPONSE_HEADERS_NONE;
    if (headersPolicy !== policyIds.responseHeaders) errors.push(`${label}: response headers policy ${headersPolicy}, expected ${policyIds.responseHeaders}`);
    if (behavior.OriginRequestPolicyId !== ALL_VIEWER_EXCEPT_HOST_ID) errors.push(`${label}: origin request policy must be AllViewerExceptHostHeader`);
    if (!originIds.has(behavior.TargetOriginId)) errors.push(`${label}: unknown origin ${behavior.TargetOriginId}`);
    if (behavior.ViewerProtocolPolicy !== 'redirect-to-https') errors.push(`${label}: must redirect to https`);
    if (behavior.AllowedMethods?.Quantity !== 7) errors.push(`${label}: must allow all 7 methods`);
    const cached = [...(behavior.AllowedMethods?.CachedMethods?.Items || [])].sort().join(',');
    if (cached !== 'GET,HEAD') errors.push(`${label}: must cache only GET and HEAD, has ${cached}`);
    if (behavior.Compress !== true) errors.push(`${label}: must compress`);
    if ((behavior.LambdaFunctionAssociations?.Quantity || 0) !== 0) errors.push(`${label}: Lambda@Edge associations are not allowed`);
  };

  checkBehavior(config.DefaultCacheBehavior || {}, 'default behavior', policyIds.dynamic);

  const items = config.CacheBehaviors?.Items || [];
  const patterns = items.map(b => b.PathPattern);
  const expected = patterns[0] === TEMPORARY_PATHS[0] ? [...TEMPORARY_PATHS, ...PUBLIC_PATHS] : PUBLIC_PATHS;
  if (JSON.stringify(patterns) !== JSON.stringify(expected)) errors.push(`behaviors ${JSON.stringify(patterns)}, expected ${JSON.stringify(expected)}`);
  if (config.CacheBehaviors?.Quantity !== items.length) errors.push('CacheBehaviors.Quantity does not match Items');
  items.forEach(b => checkBehavior(b, `behavior ${b.PathPattern}`, TEMPORARY_PATHS.includes(b.PathPattern) ? policyIds.dynamic : policyIds.public));

  const errorItems = config.CustomErrorResponses?.Items || [];
  for (const code of NO_ERROR_CACHING_CODES) {
    const item = errorItems.find(e => e.ErrorCode === code);
    if (!item || item.ErrorCachingMinTTL !== 0) errors.push(`error caching for ${code} must be 0`);
    if (item?.ResponsePagePath) errors.push(`no custom error page for ${code}`);
  }

  for (const origin of config.Origins?.Items || []) {
    if (origin.CustomOriginConfig?.OriginProtocolPolicy !== 'https-only') errors.push(`origin ${origin.Id} must be https-only`);
    if (origin.Id === WEB_FUNCTION_ORIGIN_ID && !origin.OriginAccessControlId) errors.push('WebFunctionOrigin needs an origin access control');
    if (requireOriginHttp2 && origin.Id === WEB_FUNCTION_ORIGIN_ID && origin.CustomOriginConfig?.OriginHttpVersion !== ORIGIN_HTTP_VERSION) {
      errors.push(`WebFunctionOrigin must offer HTTP/2 to the origin (OriginHttpVersion ${ORIGIN_HTTP_VERSION}), has ${origin.CustomOriginConfig?.OriginHttpVersion || 'nothing'}`);
    }
  }

  if (testDistribution) {
    if ((config.Aliases?.Quantity || 0) !== 0) errors.push('test distribution must have no alias');
  } else {
    if (!(config.Aliases?.Items || []).some(alias => alias === ALIAS)) errors.push(`alias ${ALIAS} missing`);
    if (config.ViewerCertificate?.MinimumProtocolVersion !== 'TLSv1.2_2021') errors.push('TLS minimum must stay TLSv1.2_2021');
  }
  if (config.HttpVersion !== 'http2and3') errors.push('HTTP/2 and 3 must stay enabled');
  if (config.IsIPV6Enabled !== true) errors.push('IPv6 must stay enabled');
  if (config.Enabled !== true) errors.push('distribution must be enabled');
  return errors;
}

/** @returns {string[]} differences between a live cache policy config and its spec */
export function checkPolicy(config, specName) {
  const spec = POLICY_SPECS[specName];
  const errors = [];
  for (const key of ['Name', 'MinTTL', 'DefaultTTL', 'MaxTTL']) {
    if (config[key] !== spec[key]) errors.push(`${key} is ${config[key]}, expected ${spec[key]}`);
  }
  const live = config.ParametersInCacheKeyAndForwardedToOrigin || {};
  const want = spec.ParametersInCacheKeyAndForwardedToOrigin;
  if (live.EnableAcceptEncodingGzip !== want.EnableAcceptEncodingGzip) errors.push('gzip setting differs');
  if (live.EnableAcceptEncodingBrotli !== want.EnableAcceptEncodingBrotli) errors.push('brotli setting differs');
  const headers = h => [...(h?.Headers?.Items || [])].map(x => x.toLowerCase()).sort().join(',');
  if (live.HeadersConfig?.HeaderBehavior !== 'whitelist' || headers(live.HeadersConfig) !== headers(want.HeadersConfig)) {
    errors.push(`key headers are ${headers(live.HeadersConfig)}, expected ${headers(want.HeadersConfig)}`);
  }
  if (live.CookiesConfig?.CookieBehavior !== 'none') errors.push('cookies must not be in the key');
  if (live.QueryStringsConfig?.QueryStringBehavior !== 'all') errors.push('all query strings must be in the key');
  return errors;
}

/**
 * @returns {string[]} differences between a live response headers policy
 *   config and RESPONSE_HEADERS_POLICY_SPEC: the same name, exactly the same
 *   headers removed (names compared case-insensitively, as HTTP does), and
 *   nothing set or added.
 */
export function checkResponseHeadersPolicy(config) {
  const spec = RESPONSE_HEADERS_POLICY_SPEC;
  const errors = [];
  if (config.Name !== spec.Name) errors.push(`Name is ${config.Name}, expected ${spec.Name}`);
  const removed = items => [...(items || [])].map(item => String(item.Header).toLowerCase()).sort().join(',');
  const live = config.RemoveHeadersConfig;
  if (removed(live?.Items) !== removed(spec.RemoveHeadersConfig.Items) || live?.Quantity !== (live?.Items || []).length) {
    errors.push(`removes ${removed(live?.Items) || 'nothing'}, expected ${removed(spec.RemoveHeadersConfig.Items)}`);
  }
  if (config.CorsConfig) errors.push('must not set CORS headers (the app does)');
  if (config.SecurityHeadersConfig && Object.keys(config.SecurityHeadersConfig).length) errors.push('must not set security headers (the app does)');
  if ((config.CustomHeadersConfig?.Quantity || 0) !== 0) errors.push('must not add custom headers');
  if (config.ServerTimingHeadersConfig?.Enabled) errors.push('must not add Server-Timing');
  return errors;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i += 1; }
    } else args._.push(argv[i]);
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  const [command] = args._;
  const policyIds = { dynamic: args['dynamic-id'], public: args['public-id'], responseHeaders: args['response-headers-id'] };
  const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
  const assign = Object.fromEntries(String(args.assign || '').split(',').filter(Boolean).map(pair => pair.split('=')));

  switch (command) {
    case 'render': {
      const webFunction = args['web-origin'] ? { domainName: args['web-origin'], originAccessControlId: args.oac } : null;
      const config = renderDistributionConfig(readJson(args.live), {
        policyIds, assign, temporary: Boolean(args.temporary), webFunction, testDistribution: Boolean(args['test-distribution']),
        dropApiGateway: Boolean(args['drop-api-gateway'])
      });
      const errors = validateDistributionConfig(config, {
        policyIds, testDistribution: Boolean(args['test-distribution']), requireOriginHttp2: true
      });
      if (errors.length) throw new Error(`rendered config is invalid:\n- ${errors.join('\n- ')}`);
      process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
      break;
    }
    case 'validate': {
      const errors = validateDistributionConfig(readJson(args.config), {
        policyIds, testDistribution: Boolean(args['test-distribution']), requireOriginHttp2: Boolean(args['require-origin-http2'])
      });
      if (errors.length) {
        console.error(`invalid:\n- ${errors.join('\n- ')}`);
        process.exit(1);
      }
      console.log('valid');
      break;
    }
    case 'policy-spec':
      process.stdout.write(`${JSON.stringify(POLICY_SPECS[args._[1]], null, 2)}\n`);
      break;
    case 'previous-policy-name':
      process.stdout.write(`${POLICY_SPECS[PREVIOUS_POLICY_SPECS[args._[1]]]?.Name || ''}\n`);
      break;
    case 'check-policy': {
      const errors = checkPolicy(unwrapPolicy(readJson(args.config)), args.spec);
      if (errors.length) {
        console.error(`${args.spec} policy differs:\n- ${errors.join('\n- ')}`);
        process.exit(1);
      }
      console.log(`${args.spec} policy matches`);
      break;
    }
    case 'response-headers-policy-spec':
      process.stdout.write(`${JSON.stringify(RESPONSE_HEADERS_POLICY_SPEC, null, 2)}\n`);
      break;
    case 'check-response-headers-policy': {
      const errors = checkResponseHeadersPolicy(unwrapResponseHeadersPolicy(readJson(args.config)));
      if (errors.length) {
        console.error(`response headers policy differs:\n- ${errors.join('\n- ')}`);
        process.exit(1);
      }
      console.log('response headers policy matches');
      break;
    }
    default:
      console.error('usage: edge-config.mjs render|validate|policy-spec|previous-policy-name|check-policy|response-headers-policy-spec|check-response-headers-policy …');
      process.exit(2);
  }
}

function unwrapPolicy(json) {
  return json.CachePolicy?.CachePolicyConfig || json.CachePolicyConfig || json;
}

function unwrapResponseHeadersPolicy(json) {
  return json.ResponseHeadersPolicy?.ResponseHeadersPolicyConfig || json.ResponseHeadersPolicyConfig || json;
}

// Run as a command, not imported by a test. Node runs the main module from
// its real path, so argv[1] is compared through realpath too: through a
// symlinked path (macOS /tmp is /private/tmp) a plain comparison fails, the
// command prints nothing, and the shell scripts read empty policy specs.
export function isMainModule(moduleUrl = import.meta.url, scriptPath = process.argv[1]) {
  if (!scriptPath) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(scriptPath)).href || moduleUrl === pathToFileURL(scriptPath).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

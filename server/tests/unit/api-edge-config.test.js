import { describe, it } from 'mocha';
import { expect } from 'chai';
import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import path from 'path';

import {
  renderDistributionConfig, validateDistributionConfig, checkPolicy, checkResponseHeadersPolicy, isMainModule, POLICY_SPECS, PREVIOUS_POLICY_SPECS,
  ORIGIN_HTTP_VERSION, RESPONSE_HEADERS_POLICY_SPEC, RESPONSE_HEADERS_NONE, ALL_VIEWER_EXCEPT_HOST_ID, PUBLIC_PATHS, TEMPORARY_PATHS, WEB_FUNCTION_ORIGIN_ID
} from '../../../infra/api-edge/edge-config.mjs';

/**
 * The CloudFront configuration that infra/api-edge applies to api.chronas.org,
 * rendered from a snapshot of the live distribution (2026-10-13). See
 * docs/API_CLOUDFRONT_WEB_FUNCTIONS_PLAN.md §6.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = name => JSON.parse(readFileSync(path.join(__dirname, '../../../infra/api-edge/fixtures', name), 'utf8'));
const LIVE = fixture('live-distribution-config-2026-10-13.json');
// The live distribution after the cutover: everything on the Web Function,
// public behaviors on ChronasApiPublicV3.
const LIVE_2026_10_28 = fixture('live-distribution-config-2026-10-28.json');
// The live distribution on 2026-12-11: public behaviors on ChronasApiPublicV4,
// HTTP/2 to the origin, no response headers policy yet.
const LIVE_2026_12_11 = fixture('live-distribution-config-2026-12-11.json');
const LIVE_IDS = {
  dynamic: '113a9e01-bbbd-46f8-bbd5-760b70b2ab47', publicV3: '0862a230-d0d7-40d0-a421-fcfcf7381ea2', publicV4: '0cdec506-5eec-4b4e-9b91-9b1a1746456b'
};
const HEADERS_ID = 'rh-0000';
const policyIds = { dynamic: 'dyn-0000', public: 'pub-0000', responseHeaders: HEADERS_ID };
const allBehaviors = config => [config.DefaultCacheBehavior, ...config.CacheBehaviors.Items];
// What a render adds to a live config from before the response headers policy.
function withHeadersPolicy(live, id = HEADERS_ID) {
  const expected = JSON.parse(JSON.stringify(live));
  allBehaviors(expected).forEach((b) => { b.ResponseHeadersPolicyId = id; });
  return expected;
}

describe('## api-edge CloudFront config', () => {
  describe('# render (P4 behaviors on the live distribution)', () => {
    const config = renderDistributionConfig(LIVE, { policyIds });

    it('is valid', () => {
      expect(validateDistributionConfig(config, { policyIds })).to.deep.equal([]);
    });

    it('the live config is not (no behaviors, wrong policies, 5xx cached)', () => {
      expect(validateDistributionConfig(LIVE, { policyIds })).to.not.be.empty;
    });

    it('puts the public paths in order, on the public policy, all on API Gateway', () => {
      expect(config.CacheBehaviors.Items.map(b => b.PathPattern)).to.deep.equal(PUBLIC_PATHS);
      config.CacheBehaviors.Items.forEach((b) => {
        expect(b.CachePolicyId).to.equal(policyIds.public);
        expect(b.OriginRequestPolicyId).to.equal(ALL_VIEWER_EXCEPT_HOST_ID);
        expect(b.TargetOriginId).to.equal('ApiGatewayOrigin');
      });
    });

    it('the default behavior uses the dynamic policy and forwards everything but Host', () => {
      expect(config.DefaultCacheBehavior.CachePolicyId).to.equal(policyIds.dynamic);
      expect(config.DefaultCacheBehavior.OriginRequestPolicyId).to.equal(ALL_VIEWER_EXCEPT_HOST_ID);
    });

    it('does not cache 500, 502, 503 or 504 (D7)', () => {
      expect(config.CustomErrorResponses).to.deep.equal({
        Quantity: 4,
        Items: [500, 502, 503, 504].map(code => ({ ErrorCode: code, ResponsePagePath: '', ResponseCode: '', ErrorCachingMinTTL: 0 }))
      });
    });

    it('keeps aliases, certificate, TLS, price class, HTTP versions and IPv6', () => {
      for (const key of ['Aliases', 'ViewerCertificate', 'PriceClass', 'HttpVersion', 'IsIPV6Enabled', 'Origins', 'CallerReference', 'Comment', 'Logging', 'WebACLId']) {
        expect(config[key], key).to.deep.equal(LIVE[key]);
      }
    });

    it('does not modify its input', () => {
      expect(LIVE.CacheBehaviors.Quantity).to.equal(0);
    });
  });

  describe('# render (P8 origin migration)', () => {
    const webFunction = { domainName: 'abc.b7t.lambda-web.eu-west-1.on.aws', originAccessControlId: 'OAC123' };

    it('adds the Web Function origin with OAC and assigns behaviors one at a time', () => {
      const config = renderDistributionConfig(LIVE, { policyIds, webFunction, temporary: true, assign: { health: WEB_FUNCTION_ORIGIN_ID, version: WEB_FUNCTION_ORIGIN_ID } });
      expect(validateDistributionConfig(config, { policyIds })).to.deep.equal([]);
      expect(config.Origins.Quantity).to.equal(2);
      expect(config.Origins.Items[1]).to.include({ Id: WEB_FUNCTION_ORIGIN_ID, OriginAccessControlId: 'OAC123' });
      const targets = Object.fromEntries(config.CacheBehaviors.Items.map(b => [b.PathPattern, b.TargetOriginId]));
      expect(targets).to.deep.equal({
        '/v1/health': WEB_FUNCTION_ORIGIN_ID,
        '/v1/version': WEB_FUNCTION_ORIGIN_ID,
        '/v1/areas/*': 'ApiGatewayOrigin',
        '/v1/metadata*': 'ApiGatewayOrigin',
        '/v1/markers*': 'ApiGatewayOrigin'
      });
      expect(config.DefaultCacheBehavior.TargetOriginId).to.equal('ApiGatewayOrigin');
      expect(TEMPORARY_PATHS.every(p => config.CacheBehaviors.Items.find(b => b.PathPattern === p).CachePolicyId === policyIds.dynamic)).to.equal(true);
    });

    it('drops the API Gateway origin once nothing targets it', () => {
      const allWeb = { default: WEB_FUNCTION_ORIGIN_ID, areas: WEB_FUNCTION_ORIGIN_ID, metadata: WEB_FUNCTION_ORIGIN_ID, markers: WEB_FUNCTION_ORIGIN_ID };
      const config = renderDistributionConfig(LIVE, { policyIds, webFunction, assign: allWeb, dropApiGateway: true });
      expect(validateDistributionConfig(config, { policyIds })).to.deep.equal([]);
      expect(config.Origins.Items.map(o => o.Id)).to.deep.equal([WEB_FUNCTION_ORIGIN_ID]);
      expect(() => renderDistributionConfig(LIVE, { policyIds, webFunction, assign: { ...allWeb, markers: 'ApiGatewayOrigin' }, dropApiGateway: true }))
        .to.throw('a behavior still targets ApiGatewayOrigin');
    });

    it('rejects a behavior that points at a missing origin', () => {
      const config = renderDistributionConfig(LIVE, { policyIds, assign: { markers: WEB_FUNCTION_ORIGIN_ID } });
      expect(validateDistributionConfig(config, { policyIds })).to.include(`behavior /v1/markers*: unknown origin ${WEB_FUNCTION_ORIGIN_ID}`);
    });
  });

  describe('# render (P3 throwaway test distribution)', () => {
    const config = renderDistributionConfig(LIVE, { policyIds, testDistribution: true, callerReference: 'p3-test' });

    it('has no alias and the default certificate, and is otherwise the target config', () => {
      expect(validateDistributionConfig(config, { policyIds, testDistribution: true })).to.deep.equal([]);
      expect(config.Aliases).to.deep.equal({ Quantity: 0 });
      expect(config.ViewerCertificate.CloudFrontDefaultCertificate).to.equal(true);
      expect(config.CallerReference).to.equal('p3-test');
    });

    it('would be rejected as the live distribution config', () => {
      expect(validateDistributionConfig(config, { policyIds })).to.include('alias api.chronas.org missing');
    });
  });

  describe('# render (ChronasApiPublicV4 on the live distribution of 2026-10-28)', () => {
    const v4Ids = { dynamic: LIVE_IDS.dynamic, public: 'v4-0000', responseHeaders: HEADERS_ID };
    const assign = { default: WEB_FUNCTION_ORIGIN_ID, areas: WEB_FUNCTION_ORIGIN_ID, metadata: WEB_FUNCTION_ORIGIN_ID, markers: WEB_FUNCTION_ORIGIN_ID };

    it('the live config is valid with the previous public policy, which the drift check accepts', () => {
      const before = { dynamic: LIVE_IDS.dynamic, public: LIVE_IDS.publicV3, responseHeaders: RESPONSE_HEADERS_NONE };
      expect(validateDistributionConfig(LIVE_2026_10_28, { policyIds: before })).to.deep.equal([]);
      expect(validateDistributionConfig(LIVE_2026_10_28, { policyIds: { ...v4Ids, responseHeaders: RESPONSE_HEADERS_NONE } })).to.deep.equal(
        PUBLIC_PATHS.map(p => `behavior ${p}: cache policy ${LIVE_IDS.publicV3}, expected v4-0000`)
      );
    });

    it('moving to V4 changes only the cache policy of the three public behaviors', () => {
      const config = renderDistributionConfig(LIVE_2026_10_28, { policyIds: v4Ids, assign, dropApiGateway: true });
      expect(validateDistributionConfig(config, { policyIds: v4Ids })).to.deep.equal([]);
      // (and adds the response headers policy, which every render attaches; below)
      const expected = withHeadersPolicy(LIVE_2026_10_28);
      expected.CacheBehaviors.Items.forEach((b) => { b.CachePolicyId = 'v4-0000'; });
      // and HTTP/2 to the origin, which every render sets (below)
      expected.Origins.Items[0].CustomOriginConfig.OriginHttpVersion = ORIGIN_HTTP_VERSION;
      expect(config).to.deep.equal(expected);
    });

    it('without --assign, behaviors would point at the retired API Gateway origin and the render is invalid', () => {
      const config = renderDistributionConfig(LIVE_2026_10_28, { policyIds: v4Ids });
      expect(validateDistributionConfig(config, { policyIds: v4Ids })).to.include('default behavior: unknown origin ApiGatewayOrigin');
    });
  });

  describe('# HTTP/2 to the Web Function origin (#241)', () => {
    const ids = { dynamic: LIVE_IDS.dynamic, public: LIVE_IDS.publicV3, responseHeaders: HEADERS_ID };
    const before = { ...ids, responseHeaders: RESPONSE_HEADERS_NONE };
    const assign = { default: WEB_FUNCTION_ORIGIN_ID, areas: WEB_FUNCTION_ORIGIN_ID, metadata: WEB_FUNCTION_ORIGIN_ID, markers: WEB_FUNCTION_ORIGIN_ID };
    const originOf = config => config.Origins.Items.find(o => o.Id === WEB_FUNCTION_ORIGIN_ID).CustomOriginConfig;

    it('a live config from before the setting has no OriginHttpVersion and still passes the drift check', () => {
      expect(originOf(LIVE_2026_10_28)).to.not.have.property('OriginHttpVersion');
      expect(validateDistributionConfig(LIVE_2026_10_28, { policyIds: before })).to.deep.equal([]);
    });

    it('a render adds it to the origin copied from the live config, and changes nothing else', () => {
      const config = renderDistributionConfig(LIVE_2026_10_28, { policyIds: ids, assign, dropApiGateway: true });
      expect(originOf(config).OriginHttpVersion).to.equal('http2');
      const expected = withHeadersPolicy(LIVE_2026_10_28);
      expected.Origins.Items[0].CustomOriginConfig.OriginHttpVersion = 'http2';
      expect(config).to.deep.equal(expected);
      expect(validateDistributionConfig(config, { policyIds: ids, requireOriginHttp2: true })).to.deep.equal([]);
    });

    it('a render is idempotent on a config that already has it', () => {
      const once = renderDistributionConfig(LIVE_2026_10_28, { policyIds: ids, assign, dropApiGateway: true });
      expect(renderDistributionConfig(once, { policyIds: ids, assign, dropApiGateway: true })).to.deep.equal(once);
    });

    it('a new Web Function origin has it', () => {
      const config = renderDistributionConfig(LIVE, {
        policyIds, assign, dropApiGateway: true, webFunction: { domainName: 'abc.b7t.lambda-web.eu-west-1.on.aws', originAccessControlId: 'OAC123' }
      });
      expect(originOf(config).OriginHttpVersion).to.equal(ORIGIN_HTTP_VERSION);
    });

    it('the strict check names a config where an older CLI dropped the field or set HTTP/1.1', () => {
      expect(validateDistributionConfig(LIVE_2026_10_28, { policyIds: before, requireOriginHttp2: true }))
        .to.deep.equal(['WebFunctionOrigin must offer HTTP/2 to the origin (OriginHttpVersion http2), has nothing']);
      const downgraded = renderDistributionConfig(LIVE_2026_10_28, { policyIds: ids, assign, dropApiGateway: true });
      originOf(downgraded).OriginHttpVersion = 'http1.1';
      expect(validateDistributionConfig(downgraded, { policyIds: ids, requireOriginHttp2: true }))
        .to.deep.equal(['WebFunctionOrigin must offer HTTP/2 to the origin (OriginHttpVersion http2), has http1.1']);
    });

    it('HTTP/2 to the origin needs TLS 1.2 as the only origin protocol, which the origin has', () => {
      expect(originOf(LIVE_2026_10_28).OriginSslProtocols.Items).to.deep.equal(['TLSv1.2']);
      expect(originOf(LIVE_2026_10_28).OriginProtocolPolicy).to.equal('https-only');
    });
  });

  describe('# cache policy specs', () => {
    it('the specs match themselves and catch a wrong TTL or key', () => {
      for (const name of Object.keys(POLICY_SPECS)) expect(checkPolicy(POLICY_SPECS[name], name), name).to.deep.equal([]);
      expect(checkPolicy({ ...POLICY_SPECS.public, DefaultTTL: 3600 }, 'public')).to.include('DefaultTTL is 3600, expected 0');
      expect(checkPolicy(POLICY_SPECS.dynamic, 'public')).to.not.be.empty;
      expect(checkPolicy(POLICY_SPECS.publicV3, 'public')).to.deep.equal(['Name is ChronasApiPublicV3, expected ChronasApiPublicV4', 'MaxTTL is 86400, expected 604800']);
    });

    it('ChronasApiPublicV4 is ChronasApiPublicV3 with a MaxTTL of 7 days, under a new name', () => {
      const v4 = POLICY_SPECS.public;
      const v3 = POLICY_SPECS.publicV3;
      expect([v4.Name, v4.MaxTTL]).to.deep.equal(['ChronasApiPublicV4', 604800]);
      expect([v3.Name, v3.MaxTTL]).to.deep.equal(['ChronasApiPublicV3', 86400]);
      for (const key of ['MinTTL', 'DefaultTTL', 'ParametersInCacheKeyAndForwardedToOrigin']) {
        expect(v4[key], key).to.deep.equal(v3[key]);
      }
      expect(Object.keys(v4).sort()).to.deep.equal(Object.keys(v3).sort());
      expect(PREVIOUS_POLICY_SPECS).to.deep.equal({ public: 'publicV3' });
    });

    it('both policies key on Authorization (OAC needs it forwarded)', () => {
      for (const spec of Object.values(POLICY_SPECS)) {
        expect(spec.ParametersInCacheKeyAndForwardedToOrigin.HeadersConfig.Headers.Items).to.include('Authorization');
      }
    });
  });

  describe('# response headers policy (ChronasApiResponseHeadersV1)', () => {
    const ids = { dynamic: LIVE_IDS.dynamic, public: LIVE_IDS.publicV4, responseHeaders: HEADERS_ID };
    const before = { ...ids, responseHeaders: RESPONSE_HEADERS_NONE };
    const assign = { default: WEB_FUNCTION_ORIGIN_ID, areas: WEB_FUNCTION_ORIGIN_ID, metadata: WEB_FUNCTION_ORIGIN_ID, markers: WEB_FUNCTION_ORIGIN_ID };

    it('every behavior of a render gets it, the temporary ones too', () => {
      const config = renderDistributionConfig(LIVE, { policyIds, temporary: true });
      expect(allBehaviors(config)).to.have.length(1 + TEMPORARY_PATHS.length + PUBLIC_PATHS.length);
      allBehaviors(config).forEach(b => expect(b.ResponseHeadersPolicyId, b.PathPattern || 'default').to.equal(HEADERS_ID));
    });

    it('the live config of 2026-12-11 has none, which the drift check accepts as the state before', () => {
      allBehaviors(LIVE_2026_12_11).forEach(b => expect(b).to.not.have.property('ResponseHeadersPolicyId'));
      expect(validateDistributionConfig(LIVE_2026_12_11, { policyIds: before, requireOriginHttp2: true })).to.deep.equal([]);
      expect(validateDistributionConfig(LIVE_2026_12_11, { policyIds: ids })).to.deep.equal(
        ['default behavior', ...PUBLIC_PATHS.map(p => `behavior ${p}`)].map(label => `${label}: response headers policy none, expected ${HEADERS_ID}`)
      );
    });

    it('attaching it to the live config of 2026-12-11 changes only ResponseHeadersPolicyId on the four behaviors', () => {
      const config = renderDistributionConfig(LIVE_2026_12_11, { policyIds: ids, assign, dropApiGateway: true });
      expect(validateDistributionConfig(config, { policyIds: ids, requireOriginHttp2: true })).to.deep.equal([]);
      expect(config).to.deep.equal(withHeadersPolicy(LIVE_2026_12_11));
      expect(renderDistributionConfig(config, { policyIds: ids, assign, dropApiGateway: true })).to.deep.equal(config);
    });

    it('a config with it is not the state before, and an empty id counts as none', () => {
      const config = renderDistributionConfig(LIVE_2026_12_11, { policyIds: ids, assign, dropApiGateway: true });
      expect(validateDistributionConfig(config, { policyIds: before })).to.have.length(4);
      expect(validateDistributionConfig(renderDistributionConfig(LIVE_2026_12_11, { policyIds: { ...ids, responseHeaders: 'other' }, assign }), { policyIds: ids }))
        .to.include(`behavior /v1/metadata*: response headers policy other, expected ${HEADERS_ID}`);
      const empty = withHeadersPolicy(LIVE_2026_12_11, '');
      expect(validateDistributionConfig(empty, { policyIds: before })).to.deep.equal([]);
    });

    it('a render needs the id and never renders the state before; validate needs to be told which state', () => {
      expect(() => renderDistributionConfig(LIVE_2026_12_11, { policyIds: { dynamic: 'd', public: 'p' }, assign })).to.throw('policyIds.responseHeaders are required');
      expect(() => renderDistributionConfig(LIVE_2026_12_11, { policyIds: before, assign })).to.throw('always attaches the response headers policy');
      expect(() => validateDistributionConfig(LIVE_2026_12_11, { policyIds: { dynamic: ids.dynamic, public: ids.public } })).to.throw('policyIds.responseHeaders is required');
    });

    it('removes exactly lambda-web-logstream and X-Powered-By, keeps lambda-web-request-id and sets nothing', () => {
      const spec = RESPONSE_HEADERS_POLICY_SPEC;
      expect(spec.Name).to.equal('ChronasApiResponseHeadersV1');
      expect(spec.RemoveHeadersConfig.Items.map(i => i.Header.toLowerCase()).sort()).to.deep.equal(['lambda-web-logstream', 'x-powered-by']);
      expect(spec.RemoveHeadersConfig.Quantity).to.equal(spec.RemoveHeadersConfig.Items.length);
      expect(Object.keys(spec).sort()).to.deep.equal(['Comment', 'Name', 'RemoveHeadersConfig']);
      expect(spec.Comment.length).to.be.at.most(128);
      // Headers CloudFront refuses to remove (CloudFront Developer Guide,
      // "Remove headers"): none of them is in the list.
      const fixed = /^(connection|content-encoding|content-length|expect|host|keep-alive|proxy-.*|trailer|transfer-encoding|upgrade|via|warning|x-accel-.*|x-amz-cf-.*|x-amzn-.*|x-edge-.*|x-forwarded-proto|x-real-ip)$/;
      spec.RemoveHeadersConfig.Items.forEach(i => expect(i.Header.toLowerCase()).to.not.match(fixed));
    });

    it('checkResponseHeadersPolicy accepts the spec in any header case and catches every other setting', () => {
      const spec = RESPONSE_HEADERS_POLICY_SPEC;
      expect(checkResponseHeadersPolicy(spec)).to.deep.equal([]);
      const upper = { ...spec, RemoveHeadersConfig: { Quantity: 2, Items: [{ Header: 'X-POWERED-BY' }, { Header: 'Lambda-Web-Logstream' }] } };
      expect(checkResponseHeadersPolicy(upper)).to.deep.equal([]);
      const removing = headers => ({ ...spec, RemoveHeadersConfig: { Quantity: headers.length, Items: headers.map(Header => ({ Header })) } });
      expect(checkResponseHeadersPolicy(removing(['lambda-web-logstream', 'x-powered-by', 'lambda-web-request-id'])))
        .to.deep.equal(['removes lambda-web-logstream,lambda-web-request-id,x-powered-by, expected lambda-web-logstream,x-powered-by']);
      expect(checkResponseHeadersPolicy(removing(['x-powered-by']))).to.have.length(1);
      expect(checkResponseHeadersPolicy({ ...spec, RemoveHeadersConfig: undefined })).to.deep.equal(['removes nothing, expected lambda-web-logstream,x-powered-by']);
      expect(checkResponseHeadersPolicy({ ...spec, RemoveHeadersConfig: { ...spec.RemoveHeadersConfig, Quantity: 3 } })).to.have.length(1);
      expect(checkResponseHeadersPolicy({ ...spec, Name: 'ChronasApiResponseHeadersV0' })).to.deep.equal(['Name is ChronasApiResponseHeadersV0, expected ChronasApiResponseHeadersV1']);
      expect(checkResponseHeadersPolicy({ ...spec, SecurityHeadersConfig: { FrameOptions: { FrameOption: 'DENY', Override: true } } })).to.deep.equal(['must not set security headers (the app does)']);
      expect(checkResponseHeadersPolicy({ ...spec, CorsConfig: { AccessControlAllowCredentials: false } })).to.deep.equal(['must not set CORS headers (the app does)']);
      expect(checkResponseHeadersPolicy({ ...spec, CustomHeadersConfig: { Quantity: 1, Items: [{ Header: 'X-A', Value: 'b', Override: true }] } })).to.deep.equal(['must not add custom headers']);
      expect(checkResponseHeadersPolicy({ ...spec, ServerTimingHeadersConfig: { Enabled: true, SamplingRate: 1 } })).to.deep.equal(['must not add Server-Timing']);
      // What the API returns for settings that are off.
      expect(checkResponseHeadersPolicy({ ...spec, CustomHeadersConfig: { Quantity: 0 }, ServerTimingHeadersConfig: { Enabled: false }, SecurityHeadersConfig: {} })).to.deep.equal([]);
    });
  });

  // lib.sh runs `node "$EDGE_DIR/edge-config.mjs"` with the directory as
  // given. Through a symlink (macOS /tmp is /private/tmp) the old check
  // compared the real module URL with the symlinked argv[1]: the command
  // printed nothing, and policies.sh reported '==>  is missing'.
  describe('# command line', () => {
    const EDGE_DIR = path.join(__dirname, '../../../infra/api-edge');
    const run = (script, ...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });

    it('runs from its real path and through a symlinked directory', () => {
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'edge-config-'));
      try {
        symlinkSync(EDGE_DIR, path.join(tmp, 'api-edge'), 'dir');
        for (const script of [path.join(EDGE_DIR, 'edge-config.mjs'), path.join(tmp, 'api-edge', 'edge-config.mjs')]) {
          expect(JSON.parse(run(script, 'policy-spec', 'public')), script).to.deep.equal(POLICY_SPECS.public);
          expect(run(script, 'previous-policy-name', 'public'), script).to.equal('ChronasApiPublicV3\n');
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('prints and checks the response headers policy, and validate needs --response-headers-id', () => {
      const script = path.join(EDGE_DIR, 'edge-config.mjs');
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'edge-config-'));
      const call = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
      try {
        expect(JSON.parse(run(script, 'response-headers-policy-spec'))).to.deep.equal(RESPONSE_HEADERS_POLICY_SPEC);
        const policy = path.join(tmp, 'policy.json');
        // As `get-response-headers-policy-config --query ResponseHeadersPolicyConfig` prints it, and with the ETag wrapper.
        writeFileSync(policy, JSON.stringify(RESPONSE_HEADERS_POLICY_SPEC));
        expect(call('check-response-headers-policy', '--config', policy)).to.include({ status: 0, stdout: 'response headers policy matches\n' });
        writeFileSync(policy, JSON.stringify({ ETag: 'E1', ResponseHeadersPolicyConfig: { ...RESPONSE_HEADERS_POLICY_SPEC, CorsConfig: {} } }));
        const differs = call('check-response-headers-policy', '--config', policy);
        expect(differs.status).to.equal(1);
        expect(differs.stderr).to.include('must not set CORS headers');

        const live = path.join(tmp, 'live.json');
        writeFileSync(live, JSON.stringify({ ETag: 'E1', DistributionConfig: LIVE_2026_12_11 }));
        const common = ['validate', '--config', live, '--dynamic-id', LIVE_IDS.dynamic, '--public-id', LIVE_IDS.publicV4];
        expect(call(...common, '--response-headers-id', 'none', '--require-origin-http2')).to.include({ status: 0, stdout: 'valid\n' });
        expect(call(...common, '--response-headers-id', HEADERS_ID).status).to.equal(1);
        const without = call(...common);
        expect(without.status).to.equal(1);
        expect(without.stderr).to.include('policyIds.responseHeaders is required');

        const target = call('render', '--live', live, '--dynamic-id', LIVE_IDS.dynamic, '--public-id', LIVE_IDS.publicV4, '--response-headers-id', HEADERS_ID,
          '--assign', 'default=WebFunctionOrigin,areas=WebFunctionOrigin,metadata=WebFunctionOrigin,markers=WebFunctionOrigin', '--drop-api-gateway');
        expect(target.status, target.stderr).to.equal(0);
        expect(JSON.parse(target.stdout)).to.deep.equal(withHeadersPolicy(LIVE_2026_12_11));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('isMainModule compares through realpath, and is false when imported or without a script', () => {
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'edge-config-'));
      try {
        symlinkSync(EDGE_DIR, path.join(tmp, 'api-edge'), 'dir');
        const moduleUrl = pathToFileURL(path.join(EDGE_DIR, 'edge-config.mjs')).href;
        expect(isMainModule(moduleUrl, path.join(EDGE_DIR, 'edge-config.mjs'))).to.equal(true);
        expect(isMainModule(moduleUrl, path.join(tmp, 'api-edge', 'edge-config.mjs'))).to.equal(true);
        expect(isMainModule(moduleUrl, path.join(EDGE_DIR, 'lib.sh'))).to.equal(false);
        expect(isMainModule(moduleUrl, path.join(tmp, 'missing.mjs'))).to.equal(false);
        expect(isMainModule(moduleUrl, undefined)).to.equal(false);
        // As imported by this test: argv[1] is mocha.
        expect(isMainModule()).to.equal(false);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});

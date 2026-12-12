import { describe, it, before, after, beforeEach } from 'mocha';
import { expect } from 'chai';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import { POLICY_SPECS, RESPONSE_HEADERS_POLICY_SPEC } from '../../../infra/api-edge/edge-config.mjs';

/**
 * infra/api-edge/policies.sh and apply-cloudfront.sh, run for real against a
 * stand-in AWS CLI (helpers/aws-cli-stub.js) first on PATH, starting from the
 * production state of 2026-12-11 (fixtures/live-distribution-config-2026-12-11.json:
 * ChronasApiPublicV4 on the public behaviors, no response headers policy).
 * The order is policies.sh, then apply-cloudfront.sh: the dry runs work
 * before the response headers policy exists, --apply doesn't, and the only
 * change to the distribution is ResponseHeadersPolicyId on its four behaviors.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const EDGE = path.join(ROOT, 'infra/api-edge');
const STUB = path.join(ROOT, 'server/tests/helpers/aws-cli-stub.js');
const PROFILE = 'api-edge-policies-test-stub';
const LIVE = JSON.parse(fs.readFileSync(path.join(EDGE, 'fixtures/live-distribution-config-2026-12-11.json'), 'utf8'));
const DYNAMIC = '113a9e01-bbbd-46f8-bbd5-760b70b2ab47';
const V3 = '0862a230-d0d7-40d0-a421-fcfcf7381ea2';
const V4 = '0cdec506-5eec-4b4e-9b91-9b1a1746456b';
const HEADERS_NAME = RESPONSE_HEADERS_POLICY_SPEC.Name;
const CREATED = `created-${HEADERS_NAME}`;
const ASSIGN = ['--assign', 'default=WebFunctionOrigin,areas=WebFunctionOrigin,metadata=WebFunctionOrigin,markers=WebFunctionOrigin', '--drop-api-gateway'];
const CREATE = ['--apply', '--confirm', 'create edge policies'];
const APPLY = ['--apply', '--confirm', 'apply E1KTIK2H0W8J2Q'];
// The two response headers policies of the frontend distribution, to show the lookup goes by name.
const FRONTEND_POLICIES = { 'chronas-frontend-security-headers-enforce': 'e6dcb973-0000', 'chronas-frontend-security-headers-report-only': 'ca78469d-0000' };

const has = tool => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0;
const hasTools = ['bash', 'jq', 'git', 'node', 'diff'].every(has);
const behaviors = config => [config.DefaultCacheBehavior, ...config.CacheBehaviors.Items];

describe('## infra/api-edge policies.sh and apply-cloudfront.sh (response headers policy)', function () {
  this.timeout(60000);
  let dir;
  let state;
  let backups;

  before(function () {
    if (!hasTools) this.skip();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-edge-policies-test-'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'aws'), `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`, { mode: 0o755 });
    state = path.join(dir, 'state');
    backups = path.join(dir, 'backups');
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (name, value) => fs.writeFileSync(path.join(state, name), JSON.stringify(value, null, 2));
  const read = name => JSON.parse(fs.readFileSync(path.join(state, name), 'utf8'));

  function reset({ headersPolicies = FRONTEND_POLICIES, headersConfigs = {}, cacheConfigs = {}, live = LIVE } = {}) {
    for (const d of [state, backups]) {
      fs.rmSync(d, { recursive: true, force: true });
      fs.mkdirSync(d, { recursive: true });
    }
    write('policies.json', { ChronasApiDynamicV3: DYNAMIC, ChronasApiPublicV4: V4, ChronasApiPublicV3: V3 });
    write('cache-policy-configs.json', { [DYNAMIC]: POLICY_SPECS.dynamic, [V4]: POLICY_SPECS.public, [V3]: POLICY_SPECS.publicV3, ...cacheConfigs });
    write('response-headers-policies.json', headersPolicies);
    write('response-headers-policy-configs.json', headersConfigs);
    write('distribution-config.json', { ETag: 'E1', DistributionConfig: live });
  }

  function run(script, args = []) {
    fs.rmSync(path.join(state, 'calls.log'), { force: true });
    const result = spawnSync(path.join(EDGE, script), args, {
      encoding: 'utf8',
      env: {
        PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
        HOME: process.env.HOME,
        AWS_EDGE_PROFILE: PROFILE,
        AWS_CONFIG_FILE: path.join(dir, 'no-config'),
        AWS_SHARED_CREDENTIALS_FILE: path.join(dir, 'no-credentials'),
        EDGE_BACKUP_DIR: backups,
        STUB_PROFILE: PROFILE,
        STUB_STATE: state
      }
    });
    const log = fs.existsSync(path.join(state, 'calls.log')) ? fs.readFileSync(path.join(state, 'calls.log'), 'utf8') : '';
    const calls = log.split('\n').filter(Boolean).map(line => JSON.parse(line));
    const commands = calls.map(c => c.filter(a => !a.startsWith('--') && a !== PROFILE).slice(0, 2).join(' '));
    // Calls that change something; the offline request skeleton (lib.sh's CLI check) doesn't.
    const changes = calls.filter(c => !c.includes('--generate-cli-skeleton'))
      .map(c => c.filter(a => !a.startsWith('--') && a !== PROFILE).slice(0, 2).join(' '))
      .filter(c => /^cloudfront (create|update|delete)-/.test(c));
    // The diff lines apply-cloudfront.sh prints (live → target).
    const diff = result.stderr.split('\n').filter(line => /^[<>] /.test(line));
    return { code: result.status, out: result.stdout, err: result.stderr, calls, commands, changes, diff };
  }
  const writes = r => r.changes;
  const snapshots = () => fs.readdirSync(backups);

  describe('# policies.sh', () => {
    beforeEach(() => reset());

    it('dry run: the cache policies exist and match, the response headers policy is missing; nothing is created', () => {
      const r = run('policies.sh');
      expect(r.code, r.err).to.equal(0);
      expect(r.err).to.contain(`ChronasApiDynamicV3 exists: ${DYNAMIC}`);
      expect(r.err).to.contain(`ChronasApiPublicV4 exists: ${V4}`);
      expect(r.err).to.contain(`${HEADERS_NAME} is missing; it would be created as:`);
      expect(r.err).to.contain('"lambda-web-logstream"');
      expect(r.err).to.contain('Dry run. To apply, re-run with: --apply --confirm "create edge policies"');
      expect(writes(r)).to.deep.equal([]);
      r.calls.forEach(c => expect(c.slice(0, 2)).to.deep.equal(['--profile', PROFILE]));
    });

    it('--apply with another phrase creates nothing', () => {
      const r = run('policies.sh', ['--apply', '--confirm', 'create cache policies']);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('confirmation phrase mismatch; expected exactly: create edge policies');
      expect(writes(r)).to.deep.equal([]);
    });

    it('--apply creates only the response headers policy, exactly as specified; a second run creates nothing', () => {
      const r = run('policies.sh', CREATE);
      expect(r.code, r.err).to.equal(0);
      expect(writes(r)).to.deep.equal(['cloudfront create-response-headers-policy']);
      expect(r.out.trim()).to.equal(CREATED);
      expect(read('response-headers-policy-configs.json')[CREATED]).to.deep.equal(RESPONSE_HEADERS_POLICY_SPEC);
      expect(read('response-headers-policies.json')).to.deep.equal({ ...FRONTEND_POLICIES, [HEADERS_NAME]: CREATED });

      const again = run('policies.sh', CREATE);
      expect(again.code, again.err).to.equal(0);
      expect(again.err).to.contain(`${HEADERS_NAME} exists: ${CREATED}`);
      expect(again.err).to.contain('All policies exist and match their specs.');
      expect(writes(again)).to.deep.equal([]);
    });

    it('stops when an existing response headers policy differs from its spec, and creates nothing', () => {
      reset({
        headersPolicies: { [HEADERS_NAME]: 'rh-live' },
        headersConfigs: { 'rh-live': { ...RESPONSE_HEADERS_POLICY_SPEC, SecurityHeadersConfig: { FrameOptions: { FrameOption: 'DENY', Override: true } } } }
      });
      const r = run('policies.sh', CREATE);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('must not set security headers');
      expect(r.err).to.contain('response headers policy rh-live differs from its spec');
      expect(writes(r)).to.deep.equal([]);
    });

    it('refuses an unknown argument before any AWS call', () => {
      const r = run('policies.sh', ['--aply']);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('unknown argument --aply');
      expect(r.calls).to.deep.equal([]);
    });
  });

  describe('# apply-cloudfront.sh', () => {
    beforeEach(() => reset());

    it('dry run before the policy exists: snapshot, then a diff of only ResponseHeadersPolicyId on the four behaviors, with a placeholder', () => {
      const r = run('apply-cloudfront.sh', ASSIGN);
      expect(r.code, r.err).to.equal(0);
      expect(r.err).to.contain(`${HEADERS_NAME} doesn't exist yet (run policies.sh first)`);
      expect(r.diff).to.have.length(4);
      r.diff.forEach(line => expect(line).to.match(new RegExp(`^> +"ResponseHeadersPolicyId": "not-created-yet-${HEADERS_NAME}",$`)));
      expect(r.err).to.contain('Dry run. To apply, re-run with: --apply --confirm "apply E1KTIK2H0W8J2Q"');
      expect(writes(r)).to.deep.equal([]);
      expect(snapshots()).to.have.length(1);
      expect(snapshots()[0]).to.match(/^\d{8}T\d{6}Z-before-apply$/);
    });

    it('--apply refuses while the policy doesn\'t exist', () => {
      const r = run('apply-cloudfront.sh', [...ASSIGN, ...APPLY]);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain(`${HEADERS_NAME} doesn't exist; run policies.sh --apply first`);
      expect(writes(r)).to.deep.equal([]);
      expect(read('distribution-config.json')).to.deep.equal({ ETag: 'E1', DistributionConfig: LIVE });
    });

    it('after policies.sh: --apply attaches the policy to the four behaviors and changes nothing else; then the diff is empty', () => {
      expect(run('policies.sh', CREATE).code).to.equal(0);
      const dry = run('apply-cloudfront.sh', ASSIGN);
      expect(dry.code, dry.err).to.equal(0);
      expect(dry.diff).to.have.length(4);
      dry.diff.forEach(line => expect(line).to.match(new RegExp(`^> +"ResponseHeadersPolicyId": "${CREATED}",$`)));

      const r = run('apply-cloudfront.sh', [...ASSIGN, ...APPLY]);
      expect(r.code, r.err).to.equal(0);
      expect(writes(r)).to.deep.equal(['cloudfront update-distribution', 'cloudfront create-invalidation']);
      const update = r.calls.find(c => c.includes('update-distribution') && c.includes('--if-match'));
      expect(update[update.indexOf('--if-match') + 1]).to.equal('E1');
      const stored = read('distribution-config.json');
      expect(stored.ETag).to.equal('E2');
      const expected = JSON.parse(JSON.stringify(LIVE));
      behaviors(expected).forEach((b) => { b.ResponseHeadersPolicyId = CREATED; });
      expect(stored.DistributionConfig).to.deep.equal(expected);
      expect(r.err).to.contain('Applied. Rollback: restore');
      // The after-apply snapshot keeps the policy config next to the distribution config.
      const after = snapshots().find(name => name.endsWith('-after-apply'));
      expect(fs.readdirSync(path.join(backups, after))).to.include(`response-headers-policy-${CREATED}.json`);

      const again = run('apply-cloudfront.sh', ASSIGN);
      expect(again.code, again.err).to.equal(0);
      expect(again.diff).to.deep.equal([]);
    });

    it('stops on drift: an unknown response headers policy on a behavior', () => {
      const live = JSON.parse(JSON.stringify(LIVE));
      live.CacheBehaviors.Items[1].ResponseHeadersPolicyId = 'someone-elses-policy';
      reset({ live });
      const r = run('apply-cloudfront.sh', ASSIGN);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('live distribution drifted from both the pre-P4 snapshot and the §6 target');
      expect(writes(r)).to.deep.equal([]);
    });

    it('stops before the snapshot when a cache policy differs from its spec (a failure inside $(policy_ids))', () => {
      reset({ cacheConfigs: { [V4]: { ...POLICY_SPECS.public, MaxTTL: 86400 } } });
      const r = run('apply-cloudfront.sh', ASSIGN);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain(`cache policy ${V4} differs from the public spec`);
      expect(r.commands).to.not.include('cloudfront get-distribution-config');
      expect(snapshots()).to.deep.equal([]);
    });

    it('stops before the snapshot when the response headers policy differs from its spec', () => {
      reset({
        headersPolicies: { [HEADERS_NAME]: 'rh-live' },
        headersConfigs: { 'rh-live': { ...RESPONSE_HEADERS_POLICY_SPEC, RemoveHeadersConfig: { Quantity: 1, Items: [{ Header: 'X-Powered-By' }] } } }
      });
      const r = run('apply-cloudfront.sh', [...ASSIGN, ...APPLY]);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('response headers policy rh-live differs from its spec');
      expect(writes(r)).to.deep.equal([]);
      expect(snapshots()).to.deep.equal([]);
    });
  });
});

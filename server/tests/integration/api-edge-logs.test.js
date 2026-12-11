import { describe, it, before, after, beforeEach } from 'mocha';
import { expect } from 'chai';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * infra/api-edge/edge-logs.sh, run for real against a stand-in AWS CLI
 * (helpers/aws-cli-stub.js) first on PATH, starting from the production state
 * of 2026-12-11: no delivery source, destination or delivery for the API
 * distribution, no edge log group, and the two Web Function log groups kept 3
 * days. Also the field selection: a typical JSON record must stay under the
 * 750 bytes per request that CloudFront delivers to CloudWatch Logs at no
 * charge (bytes beyond them are billed as CloudWatch Logs ingestion).
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const EDGE = path.join(ROOT, 'infra/api-edge');
const SCRIPT = path.join(EDGE, 'edge-logs.sh');
const STUB = path.join(ROOT, 'server/tests/helpers/aws-cli-stub.js');
const PROFILE = 'api-edge-logs-test-stub';
const DISTRIBUTION_ARN = 'arn:aws:cloudfront::937826731833:distribution/E1KTIK2H0W8J2Q';
const LOG_GROUP_ARN = 'arn:aws:logs:us-east-1:937826731833:log-group:chronas-api-edge-access';
const DESTINATION_ARN = 'arn:aws:logs:us-east-1:937826731833:delivery-destination:chronas-api-edge-access';
const WEB_GROUPS = ['/aws/lambda/web/chronas-api', '/aws/lambda/web/chronas-api.local'];
const ENABLE = ['enable', '--apply', '--confirm', 'enable edge logs'];
const DISABLE = ['disable', '--apply', '--confirm', 'disable edge logs'];
const TEMPLATE = JSON.parse(fs.readFileSync(path.join(EDGE, 'fixtures/cloudfront-access-log-fields-2026-12-11.json'), 'utf8'));

const has = tool => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0;
const hasTools = ['bash', 'jq', 'git', 'node'].every(has);
// The value of a variable or array in constants.sh, as bash sees it.
const constant = name => spawnSync('bash', ['-c', `source "$1/constants.sh"; printf '%s\\n' "\${${name}[@]}"`, 'bash', EDGE], { encoding: 'utf8' })
  .stdout.split('\n').filter(Boolean);
const FIELDS = hasTools ? constant('EDGE_LOG_FIELDS') : [];

describe('## infra/api-edge/edge-logs.sh (CloudFront access logs, log retention)', function () {
  this.timeout(60000);
  let dir;
  let state;
  let backups;

  before(function () {
    if (!hasTools) this.skip();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-edge-logs-test-'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'aws'), `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`, { mode: 0o755 });
    state = path.join(dir, 'state');
    backups = path.join(dir, 'backups');
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const logsState = () => JSON.parse(fs.readFileSync(path.join(state, 'logs.json'), 'utf8'));
  const webGroup = (name, retentionInDays = 3) => ({
    logGroupName: name, arn: `arn:aws:logs:eu-west-1:937826731833:log-group:${name}:*`, retentionInDays, storedBytes: 105000, logGroupClass: 'STANDARD'
  });

  function reset(logs = {}) {
    for (const d of [state, backups]) {
      fs.rmSync(d, { recursive: true, force: true });
      fs.mkdirSync(d, { recursive: true });
    }
    const initial = { sources: [], destinations: [], deliveries: [], groups: { 'eu-west-1': WEB_GROUPS.map(name => webGroup(name)), 'us-east-1': [] }, ...logs };
    fs.writeFileSync(path.join(state, 'logs.json'), JSON.stringify(initial));
  }

  function run(args = []) {
    fs.rmSync(path.join(state, 'calls.log'), { force: true });
    const result = spawnSync(SCRIPT, args, {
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
    const regionOf = c => c[c.indexOf('--region') + 1];
    const writes = calls.filter(c => c[2] === 'logs' && !/^describe-/.test(c[3])).map(c => `${regionOf(c)} ${c[3]}`);
    // eslint-disable-next-line no-control-regex
    return { code: result.status, out: result.stdout, err: result.stderr.replace(/\u001b\[[0-9;]*m/g, ''), calls, writes };
  }
  const snapshots = () => fs.readdirSync(backups);

  describe('# status and dry runs', () => {
    beforeEach(() => reset());

    it('status (the default) shows what is in place and changes nothing', () => {
      for (const args of [[], ['status']]) {
        const r = run(args);
        expect(r.code, r.err).to.equal(0);
        expect(r.err).to.contain('delivery source chronas-api-edge: none');
        expect(r.err).to.contain('delivery: none (nothing is logged)');
        expect(r.err).to.contain('log group chronas-api-edge-access: none');
        expect(r.err).to.contain('/aws/lambda/web/chronas-api: retention 3 days (target 30)');
        expect(r.err).to.contain('/aws/lambda/web/chronas-api.local: retention 3 days (target 30)');
        expect(r.writes).to.deep.equal([]);
        expect(snapshots()).to.deep.equal([]);
        r.calls.forEach(c => expect(c.slice(0, 2)).to.deep.equal(['--profile', PROFILE]));
      }
    });

    it('enable dry run: plans every step, snapshots the delivery state, writes nothing', () => {
      const r = run(['enable']);
      expect(r.code, r.err).to.equal(0);
      for (const step of [
        'create log group chronas-api-edge-access in us-east-1 (tag app=chronas)',
        'keep chronas-api-edge-access 30 days',
        `create delivery source chronas-api-edge: ACCESS_LOGS of ${DISTRIBUTION_ARN}`,
        `create delivery destination chronas-api-edge-access: json records to ${LOG_GROUP_ARN}`,
        `create the delivery chronas-api-edge -> chronas-api-edge-access with 15 fields: ${FIELDS.join(' ')}`,
        'keep /aws/lambda/web/chronas-api 30 days',
        'keep /aws/lambda/web/chronas-api.local 30 days'
      ]) expect(r.err).to.contain(`  - ${step}`);
      expect(r.err).to.contain('Dry run. To apply, re-run with: --apply --confirm "enable edge logs"');
      expect(r.writes).to.deep.equal([]);
      expect(snapshots()).to.have.length(1);
      expect(snapshots()[0]).to.match(/^\d{8}T\d{6}Z-edge-logs$/);
      expect(fs.readdirSync(path.join(backups, snapshots()[0])).sort())
        .to.deep.equal(['deliveries.json', 'delivery-destinations.json', 'delivery-sources.json', 'edge-log-group.json', 'web-log-groups.json']);
    });

    it('--apply with another phrase writes nothing', () => {
      const r = run(['enable', '--apply', '--confirm', 'enable edge logging']);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('confirmation phrase mismatch; expected exactly: enable edge logs');
      expect(r.writes).to.deep.equal([]);
    });

    it('refuses bad arguments before any AWS call', () => {
      for (const [args, message] of [
        [['enabel'], 'unknown argument enabel'],
        [['enable', 'disable'], 'one action at a time'],
        [['enable', '--delete-log-group'], '--delete-log-group goes with disable'],
        [['status', '--apply', '--confirm', 'enable edge logs'], 'status changes nothing']
      ]) {
        const r = run(args);
        expect(r.code, args.join(' ')).to.equal(1);
        expect(r.err).to.contain(message);
        expect(r.calls).to.deep.equal([]);
      }
    });
  });

  describe('# enable', () => {
    beforeEach(() => reset());

    it('creates the log group, source, destination and delivery in us-east-1 and keeps the API logs 30 days in eu-west-1', () => {
      const r = run(ENABLE);
      expect(r.code, r.err).to.equal(0);
      expect(r.writes).to.deep.equal([
        'us-east-1 create-log-group', 'us-east-1 put-retention-policy', 'us-east-1 put-delivery-source', 'us-east-1 put-delivery-destination',
        'us-east-1 create-delivery', 'eu-west-1 put-retention-policy', 'eu-west-1 put-retention-policy'
      ]);
      const logs = logsState();
      expect(logs.groups['us-east-1']).to.have.length(1);
      expect(logs.groups['us-east-1'][0]).to.include({ logGroupName: 'chronas-api-edge-access', retentionInDays: 30 });
      expect(logs.groups['us-east-1'][0].tags).to.deep.equal({ app: 'chronas' });
      expect(logs.sources).to.have.length(1);
      expect(logs.sources[0]).to.include({ name: 'chronas-api-edge', logType: 'ACCESS_LOGS' });
      expect(logs.sources[0].resourceArns).to.deep.equal([DISTRIBUTION_ARN]);
      expect(logs.destinations).to.have.length(1);
      expect(logs.destinations[0]).to.include({ name: 'chronas-api-edge-access', outputFormat: 'json', arn: DESTINATION_ARN });
      expect(logs.destinations[0].deliveryDestinationConfiguration).to.deep.equal({ destinationResourceArn: LOG_GROUP_ARN });
      expect(logs.deliveries).to.have.length(1);
      expect(logs.deliveries[0]).to.include({ deliverySourceName: 'chronas-api-edge', deliveryDestinationArn: DESTINATION_ARN });
      expect(logs.deliveries[0].recordFields).to.deep.equal(FIELDS);
      expect(logs.groups['eu-west-1'].map(g => [g.logGroupName, g.retentionInDays])).to.deep.equal(WEB_GROUPS.map(name => [name, 30]));
      expect(r.err).to.contain('aws logs tail chronas-api-edge-access --region us-east-1');
      expect(r.err).to.contain('A day later, check the record size (bytes beyond 750 per request are billed): infra/api-edge/README.md#record-size');
      expect(fs.readFileSync(path.join(EDGE, 'README.md'), 'utf8')).to.contain('\n#### Record size\n');
    });

    it('a second run changes nothing and takes no snapshot', () => {
      expect(run(ENABLE).code).to.equal(0);
      const before = logsState();
      fs.rmSync(backups, { recursive: true, force: true });
      fs.mkdirSync(backups);
      const r = run(ENABLE);
      expect(r.code, r.err).to.equal(0);
      expect(r.err).to.contain('delivery: delivery1, the 15 fields of EDGE_LOG_FIELDS');
      expect(r.err).to.contain('log group chronas-api-edge-access: 30 days, 0 bytes stored, class STANDARD');
      expect(r.err).to.contain(`delivery destination chronas-api-edge-access: json records to ${LOG_GROUP_ARN}`);
      expect(r.err).to.contain('Nothing to change.');
      expect(r.writes).to.deep.equal([]);
      expect(snapshots()).to.deep.equal([]);
      expect(logsState()).to.deep.equal(before);
    });

    it('a delivery with other fields gets the fields in place; one step left undone is the only step', () => {
      expect(run(ENABLE).code).to.equal(0);
      const logs = logsState();
      logs.deliveries[0].recordFields = ['timestamp', 'c-ip', 'cs(Cookie)'];
      logs.groups['eu-west-1'][1].retentionInDays = 3;
      fs.writeFileSync(path.join(state, 'logs.json'), JSON.stringify(logs));
      const r = run(ENABLE);
      expect(r.code, r.err).to.equal(0);
      expect(r.writes).to.deep.equal(['us-east-1 update-delivery-configuration', 'eu-west-1 put-retention-policy']);
      expect(logsState().deliveries.map(d => [d.id, d.recordFields])).to.deep.equal([['delivery1', FIELDS]]);
      expect(logsState().groups['eu-west-1'].map(g => g.retentionInDays)).to.deep.equal([30, 30]);
    });

    it('refuses another delivery source of the distribution (one per distribution) and writes nothing', () => {
      reset({ sources: [{ name: 'someone-else', arn: 'arn:x', resourceArns: [DISTRIBUTION_ARN], service: 'cloudfront', logType: 'ACCESS_LOGS' }] });
      for (const args of [['enable'], ENABLE]) {
        const r = run(args);
        expect(r.code).to.equal(1);
        expect(r.err).to.contain('the distribution already has the delivery source someone-else (one per distribution)');
        expect(r.writes).to.deep.equal([]);
      }
    });

    it('refuses a destination with another output format, which can\'t change', () => {
      reset({
        destinations: [{
          name: 'chronas-api-edge-access', arn: DESTINATION_ARN, outputFormat: 'plain', deliveryDestinationType: 'CWL', deliveryDestinationConfiguration: { destinationResourceArn: LOG_GROUP_ARN }
        }]
      });
      const r = run(ENABLE);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('delivery destination chronas-api-edge-access differs (its output format is fixed when it is created); run disable first');
      expect(r.writes).to.deep.equal([]);
    });

    it('refuses a source of that name for something else', () => {
      reset({ sources: [{ name: 'chronas-api-edge', arn: 'arn:x', resourceArns: ['arn:aws:cloudfront::937826731833:distribution/EOTHER'], logType: 'ACCESS_LOGS' }] });
      const r = run(ENABLE);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('delivery source chronas-api-edge is not the ACCESS_LOGS of E1KTIK2H0W8J2Q');
      expect(r.writes).to.deep.equal([]);
    });

    it('fails closed when a lookup fails', () => {
      fs.rmSync(path.join(state, 'calls.log'), { force: true });
      const r = spawnSync(SCRIPT, ['enable'], {
        encoding: 'utf8',
        env: {
          PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, HOME: process.env.HOME, AWS_EDGE_PROFILE: PROFILE, EDGE_BACKUP_DIR: backups,
          AWS_CONFIG_FILE: path.join(dir, 'no-config'), AWS_SHARED_CREDENTIALS_FILE: path.join(dir, 'no-credentials'),
          STUB_PROFILE: PROFILE, STUB_STATE: state, STUB_FAIL: 'describe-deliveries'
        }
      });
      expect(r.status).to.not.equal(0); // the CLI's own status (set -e)
      expect(r.stderr).to.contain('AccessDenied');
      expect(r.stderr).to.not.contain('Plan:');
    });
  });

  describe('# disable', () => {
    beforeEach(() => {
      reset();
      expect(run(ENABLE).code).to.equal(0);
    });

    it('dry run plans deleting the delivery, source and destination, and keeps the log group', () => {
      const r = run(['disable']);
      expect(r.code, r.err).to.equal(0);
      expect(r.err).to.contain('  - delete delivery delivery1 (CloudFront stops logging)');
      expect(r.err).to.contain('  - delete delivery source chronas-api-edge');
      expect(r.err).to.contain('  - delete delivery destination chronas-api-edge-access');
      expect(r.err).to.contain('log group chronas-api-edge-access stays and expires by its retention');
      expect(r.err).to.contain('Dry run. To apply, re-run with: --apply --confirm "disable edge logs"');
      expect(r.writes).to.deep.equal([]);
    });

    it('--apply deletes them in order, keeps the log group and the Web Function retention; again: nothing to change', () => {
      const r = run(DISABLE);
      expect(r.code, r.err).to.equal(0);
      expect(r.writes).to.deep.equal(['us-east-1 delete-delivery', 'us-east-1 delete-delivery-source', 'us-east-1 delete-delivery-destination']);
      const logs = logsState();
      expect([logs.sources, logs.destinations, logs.deliveries]).to.deep.equal([[], [], []]);
      expect(logs.groups['us-east-1'].map(g => g.logGroupName)).to.deep.equal(['chronas-api-edge-access']);
      expect(logs.groups['eu-west-1'].map(g => g.retentionInDays)).to.deep.equal([30, 30]);
      const again = run(DISABLE);
      expect(again.code, again.err).to.equal(0);
      expect(again.err).to.contain('Nothing to change.');
      expect(again.writes).to.deep.equal([]);
    });

    it('--delete-log-group also deletes the log group', () => {
      const r = run(['disable', '--delete-log-group', '--apply', '--confirm', 'disable edge logs']);
      expect(r.code, r.err).to.equal(0);
      expect(r.writes).to.include('us-east-1 delete-log-group');
      expect(logsState().groups['us-east-1']).to.deep.equal([]);
    });

    it('then enable sets it all up again', () => {
      expect(run(DISABLE).code).to.equal(0);
      const r = run(ENABLE);
      expect(r.code, r.err).to.equal(0);
      expect(r.writes).to.deep.equal(['us-east-1 put-delivery-source', 'us-east-1 put-delivery-destination', 'us-east-1 create-delivery']);
      expect(logsState().deliveries.map(d => d.recordFields)).to.deep.equal([FIELDS]);
    });
  });

  describe('# fields', () => {
    it('names the client and says whether the origin answered; no cookies; all allowed by CloudFront for CloudWatch Logs', () => {
      expect(FIELDS).to.have.length(15);
      for (const field of ['c-ip', 'asn', 'cs(User-Agent)', 'cs-uri-stem', 'cs-uri-query', 'sc-status', 'x-edge-detailed-result-type', 'origin-fbl', 'timestamp(ms)']) {
        expect(FIELDS, field).to.include(field);
      }
      expect(FIELDS).to.not.include('cs(Cookie)');
      expect(TEMPLATE.defaultFields).to.include('cs(Cookie)'); // so the fields are always named
      FIELDS.forEach(field => expect(TEMPLATE.allowedFields, field).to.include(field));
      expect(new Set(FIELDS).size).to.equal(FIELDS.length);
      expect(TEMPLATE.allowedOutputFormats).to.include(constant('EDGE_LOG_FORMAT')[0]);
    });

    it('a typical JSON record stays under the 750 bytes per request that are delivered at no charge', () => {
      const chrome = 'Mozilla/5.0%20(Windows%20NT%2010.0;%20Win64;%20x64)%20AppleWebKit/537.36%20(KHTML,%20like%20Gecko)%20Chrome/131.0.0.0%20Safari/537.36';
      const iphone = 'Mozilla/5.0%20(iPhone;%20CPU%20iPhone%20OS%2018_1%20like%20Mac%20OS%20X)%20AppleWebKit/605.1.15%20(KHTML,%20like%20Gecko)%20Version/18.1%20Mobile/15E148%20Safari/604.1';
      const values = {
        'timestamp(ms)': '1765460000123',
        'c-ip': '2a02:8109:b6c0:1d00:4c3e:2bff:fe1a:9c11',
        asn: '3209',
        'c-country': 'DE',
        'cs-method': 'GET',
        'cs-uri-stem': '/v1/metadata',
        'cs-uri-query': 'type=g&f=provinces%2Cruler%2Cculture%2Creligion%2Ccapital%2Cprovince%2CreligionGeneral',
        'sc-status': '200',
        'sc-bytes': '1048576',
        'time-taken': '0.123',
        'x-edge-location': 'FRA56-P5',
        'x-edge-detailed-result-type': 'RefreshHit',
        'cs(User-Agent)': iphone,
        'cs(Referer)': 'https://chronas.org/',
        'origin-fbl': '0.101'
      };
      FIELDS.forEach(field => expect(values, field).to.have.property(field));
      const bytes = (override = {}) => Buffer.byteLength(JSON.stringify(Object.fromEntries(FIELDS.map(f => [f, override[f] ?? values[f]]))));
      expect(bytes()).to.be.below(700);
      expect(bytes({ 'cs(User-Agent)': chrome })).to.be.below(700);
      expect(bytes({ 'cs-uri-query': 'type=g&locale=de&f=ruler_de%2Cculture_de%2Creligion_de%2CreligionGeneral_de' })).to.be.below(700);
      expect(bytes({ 'cs-uri-stem': '/v1/areas/1250', 'cs-uri-query': '-' })).to.be.below(600);
      // A user agent of 250 characters still fits.
      expect(bytes({ 'cs(User-Agent)': 'x'.repeat(250) })).to.be.below(750);
      // The client sets the path, query, user agent and referer, so long ones go
      // over; those bytes are billed (infra/api-edge/README.md, Record size).
      expect(bytes({ 'cs-uri-query': 'x'.repeat(400) })).to.be.above(750);
    });

    it('the Web Function log groups are kept 30 days, also by web-function.sh provision', () => {
      expect(constant('WEB_LOG_RETENTION_DAYS')).to.deep.equal(['30']);
      expect(constant('EDGE_LOG_RETENTION_DAYS')).to.deep.equal(['30']);
      expect(fs.readFileSync(path.join(EDGE, 'web-function.sh'), 'utf8')).to.contain('--retention-in-days "$WEB_LOG_RETENTION_DAYS"');
    });
  });
});

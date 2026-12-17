import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { readFile, readdir } from 'fs/promises';
import { fileURLToPath } from 'url';
import path from 'path';

import { runCollectionLocally, startLocalApi, runCollection, STORY_STATES } from '../helpers/postman-local.js';
import { linkedMarkerExtras } from '../../controllers/metadata.controller.js';
import { endpointCoverage, wasReached } from '../helpers/route-inventory.js';

/**
 * PostmanTests/chronas-enhanced.postman_collection.json is the check the
 * deploy workflow runs against production after every deploy; a failure
 * there rolls the deploy back. So the collection is tested here first,
 * before anything is deployed:
 *
 * - it passes against the real server on this machine (a broken assertion
 *   fails this run, not a deploy),
 * - it reaches every endpoint the API registers, so a new route needs a
 *   request in the collection,
 * - it calls every admin-only endpoint without a token as well,
 * - the writes the API accepts touch only the sandbox items,
 * - with the password no request is skipped, and without it (the Postman app
 *   with no environment) the run says so once instead of failing in many
 *   places and ending at a script error,
 * - the workflows run it with the newman version used here,
 * - the deploy workflow runs this suite before it deploys, and the pull
 *   request workflow runs it too, as steps that stop the job when they fail.
 *
 * `npm run test:postman:local` runs only this file, and
 * `npm run test:postman:coverage` adds the code coverage of the run.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const COLLECTION = path.join(ROOT, 'PostmanTests/chronas-enhanced.postman_collection.json');

const LOGIN = 'Login - Valid Credentials';

// Endpoints the collection must not get past the token check of, and why.
const NOT_REACHED_ON_PURPOSE = {
  'POST /v1/statistics/refresh': 'scans four tables and rewrites statistics.json'
};

// What a request the API accepted (not 401, not 410) may write: the login,
// and the sandbox items, which the collection removes again. Anything else
// would change real data in production on every deploy.
const SANDBOX_WRITES = [
  { request: /^POST \/v1\/auth\/login$/ },
  { request: /^POST \/v1\/markers$/, body: /"_id": "test_marker"/ },
  { request: /^(PUT|DELETE) \/v1\/markers\/test_marker(_renamed)?$/ },
  { request: /^POST \/v1\/metadata$/, body: /"_id": "test_metadata_item"/ },
  { request: /^(PUT|DELETE) \/v1\/metadata\/test_metadata_item(\/single)?$/ },
  { request: /^PUT \/v1\/metadata\/links\/(addLink|removeLink)$/, body: /"linkedItemKey1": "test_marker"/ },
  { request: /^PUT \/v1\/metadata\/culture\/single$/, body: /"subEntityId": "test_field"/ },
  { request: /^POST \/v1\/areas$/, body: /^\{\s*"year": ("9999"|9999),/ },
  { request: /^PUT \/v1\/areas$/, body: /^\{\s*"start": 9999,\s*"end": 9999,/ },
  { request: /^PUT \/v1\/areas$/, body: /^\{\s*"start": 9988,\s*"end": 9999,\s*"provinces": \[\s*"Postman_No_Such_Province"\s*\]/ },
  { request: /^PUT \/v1\/areas\/replace$/, body: /^\{\s*"start": 9999,\s*"end": 9999,\s*"(ruler|culture|religion)": "postman_/ },
  { request: /^(PUT|DELETE) \/v1\/areas\/9999$/ }
];

/** The names of the collection's requests, in the order they run. */
function requestNames(items) {
  return items.flatMap(item => (item.item ? requestNames(item.item) : [item.name]));
}

async function mountPaths() {
  const dir = path.join(ROOT, 'server/routes');
  const sources = await Promise.all((await readdir(dir)).map(file => readFile(path.join(dir, file), 'utf8')));
  return sources.flatMap(source => [...source.matchAll(/\.use\(\s*'([^']+)'/g)].map(match => match[1]));
}

describe('## Postman collection (the post-deploy check)', () => {
  let collection;
  let run;
  let endpoints;

  before(async function () {
    this.timeout(120000);
    collection = JSON.parse(await readFile(COLLECTION, 'utf8'));
    run = await runCollectionLocally(collection);
    const { default: router } = await import('../../routes/index.route.js');
    const requests = run.requests
      .filter(request => request.path.startsWith('/v1'))
      .map(request => ({ ...request, path: request.path.slice('/v1'.length) || '/' }));
    endpoints = endpointCoverage(router, requests, { base: '/v1', hints: await mountPaths() });
  });

  it('passes against the API on this machine, without a 5xx', () => {
    if (run.failures.length) console.log(`      server output:\n${run.serverOutput.slice(-2000)}`);
    expect(run.failures.map(f => `${f.name}: ${f.message}`), 'failed Postman assertions').to.deep.equal([]);
    expect(run.requests.filter(request => request.status === null || request.status >= 500)).to.deep.equal([]);
    expect(run.serverOutput).to.not.match(/http5xx|unhandledRejection|uncaughtException|errorAfterResponse/);
  });

  // Requests that need the admin token are skipped when there is none (see
  // the suite below). With the password nothing may be skipped: what the run
  // does not send, the deploy does not check.
  it('sends every request and checks the login', () => {
    expect(run.requests.map(request => request.name)).to.deep.equal(requestNames(collection.item));
    const login = run.requests.find(request => request.name === LOGIN);
    expect(login.status).to.equal(200);
    expect(login.tests).to.include.members([
      'Status code is 200',
      'Returns a JWT and the username, nothing else',
      'Token is an admin token that expires within 12 hours'
    ]);
  });

  it('reaches every endpoint the API registers', () => {
    const reached = endpoints.filter(wasReached);
    console.log(`      ${run.requests.length} requests, ${run.assertions} assertions, ` +
      `${reached.length} of ${endpoints.length} endpoints reached (${(100 * reached.length / endpoints.length).toFixed(1)}%)`);
    expect(endpoints.length).to.be.above(50);
    expect(endpoints.filter(e => e.id.includes('<router')).map(e => e.id), 'routers without a known mount path').to.deep.equal([]);
    // A new route needs a request in the collection (or an entry above, with the reason).
    expect(endpoints.filter(e => !wasReached(e)).map(e => e.id).sort()).to.deep.equal(Object.keys(NOT_REACHED_ON_PURPOSE).sort());
  });

  it('calls every admin-only endpoint without a token too (401)', () => {
    const adminOnly = endpoints.filter(e => e.admin);
    expect(adminOnly.length).to.be.above(15);
    expect(adminOnly.filter(e => !e.statuses.includes(401)).map(e => e.id)).to.deep.equal([]);
  });

  // The seed is the state after the import: BYZ links markers it created,
  // so the check of the story marker's year runs.
  it('checks the story marker of the import on the seed', () => {
    expect(storyTests(run)).to.deep.equal({ created: true, storyMarker: true });
  });

  it('is run by the workflows with the newman version it was tested with', async () => {
    const { devDependencies } = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    const dir = path.join(ROOT, '.github/workflows');
    const workflows = await Promise.all((await readdir(dir)).map(file => readFile(path.join(dir, file), 'utf8')));
    const runs = workflows.flatMap(source => source.match(/newman\S* run /g) || []);
    expect(runs.length).to.be.at.least(3);
    expect([...new Set(runs)]).to.deep.equal([`newman@${devDependencies.newman} run `]);
  });

  // Always done before a deploy: removing the step from one workflow fails
  // this test in the other.
  it('runs on every pull request and before every deploy', async () => {
    const workflow = name => readFile(path.join(ROOT, '.github/workflows', name), 'utf8');
    const { scripts } = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    // This file is part of the suite the workflows run.
    expect(scripts['test:integration']).to.match(/mocha .*server\/tests\/integration --recursive/);
    for (const name of ['deploy-prod.yml', 'pr-ci.yml']) {
      const steps = (await workflow(name)).split(/\n {6}- /);
      const gate = steps.filter(step => /^\s*run: npm run test:integration\s*$/m.test(step));
      expect(gate, `${name}: steps that run npm run test:integration`).to.have.length(1);
      // A failure must stop the job, and nothing may skip the step.
      expect(gate[0], name).to.not.match(/^\s*(continue-on-error|if):/m);
    }
    const deploy = await workflow('deploy-prod.yml');
    const deployStep = deploy.indexOf('- name: Deploy to the Lambda Web Function');
    expect(deployStep, 'the deploy step').to.be.above(-1);
    expect(deploy.indexOf('run: npm run test:integration')).to.be.within(0, deployStep);
  });

  it('writes only to the sandbox items', () => {
    const accepted = run.requests.filter(r => !['GET', 'HEAD', 'OPTIONS'].includes(r.method) && r.status !== 401 && r.status !== 410);
    expect(accepted.length).to.be.above(20);
    const outside = accepted.filter(r => !SANDBOX_WRITES.some(rule =>
      rule.request.test(`${r.method} ${r.path}`) && (!rule.body || rule.body.test(r.body))));
    expect(outside.map(r => `${r.name}: ${r.method} ${r.path} ${r.body.slice(0, 80)}`)).to.deep.equal([]);
  });
});

function storyTests(run) {
  const tests = name => run.requests.find(request => request.name === name).tests;
  return {
    created: tests('Get Linked Metadata of a ruler (story)').includes('Each marker the Wikidata import created has its fields and link type b'),
    storyMarker: tests('Wikidata markers in the year of a story marker (opt-in)').includes('Has the story marker of this year')
  };
}

/**
 * The collection checks only what holds for every row, so it passes in
 * every state of the Wikidata import (STORY_STATES in postman-local.js):
 * before it (or after a full revert), a stopped run, and after it (the seed
 * of the suite above).
 */
describe('## Postman collection in every state of the Wikidata import', () => {
  const runs = {};

  before(async function () {
    this.timeout(240000);
    const collection = JSON.parse(await readFile(COLLECTION, 'utf8'));
    for (const story of STORY_STATES.filter(state => state !== 'after')) {
      runs[story] = await runCollectionLocally(collection, { story });
    }
  });

  for (const [story, storyMarker] of [['before', false], ['partial', true]]) {
    it(`passes ${story === 'before' ? 'before the import' : 'after a stopped run'}, without a 5xx`, () => {
      const run = runs[story];
      expect(run.failures.map(f => `${f.name}: ${f.message}`), 'failed Postman assertions').to.deep.equal([]);
      expect(run.requests.filter(request => request.status === null || request.status >= 500)).to.deep.equal([]);
      expect(storyTests(run)).to.deep.equal({ created: true, storyMarker });
    });
  }

  // The deploy check must not fail on an address getLinked passes on as img.
  it('takes as img exactly what getLinked passes on', async () => {
    const text = await readFile(COLLECTION, 'utf8');
    const line = text.split('\n').find(l => l.includes('label + \': img\').to.be.a(\'string\')'));
    const pattern = new Function(`return ${/\.match\((\/.*\/)\);$/.exec(JSON.parse(line.trim().replace(/,$/, '')))[1]};`)();
    const host = 'https://upload.wikimedia.org';
    const ascii = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));
    const candidates = [
      host, `${host}/`, `${host}/a?`, `${host}/a#`, `${host}:443/a`, `${host}./a`, 'https://u@upload.wikimedia.org/a',
      'http://upload.wikimedia.org/a', 'HTTPS://upload.wikimedia.org/a', 'https://Upload.wikimedia.org/a',
      `${host}/${'a'.repeat(971)}`, `${host}/${'a'.repeat(972)}`,
      ...['.', '..', '%2e', '%2E', '.%2e', '%2e%2E', '...', '.a'].flatMap(seg => [`${host}/${seg}`, `${host}/${seg}/b`, `${host}/a/${seg}?q`]),
      ...[...ascii, 'ä'].flatMap(c => [`${host}/a${c}b`, `${host}/a?${c}`, `${host}/a#${c}`])
    ];
    const differ = candidates.filter(img => ('img' in linkedMarkerExtras({ img })) !== (pattern.test(img) && img.length <= 1000));
    expect(differ).to.deep.equal([]);
  });
});

/**
 * The password of the smoke account is not in the collection: the workflows
 * pass it as the variable smokePassword. Someone who runs the collection in
 * the Postman app has no password until they enter one, and the app ends a
 * run at the first script that throws ("Stop run if an error occurs" is on
 * by default; newman goes on). Before, such a run failed the login, then
 * every request that needs the admin token, and ended at the script that
 * reads the token: 616 of 854 tests, 7 failed, 1 error. Now it fails once,
 * with the reason, and skips the requests that need the token.
 */
describe('## Postman collection without the admin token', () => {
  let runs;

  // All runs happen here, not in the tests: in the whole integration suite a
  // root-level beforeEach (data-validation-shape.test.js) reseeds the
  // metadata table before every test.
  before(async function () {
    this.timeout(120000);
    const collection = JSON.parse(await readFile(COLLECTION, 'utf8'));
    const api = await startLocalApi();
    try {
      runs = {
        noVariable: await runCollection(collection, api, { password: null }),
        emptyVariable: await runCollection(collection, api, { password: '' }),
        wrongPassword: await runCollection(collection, api, { password: 'not-the-password-of-this-account' }),
        folderAlone: await runCollection(collection, api, { folder: 'Admin writes: markers (sandbox marker)' })
      };
    } finally {
      await api.stop();
    }
  });

  function failsOnceWithTheReason(run) {
    expect(run.failures.map(f => `${f.name}: ${f.test}`)).to.deep.equal([`${LOGIN}: smokePassword is set (the password of postman@aui.de)`]);
    expect(run.failures[0].error, 'a failed test, not an error that ends the run in the app').to.equal(false);
    expect(run.failures[0].message).to.match(/^smokePassword is not set\./).and.to.include('PostmanTests/README.md');
    // The checks that need no token still ran, and passed.
    expect(run.requests.length).to.be.above(100);
    expect(run.requests.filter(request => request.status === null || request.status >= 500)).to.deep.equal([]);
  }

  it('says once that smokePassword is not set (the app with no environment)', () => {
    failsOnceWithTheReason(runs.noVariable);
  });

  it('says the same when smokePassword is empty (the environment entry not filled in)', () => {
    failsOnceWithTheReason(runs.emptyVariable);
  });

  it('fails in the login when the password is wrong, and no script throws', () => {
    const run = runs.wrongPassword;
    expect(run.failures.map(f => f.test)).to.include('Status code is 200');
    expect([...new Set(run.failures.map(f => f.name))]).to.deep.equal([LOGIN]);
    expect(run.failures.filter(f => f.error)).to.deep.equal([]);
    expect(run.requests.length).to.be.above(100);
  });

  it('says that the login has not run when an admin folder is run alone', () => {
    const run = runs.folderAlone;
    expect(run.requests).to.deep.equal([]);
    expect(run.failures.map(f => `${f.name}: ${f.test}`)).to.deep.equal(['Cleanup: test_marker: There is an admin token']);
    expect(run.failures[0].error).to.equal(false);
    expect(run.failures[0].message).to.include('run "Login - Valid Credentials" first');
  });
});

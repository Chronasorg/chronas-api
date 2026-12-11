import { describe, it, before, after, beforeEach } from 'mocha';
import { expect } from 'chai';
import http from 'http';
import net from 'net';
import jwt from 'jsonwebtoken';

import { setupDynamoLocal, seedTable, clearTable } from '../helpers/dynamodb-local.js';
import { areaCache } from '../../models/dynamo/area.dynamo.js';
import { clearMetadataCaches } from '../../models/dynamo/metadata.dynamo.js';

/**
 * Requests that could change what the edge stores or what an early error
 * answer looks like, sent to the real app over real connections:
 *
 * - An Origin that is not exactly one allowed origin (repeated lines, which
 *   Node joins into one value) gets no CORS headers and is never cacheable:
 *   the public cache policy keys on Origin, so such a response must not be
 *   stored where visitors from chronas.org would get it.
 * - Errors the body parsers answer (malformed JSON, too large) carry the
 *   same security and CORS headers as every other response.
 * - Bodies: 16 KB without an Authorization header, 5 MB with one; a body
 *   announced larger is refused before it is read.
 */

const SECRET = process.env.JWT_SECRET || 'test-secret-key';
const ADMIN = jwt.sign({ id: 'admin@chronas.org', username: 'admin', privilege: 5 }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });
const KB = 1024;

const PUBLIC_READS = [
  '/v1/areas/1000',
  '/v1/markers?types=e&year=1066',
  '/v1/metadata?type=g&f=ruler,religion',
  '/v1/metadata?type=e&end=10&subtype=ew',
  '/v1/metadata/religion',
  '/v1/metadata/links/getLinked?source=1:e_Some_Event',
  '/v1/metadata?type=e&end=5'
];

describe('## Request hardening (real connections to the app)', () => {
  let server;
  let port;

  before(async function () {
    this.timeout(30000);
    await setupDynamoLocal();
    const app = (await import('../../../config/express.js')).default;
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    ({ port } = server.address());
  });

  after(() => new Promise(resolve => server.close(resolve)));

  beforeEach(async function () {
    this.timeout(15000);
    await clearTable('chronas-areas');
    await seedTable('chronas-areas', [{ _id: '1000', year: 1000, data: { Kiev: ['RUS', 'slavic', 'orthodox', 'Kiev', 1000] } }]);
    await clearTable('chronas-markers');
    await seedTable('chronas-markers', [{ _id: 'Battle_of_Hastings', name: 'Battle of Hastings', type: 'e', year: 1066, coo: [0, 50] }]);
    await clearTable('chronas-metadata');
    await seedTable('chronas-metadata', [
      { _id: 'ruler', type: 'g', data: { ENG: ['Kingdom of England', 'rgb(181,0,51)', 'Kingdom_of_England', ''] } },
      { _id: 'religion', type: 'g', data: { orthodox: ['Orthodox', 'rgb(0,0,255)', 'Orthodoxy', 'christian', ''] } },
      { _id: 'e_Some_Event', type: 'e', subtype: 'ew', year: 1066, score: 1, data: { title: 'Some event' } }
    ]);
    await clearTable('chronas-users');
    await seedTable('chronas-users', [{ _id: 'admin@chronas.org', email: 'admin@chronas.org', username: 'admin', privilege: 5 }]);
    await clearTable('chronas-rate-limits');
    areaCache.clear();
    clearMetadataCaches();
  });

  function send({ method = 'GET', path, headers = {}, body }) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  // Writes the request head and `body`, then waits for the answer without
  // sending the rest of the announced body.
  function sendIncomplete(head, body, { waitMs = 5000 } = {}) {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const socket = net.connect(port, '127.0.0.1', () => socket.write(`${head}\r\n\r\n${body}`));
      let raw = '';
      const timer = setTimeout(() => {
        socket.destroy();
        resolve({ raw, ms: Date.now() - startedAt, closed: false });
      }, waitMs);
      socket.on('data', (chunk) => {
        raw += chunk;
        if (raw.includes('\r\n\r\n') && /\r\ncontent-length: (\d+)/i.test(raw)) {
          const length = Number(raw.match(/\r\ncontent-length: (\d+)/i)[1]);
          if (raw.length >= raw.indexOf('\r\n\r\n') + 4 + length) {
            clearTimeout(timer);
            resolve({ raw, ms: Date.now() - startedAt, closed: false, socket });
          }
        }
      });
      socket.on('error', reject);
    });
  }

  describe('# an Origin that is not exactly one allowed origin', () => {
    for (const url of PUBLIC_READS) {
      it(`GET ${url} with two Origin lines: no CORS headers, no-store`, async () => {
        const res = await send({ path: url, headers: { Origin: ['https://chronas.org', 'https://evil.example'] } });
        expect(res.status).to.equal(200);
        expect(res.headers).to.not.have.property('access-control-allow-origin');
        expect(res.headers).to.not.have.property('access-control-allow-credentials');
        expect(res.headers['cache-control']).to.equal('no-store');
      });
    }

    it('a disallowed origin, "null" and another case: no CORS headers, no-store', async () => {
      for (const origin of ['https://evil.example', 'null', 'https://CHRONAS.org']) {
        const res = await send({ path: '/v1/areas/1000', headers: { Origin: origin } });
        expect(res.headers, origin).to.not.have.property('access-control-allow-origin');
        expect(res.headers['cache-control'], origin).to.equal('no-store');
      }
    });

    it('no Origin and one allowed Origin keep the public response and its CORS headers', async () => {
      for (const url of PUBLIC_READS) {
        const withOrigin = await send({ path: url, headers: { Origin: 'https://chronas.org' } });
        expect(withOrigin.headers['access-control-allow-origin'], url).to.equal('https://chronas.org');
        expect(withOrigin.headers['access-control-allow-credentials'], url).to.equal('true');
        expect(withOrigin.headers['cache-control'], url).to.match(/^public, max-age=\d+, s-maxage=\d+$/);

        const without = await send({ path: url });
        expect(without.headers, url).to.not.have.property('access-control-allow-origin');
        expect(without.headers['cache-control'], url).to.equal(withOrigin.headers['cache-control']);
        expect(JSON.parse(without.text), url).to.deep.equal(JSON.parse(withOrigin.text));
      }
    });

    it('errors stay no-store and without CORS headers', async () => {
      const res = await send({ path: '/v1/does-not-exist', headers: { Origin: ['https://chronas.org', 'https://evil.example'] } });
      expect(res.status).to.equal(404);
      expect(res.headers['cache-control']).to.equal('no-store');
      expect(res.headers).to.not.have.property('access-control-allow-origin');
    });
  });

  describe('# errors answered by the body parsers', () => {
    const expectHardened = (res) => {
      expect(res.headers).to.not.have.property('x-powered-by');
      expect(res.headers['x-content-type-options']).to.equal('nosniff');
      expect(res.headers['strict-transport-security']).to.include('max-age=');
      expect(res.headers['content-security-policy']).to.be.a('string');
      expect(res.headers['access-control-allow-origin']).to.equal('https://chronas.org');
      expect(res.headers['access-control-allow-credentials']).to.equal('true');
      expect(res.headers['cache-control']).to.equal('no-store');
    };

    it('malformed JSON: 400 with the security and CORS headers, no X-Powered-By', async () => {
      const res = await send({
        method: 'POST',
        path: '/v1/auth/login',
        headers: { 'Content-Type': 'application/json', Origin: 'https://chronas.org' },
        body: '{"email": "postman@aui.de", "password":'
      });
      expect(res.status).to.equal(400);
      expect(JSON.parse(res.text).message).to.equal('Bad Request');
      expectHardened(res);
    });

    it('an anonymous body over 16 KB: 413 with the same headers', async () => {
      const res = await send({
        method: 'POST',
        path: '/v1/auth/login',
        headers: { 'Content-Type': 'application/json', Origin: 'https://chronas.org' },
        body: JSON.stringify({ email: 'nobody@example.org', password: 'x', padding: 'x'.repeat(17 * KB) })
      });
      expect(res.status).to.equal(413);
      expect(JSON.parse(res.text).message).to.equal('Request Entity Too Large');
      expectHardened(res);
    });

    it('every response carries no X-Powered-By', async () => {
      for (const path of ['/v1/health', '/v1/areas/1000', '/v1/does-not-exist']) {
        expect((await send({ path })).headers, path).to.not.have.property('x-powered-by');
      }
    });
  });

  describe('# body limits', () => {
    it('an anonymous body announced as 4 MB is refused at once, before it is read, and the connection closes', async () => {
      const res = await sendIncomplete([
        'POST /v1/auth/login HTTP/1.1',
        'Host: localhost',
        'Content-Type: application/json',
        'Origin: https://chronas.org',
        'Content-Length: 4000000'
      ].join('\r\n'), '{"email":"a"}');
      expect(res.raw).to.match(/^HTTP\/1\.1 413 /);
      expect(res.ms).to.be.below(2000);
      expect(res.raw).to.match(/\r\nconnection: close\r\n/i);
      expect(res.raw).to.match(/\r\naccess-control-allow-origin: https:\/\/chronas\.org\r\n/i);
      expect(res.raw).to.match(/\r\ncache-control: no-store\r\n/i);
      res.socket.destroy();
    });

    it('an anonymous body of up to 16 KB is parsed (login answers 401, not 413)', async () => {
      const body = JSON.stringify({ email: 'nobody@example.org', password: 'x'.repeat((16 * KB) - 60) });
      expect(Buffer.byteLength(body)).to.be.within((16 * KB) - 100, 16 * KB);
      const res = await send({ method: 'POST', path: '/v1/auth/login', headers: { 'Content-Type': 'application/json' }, body });
      expect(res.status).to.equal(401);
    });

    it('an empty Authorization header counts as none', async () => {
      const res = await send({
        method: 'PUT',
        path: '/v1/areas',
        headers: { 'Content-Type': 'application/json', Authorization: '' },
        body: JSON.stringify({ padding: 'x'.repeat(17 * KB) })
      });
      expect(res.status).to.equal(413);
    });

    it('a 4 MB body with an admin token is parsed and checked (PUT /v1/areas answers 400, not 413)', async function () {
      this.timeout(10000);
      const res = await send({
        method: 'PUT',
        path: '/v1/areas',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN}` },
        body: JSON.stringify({ start: 9999, end: 9999, padding: 'x'.repeat(4 * KB * KB) })
      });
      expect(res.status).to.equal(400);
      expect(JSON.parse(res.text).message).to.equal('provinces must be an array of province names');
    });

    it('a body announced over 5 MB is refused even with a token', async () => {
      const res = await sendIncomplete([
        'PUT /v1/areas HTTP/1.1',
        'Host: localhost',
        'Content-Type: application/json',
        `Authorization: Bearer ${ADMIN}`,
        `Content-Length: ${(5 * KB * KB) + 1}`
      ].join('\r\n'), '{"start":');
      expect(res.raw).to.match(/^HTTP\/1\.1 413 /);
      expect(res.ms).to.be.below(2000);
      res.socket.destroy();
    });
  });
});

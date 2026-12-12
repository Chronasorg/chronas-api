import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import http from 'http';
import net from 'net';

import { corsForRequest, refuseCachingUnlessOriginAllowed, originStatus, isAllowedOrigin } from '../../../config/cors.js';

/**
 * Minimal Express app with the production CORS middleware from
 * config/cors.js, so the origin rules are tested without loading the full
 * app. /test is public like the map-data reads: it sets a public
 * Cache-Control, which a refused Origin must turn into no-store.
 */
function createCorsTestApp() {
  const app = express();
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(refuseCachingUnlessOriginAllowed);
  app.use(corsForRequest());
  app.get('/test', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300, s-maxage=3600');
    res.json({ ok: true });
  });
  app.get('/written', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' });
    res.end('{}');
  });
  app.get('/appended', (req, res) => {
    res.removeHeader('Cache-Control');
    res.appendHeader('Cache-Control', 'public, max-age=60');
    res.writeHead(200, ['Content-Type', 'application/json', 'Cache-Control', 'public, s-maxage=60']);
    res.end('{}');
  });
  app.get('/removed', (req, res) => {
    res.removeHeader('Cache-Control');
    res.json({});
  });
  app.get('/fails', (req, res, next) => next(new Error('boom')));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.status(500).json({ message: 'Internal Server Error' });
  });
  return app;
}

// A real request, so repeated Origin lines arrive as separate header lines.
function rawGet(server, path, headerLines) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(server.address().port, '127.0.0.1', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n${headerLines.map(line => `${line}\r\n`).join('')}Connection: close\r\n\r\n`);
    });
    let raw = '';
    socket.on('data', (chunk) => { raw += chunk; });
    socket.on('error', reject);
    socket.on('end', () => {
      const [head] = raw.split('\r\n\r\n');
      const [statusLine, ...lines] = head.split('\r\n');
      const headers = {};
      for (const line of lines) {
        const at = line.indexOf(':');
        const name = line.slice(0, at).toLowerCase();
        headers[name] = headers[name] === undefined ? line.slice(at + 1).trim() : [].concat(headers[name], line.slice(at + 1).trim());
      }
      resolve({ status: Number(statusLine.split(' ')[1]), headers });
    });
  });
}

describe('## CORS Configuration', () => {
  let app;

  before(() => {
    app = createCorsTestApp();
  });

  describe('# Allowed *.chronas.org origins', () => {
    const allowedOrigins = [
      'https://chronas.org',
      'https://new.chronas.org',
      'https://de.chronas.org',
      'https://fr.chronas.org',
      'https://api.chronas.org',
      'https://my-test.chronas.org'
    ];

    allowedOrigins.forEach((origin) => {
      it(`should allow ${origin}`, async () => {
        const res = await request(app)
          .get('/test')
          .set('Origin', origin)
          .expect(200);

        expect(res.headers['access-control-allow-origin']).to.equal(origin);
        expect(res.headers['access-control-allow-credentials']).to.equal('true');
      });
    });
  });

  describe('# Allowed localhost origins', () => {
    const localhostOrigins = [
      'http://localhost:3000',
      'http://localhost:5173'
    ];

    localhostOrigins.forEach((origin) => {
      it(`should allow ${origin}`, async () => {
        const res = await request(app)
          .get('/test')
          .set('Origin', origin)
          .expect(200);

        expect(res.headers['access-control-allow-origin']).to.equal(origin);
      });
    });
  });

  describe('# No origin header (server-to-server / curl)', () => {
    it('should allow requests with no Origin header', async () => {
      const res = await request(app)
        .get('/test')
        .expect(200);

      expect(res.body.ok).to.equal(true);
    });
  });

  describe('# Blocked origins', () => {
    const blockedOrigins = [
      'https://evil.com',
      'https://notchronas.org',
      'https://chronas.org.evil.com',
      'https://fakechronas.org',
      'http://chronas.org',       // http not https
      'https://sub.sub.chronas.org' // nested subdomain
    ];

    blockedOrigins.forEach((origin) => {
      it(`should block ${origin}`, async () => {
        // Answered normally but without CORS headers, so the browser blocks it.
        // Not a 500: CloudFront caches 5xx for the error-caching TTL.
        const res = await request(app)
          .get('/test')
          .set('Origin', origin)
          .expect(200);

        expect(res.headers).to.not.have.property('access-control-allow-origin');
        expect(res.headers).to.not.have.property('access-control-allow-credentials');
        // Never stored at the edge, where the public cache policy keys on Origin.
        expect(res.headers['cache-control']).to.equal('no-store');
      });
    });
  });

  describe('# An Origin that is not exactly one allowed origin is never cacheable', () => {
    let server;

    before(async () => {
      server = http.createServer(createCorsTestApp());
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    });

    after(() => new Promise(resolve => server.close(resolve)));

    const refused = {
      'an allowed and a disallowed origin': ['Origin: https://chronas.org', 'Origin: https://evil.example'],
      'a disallowed and an allowed origin': ['Origin: https://evil.example', 'Origin: https://chronas.org'],
      'the same allowed origin twice': ['Origin: https://chronas.org', 'origin: https://chronas.org'],
      'an empty and an allowed origin': ['Origin: ', 'Origin: https://chronas.org'],
      'a joined value in one line': ['Origin: https://chronas.org, https://evil.example'],
      'another case': ['Origin: https://Chronas.org'],
      'a trailing slash': ['Origin: https://chronas.org/'],
      'http instead of https': ['Origin: http://chronas.org'],
      'null': ['Origin: null'],
      'an empty origin': ['Origin: '],
      'a disallowed host': ['Origin: https://evil.example']
    };

    for (const [name, lines] of Object.entries(refused)) {
      it(`${name}: no CORS headers and no-store, also over a public Cache-Control`, async () => {
        const res = await rawGet(server, '/test', lines);
        expect(res.status).to.equal(200);
        expect(res.headers).to.not.have.property('access-control-allow-origin');
        expect(res.headers).to.not.have.property('access-control-allow-credentials');
        expect(res.headers['cache-control']).to.equal('no-store');
      });
    }

    it('headers passed to writeHead, appended or removed do not undo no-store', async () => {
      for (const path of ['/written', '/appended', '/removed']) {
        const res = await rawGet(server, path, ['Origin: https://chronas.org', 'Origin: https://evil.example']);
        expect(res.headers['cache-control'], path).to.equal('no-store');
      }
    });

    it('the error handler cannot make it cacheable either', async () => {
      const res = await rawGet(server, '/fails', ['Origin: https://evil.example']);
      expect(res.status).to.equal(500);
      expect(res.headers['cache-control']).to.equal('no-store');
    });

    it('with an array header value, as http.request sends two lines', async () => {
      const res = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: server.address().port,
          path: '/test',
          headers: { Origin: ['https://chronas.org', 'https://evil.example'] }
        }, (response) => {
          response.resume();
          response.on('end', () => resolve(response));
        });
        req.on('error', reject);
        req.end();
      });
      expect(res.headers).to.not.have.property('access-control-allow-origin');
      expect(res.headers['cache-control']).to.equal('no-store');
    });

    it('one allowed origin, also with spaces around it (not part of the value), and no Origin keep the public response', async () => {
      for (const lines of [['Origin: https://chronas.org'], ['Origin:   https://de.chronas.org  ']]) {
        const res = await rawGet(server, '/test', lines);
        expect(res.headers['access-control-allow-origin']).to.equal(lines[0].slice('Origin:'.length).trim());
        expect(res.headers['access-control-allow-credentials']).to.equal('true');
        expect(res.headers.vary).to.equal('Origin');
        expect(res.headers['cache-control']).to.equal('public, max-age=300, s-maxage=3600');
      }
      const none = await rawGet(server, '/test', []);
      expect(none.headers).to.not.have.property('access-control-allow-origin');
      expect(none.headers['access-control-allow-credentials']).to.equal('true');
      expect(none.headers.vary).to.equal('Origin');
      expect(none.headers['cache-control']).to.equal('public, max-age=300, s-maxage=3600');
    });

    it('originStatus reads the header lines as received', () => {
      const req = (...rawHeaders) => {
        const headers = {};
        for (let i = 0; i < rawHeaders.length; i += 2) {
          const name = rawHeaders[i].toLowerCase();
          headers[name] = headers[name] === undefined ? rawHeaders[i + 1] : `${headers[name]}, ${rawHeaders[i + 1]}`;
        }
        return { rawHeaders, headers };
      };
      expect(originStatus(req('Host', 'x'))).to.equal('none');
      expect(originStatus(req('Origin', 'https://chronas.org'))).to.equal('allowed');
      expect(originStatus(req('ORIGIN', 'https://chronas.org'))).to.equal('allowed');
      expect(originStatus(req('Origin', 'https://chronas.org', 'Origin', 'https://chronas.org'))).to.equal('refused');
      expect(originStatus(req('Origin', ''))).to.equal('refused');
      expect(isAllowedOrigin('', 'a,,b')).to.equal(false);
    });
  });

  describe('# CORS preflight (OPTIONS)', () => {
    it('should respond to preflight from allowed origin', async () => {
      const res = await request(app)
        .options('/test')
        .set('Origin', 'https://de.chronas.org')
        .set('Access-Control-Request-Method', 'GET')
        .expect(204);

      expect(res.headers['access-control-allow-origin']).to.equal('https://de.chronas.org');
      expect(res.headers['access-control-allow-credentials']).to.equal('true');
    });

    it('should reflect the requested headers to an allowed origin', async () => {
      const res = await request(app)
        .options('/test')
        .set('Origin', 'https://chronas.org')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type,authorization')
        .expect(204);

      expect(res.headers['access-control-allow-headers']).to.equal('content-type,authorization');
    });

    it('should answer a preflight from a blocked origin without CORS headers', async () => {
      const res = await request(app)
        .options('/test')
        .set('Origin', 'https://evil.com')
        .set('Access-Control-Request-Method', 'GET')
        .set('Access-Control-Request-Headers', 'content-type,authorization');

      expect(res.status).to.be.below(500);
      expect(res.headers).to.not.have.property('access-control-allow-origin');
      expect(res.headers).to.not.have.property('access-control-allow-headers');
      expect(res.headers['cache-control']).to.equal('no-store');
    });
  });

  describe('# Custom ALLOWED_ORIGINS env override', () => {
    let customApp;
    let savedAllowedOrigins;

    before(() => {
      savedAllowedOrigins = process.env.ALLOWED_ORIGINS;
      process.env.ALLOWED_ORIGINS = 'https://custom.example.com,http://localhost:8080';
      customApp = createCorsTestApp();
    });

    after(() => {
      if (savedAllowedOrigins === undefined) delete process.env.ALLOWED_ORIGINS;
      else process.env.ALLOWED_ORIGINS = savedAllowedOrigins;
    });

    it('should allow a custom origin from env', async () => {
      const res = await request(customApp)
        .get('/test')
        .set('Origin', 'https://custom.example.com')
        .expect(200);

      expect(res.headers['access-control-allow-origin']).to.equal('https://custom.example.com');
    });

    it('should still allow *.chronas.org with custom env', async () => {
      const res = await request(customApp)
        .get('/test')
        .set('Origin', 'https://de.chronas.org')
        .expect(200);

      expect(res.headers['access-control-allow-origin']).to.equal('https://de.chronas.org');
    });

    it('should block default localhost:3000 when not in custom env', async () => {
      const res = await request(customApp)
        .get('/test')
        .set('Origin', 'http://localhost:3000')
        .expect(200);

      expect(res.headers).to.not.have.property('access-control-allow-origin');
    });
  });
});

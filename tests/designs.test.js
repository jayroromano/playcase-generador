'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const handler = require('../api/designs');

const ORIGINAL_ENV = { ...process.env };
const originalFetch = global.fetch;
const validFolderId = 'folder_identifier_123456789';

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
  global.fetch = originalFetch;
  handler._test.resetTokenCache();
});

function resetEnv() {
  delete process.env.VERCEL;
  process.env.NODE_ENV = 'test';
  process.env.PLAYCASE_DRIVE_CLIENT_ID = 'client-id';
  process.env.PLAYCASE_DRIVE_CLIENT_SECRET = 'client-secret';
  process.env.PLAYCASE_DRIVE_REFRESH_TOKEN = 'refresh-token';
  process.env.PLAYCASE_DRIVE_DESIGNS_FOLDER_ID = validFolderId;
}

function pngBuffer(width = 920, height = 1134) {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

function request(png = pngBuffer(), overrides = {}) {
  const req = Readable.from([png]);
  req.method = overrides.method || 'POST';
  req.url = '/api/designs';
  req.headers = {
    host: 'generator.example',
    origin: 'https://generator.example',
    'x-forwarded-host': 'generator.example',
    'x-forwarded-proto': 'https',
    'content-type': 'image/png',
    'content-length': String(png.length),
    'x-playcase-request-id': 'pc_12345678-1234-1234-1234-123456789abc',
    'x-playcase-song': encodeURIComponent('La Graciosa'),
    'x-playcase-artist': encodeURIComponent('Quevedo'),
    'x-playcase-minute': encodeURIComponent('0:42'),
    ...overrides.headers,
  };
  return req;
}

function response() {
  return {
    headersSent: false,
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = String(value); },
    end(chunk) { this.body = chunk == null ? '' : String(chunk); this.headersSent = true; },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('rejects requests from a different origin', async () => {
  resetEnv();
  const res = response();
  await handler(request(pngBuffer(), {
    headers: { origin: 'https://evil.example' },
  }), res);
  assert.equal(res.statusCode, 403);
  assert.match(JSON.parse(res.body).error, /Origen/);
});

test('requires a PNG and rejects invalid request metadata before Drive calls', async () => {
  resetEnv();
  const res = response();
  await handler(request(Buffer.from('not a png')), res);
  assert.equal(res.statusCode, 415);
  assert.match(JSON.parse(res.body).error, /PNG/);
});

test('rejects request bodies larger than the server limit', async () => {
  resetEnv();
  const req = request(Buffer.alloc(0), {
    headers: { 'content-length': String(4 * 1024 * 1024 + 1) },
  });
  const res = response();
  await handler(req, res);
  assert.equal(res.statusCode, 413);
});

test('returns a clear setup error when Drive credentials are missing', async () => {
  resetEnv();
  delete process.env.PLAYCASE_DRIVE_REFRESH_TOKEN;
  const res = response();
  const originalConsoleError = console.error;
  console.error = () => {};
  try { await handler(request(), res); } finally { console.error = originalConsoleError; }
  assert.equal(res.statusCode, 503);
  assert.match(JSON.parse(res.body).error, /configurado/);
});

test('saves a PNG through Drive and returns a persistent design ID', async () => {
  resetEnv();
  const calls = [];
  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('oauth2.googleapis.com/token')) {
      return jsonResponse({ access_token: 'access-token', expires_in: 3600 });
    }
    if (String(url).includes('/upload/drive/v3/files')) {
      return jsonResponse({
        id: 'drive_file_id_123456789',
        name: 'playcase-pc_12345678-1234-1234-1234-123456789abc.png',
        mimeType: 'image/png',
        size: '24',
      });
    }
    if (String(url).includes('/drive/v3/files?')) return jsonResponse({ files: [] });
    throw new Error('Unexpected URL: ' + String(url));
  };

  const res = response();
  await handler(request(), res);
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body);
  assert.equal(data.saved, true);
  assert.equal(data.requestId, 'pc_12345678-1234-1234-1234-123456789abc');
  assert.equal(data.designId, 'drive_file_id_123456789');
  assert.equal(data.image.mimeType, 'image/png');
  assert.equal(data.image.width, 920);
  assert.equal(data.image.height, 1134);
  assert.equal(calls.length, 3);
  assert.match(calls[2].options.headers.Authorization, /^Bearer access-token$/);
  assert.match(calls[2].options.headers['Content-Type'], /multipart\/related/);
  assert.ok(calls[2].options.body.includes(Buffer.from('IHDR')));
  assert.ok(calls[2].options.body.toString('utf8').includes('playcaseRequestId'));
});

test('retries with the same request ID reuse the existing Drive file', async () => {
  resetEnv();
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('oauth2.googleapis.com/token')) {
      return jsonResponse({ access_token: 'access-token', expires_in: 3600 });
    }
    if (String(url).includes('/drive/v3/files?')) {
      return jsonResponse({ files: [{ id: 'drive_file_id_123456789', mimeType: 'image/png' }] });
    }
    throw new Error('The upload should not be repeated.');
  };

  const res = response();
  await handler(request(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).designId, 'drive_file_id_123456789');
  assert.equal(calls.length, 2);
});

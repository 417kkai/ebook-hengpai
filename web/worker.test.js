import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './worker.js';

const endpoint = 'https://ebook.niannu.icu/api/format-convert';
const service = {
  CONVERTER_ORIGIN: 'https://paper-converter.onrender.com',
  CONVERTER_TOKEN: 'test-token',
  FORMAT_LIMIT: { limit: async () => ({ success: true }) },
};

test('serves the converter health through the configured service', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://paper-converter.onrender.com/api/format-convert');
    assert.equal(init.headers.get('X-Converter-Token'), 'test-token');
    return Response.json({ available: true });
  });
  const response = await worker.fetch(new Request(endpoint), service);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { available: true });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('forwards only conversion data and streams the downloaded format', async (t) => {
  const data = Uint8Array.of(65, 66, 67);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://paper-converter.onrender.com/api/format-convert?from=txt&to=epub');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.get('X-Converter-Token'), 'test-token');
    assert.equal(init.headers.get('Cookie'), null);
    assert.deepEqual(new Uint8Array(await new Response(init.body).arrayBuffer()), data);
    return new Response('converted', { headers: { 'Content-Type': 'application/epub+zip' } });
  });
  const response = await worker.fetch(new Request(`${endpoint}?from=txt&to=epub&extra=value`, {
    method: 'POST', body: data,
    headers: { 'Content-Length': '3', Cookie: 'not-forwarded' },
  }), service);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Disposition'), 'attachment');
  assert.equal(await response.text(), 'converted');
});

test('handles a sleeping service without treating its HTML as a converted book', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>Starting</html>', {
    headers: { 'Content-Type': 'text/html' },
  }));
  const response = await worker.fetch(new Request(endpoint), service);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).retryable, true);
});

test('rejects invalid, cross-origin, oversized, and rate-limited submissions', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const post = (query, headers) => new Request(`${endpoint}?${query}`, { method: 'POST', body: 'a', headers });
  assert.equal((await worker.fetch(post('from=exe&to=epub'), service)).status, 400);
  assert.equal((await worker.fetch(post('from=txt&to=epub', { Origin: 'https://example.net' }), service)).status, 403);
  assert.equal((await worker.fetch(post('from=txt&to=epub', { 'Content-Length': '20971521' }), service)).status, 413);
  const limited = { ...service, FORMAT_LIMIT: { limit: async () => ({ success: false }) } };
  assert.equal((await worker.fetch(post('from=txt&to=epub', { 'CF-Connecting-IP': '192.0.2.1' }), limited)).status, 429);
  assert.equal(upstream.mock.callCount(), 0);
});

test('passes unrelated requests to static assets when the format backend is disabled', async () => {
  const request = new Request('https://ebook.niannu.icu/');
  const response = await worker.fetch(request, { ASSETS: { fetch: () => new Response('website') } });
  assert.equal(await response.text(), 'website');
  const health = await worker.fetch(new Request(endpoint), {});
  assert.equal(health.status, 503);
  assert.equal((await health.json()).retryable, false);
});

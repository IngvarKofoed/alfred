import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { __testing, fetchPage, isPublicAddress } from './fetchPage.js';

const { fetchPageWith, checkHop, MAX_CHARS } = __testing;

describe('isPublicAddress', () => {
  test('allows public addresses', () => {
    for (const ip of [
      '8.8.8.8',
      '1.1.1.1',
      '93.184.216.34',
      '100.63.255.255',
      '100.128.0.0',
      '172.15.255.255',
      '172.32.0.0',
      '192.167.1.1',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '2a00:1450:4001:80b::200e',
      '::ffff:8.8.8.8',
      '64:ff9b::808:808',
      '2002:0808:0808::1',
    ]) {
      assert.equal(isPublicAddress(ip), true, ip);
    }
  });

  test('refuses blocked IPv4 ranges', () => {
    for (const ip of [
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.255',
      '100.64.0.1',
      '100.100.100.100',
      '100.127.255.255',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.7',
      '203.0.113.9',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
    ]) {
      assert.equal(isPublicAddress(ip), false, ip);
    }
  });

  test('refuses blocked IPv6 ranges', () => {
    for (const ip of [
      '::',
      '::1',
      '[::1]',
      '::127.0.0.1',
      'fe80::1',
      'fe80::1%eth0',
      'febf::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'ff02::1',
      'ff05::2',
      '100::1',
      '2001:db8::1',
      '2001::1', // Teredo
      '2001:2::1', // benchmarking
      '3fff::1',
      '64:ff9b:1::1',
      '4000::1',
    ]) {
      assert.equal(isPublicAddress(ip), false, ip);
    }
  });

  test('unwraps IPv4 embedded in IPv6', () => {
    for (const ip of [
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '::ffff:192.168.1.1',
      '::ffff:100.100.100.100',
      '::ffff:0.0.0.0',
      '64:ff9b::a9fe:a9fe',
      '64:ff9b::127.0.0.1',
      '64:ff9b::c0a8:101',
      '2002:c0a8:0101::',
      '2002:7f00:1::1',
      '2002:0a00:0001::',
    ]) {
      assert.equal(isPublicAddress(ip), false, ip);
    }
  });

  test('rejects non-addresses', () => {
    for (const ip of ['', 'localhost', 'example.com', '1.2.3', '256.1.1.1', '::g', '1::2::3']) {
      assert.equal(isPublicAddress(ip), false, ip);
    }
  });
});

describe('checkHop', () => {
  test('allows public http(s) hosts', () => {
    assert.equal(checkHop(new URL('https://example.com/a')), null);
    assert.equal(checkHop(new URL('http://8.8.8.8/')), null);
    assert.equal(checkHop(new URL('http://[2606:4700:4700::1111]/')), null);
  });

  test('refuses other schemes', () => {
    for (const u of ['file:///etc/passwd', 'ftp://example.com/', 'data:text/plain,hi', 'javascript:alert(1)']) {
      assert.match(checkHop(new URL(u)) ?? '', /unsupported URL scheme/, u);
    }
  });

  test('refuses private IP literals, including obfuscated forms', () => {
    for (const u of [
      'http://127.0.0.1:3000/api/agents',
      'http://192.168.1.1/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[64:ff9b::a9fe:a9fe]/',
      'http://0x7f.1/', // WHATWG URL normalizes to 127.0.0.1
      'http://2130706433/', // 127.0.0.1 as an integer
      'http://0/',
      'http://100.100.100.100/',
    ]) {
      assert.match(checkHop(new URL(u)) ?? '', /^blocked: /, u);
    }
  });

  test('a redirect target to a private address is refused', () => {
    // fetchPageWith calls checkHop on every hop, including Location targets.
    const next = new URL('http://169.254.169.254/latest/meta-data', 'https://public.example/page');
    assert.match(checkHop(next) ?? '', /blocked: 169\.254\.169\.254/);
  });
});

describe('fetchPage', () => {
  let server: http.Server;
  let base: string;
  const allowLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

  before(async () => {
    server = http.createServer((req, res) => {
      const path = req.url ?? '/';
      if (path === '/article') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Test Page</title></head><body>
          <nav>menu menu menu</nav>
          <article><h1>Hello heading</h1>
          <p>This is the first paragraph of a reasonably long article, with a <a href="https://example.com/x">link</a> in it. ${'Lorem ipsum dolor sit amet. '.repeat(20)}</p>
          <p>Second paragraph. ${'More text here for readability. '.repeat(20)}</p>
          <h2>Sub heading</h2><p>${'Third paragraph text. '.repeat(20)}</p></article>
          <script>alert('x')</script></body></html>`);
      } else if (path === '/tiny') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body><p>Just a line.</p></body></html>');
      } else if (path === '/text') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('plain text body');
      } else if (path === '/json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"a":1}');
      } else if (path === '/latin1') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=iso-8859-1' });
        res.end(Buffer.from([0x62, 0xe6, 0x72])); // "bær"
      } else if (path === '/pdf') {
        res.writeHead(200, { 'content-type': 'application/pdf' });
        res.end('%PDF-1.4');
      } else if (path === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' }); // no content-length: chunked
        const chunk = 'x'.repeat(64 * 1024);
        let sent = 0;
        const write = () => {
          while (sent < 6 * 1024 * 1024) {
            sent += chunk.length;
            if (!res.write(chunk)) return res.once('drain', write);
          }
          res.end();
        };
        write();
      } else if (path === '/long') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('y'.repeat(MAX_CHARS + 500));
      } else if (path === '/redirect') {
        res.writeHead(302, { location: '/text' });
        res.end();
      } else if (path === '/redirect-private') {
        res.writeHead(302, { location: 'http://192.168.1.1/admin' });
        res.end();
      } else if (path === '/loop') {
        res.writeHead(302, { location: '/loop' });
        res.end();
      } else if (path === '/missing') {
        res.writeHead(404);
        res.end();
      } else if (path === '/slow') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('late');
        }, 2000);
      } else {
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const get = (path: string, signal?: AbortSignal) => fetchPageWith(base + path, signal, { isAllowed: allowLoopback });

  test('refuses loopback with the real address check', async () => {
    const r = await fetchPage(`${base}/text`);
    assert.ok('error' in r);
    assert.match(r.error, /^blocked: 127\.0\.0\.1/);
  });

  test('refuses localhost by name (checked at connect time)', async () => {
    const port = (server.address() as AddressInfo).port;
    const r = await fetchPage(`http://localhost:${port}/text`);
    assert.ok('error' in r);
    assert.match(r.error, /^blocked: localhost resolves to /);
  });

  test('refuses non-http schemes and bad URLs', async () => {
    const r1 = await fetchPage('file:///etc/passwd');
    assert.ok('error' in r1 && /unsupported URL scheme file/.test(r1.error));
    const r2 = await fetchPage('not a url');
    assert.ok('error' in r2 && r2.error === 'invalid URL');
  });

  test('converts HTML to Markdown', async () => {
    const r = await get('/article');
    assert.ok(!('error' in r), JSON.stringify(r));
    assert.equal(r.title, 'Test Page');
    assert.equal(r.finalUrl, `${base}/article`);
    assert.equal(r.truncated, false);
    assert.match(r.content, /\[link\]\(https:\/\/example\.com\/x\)/);
    assert.match(r.content, /## Sub heading/);
    assert.doesNotMatch(r.content, /alert/);
  });

  test('falls back to body text for tiny HTML; title falls back to URL', async () => {
    const r = await get('/tiny');
    assert.ok(!('error' in r), JSON.stringify(r));
    assert.match(r.content, /Just a line\./);
    assert.ok(r.title.length > 0);
  });

  test('passes text types through', async () => {
    const t = await get('/text');
    assert.ok(!('error' in t) && t.content === 'plain text body' && t.title === `${base}/text`);
    const j = await get('/json');
    assert.ok(!('error' in j) && j.content === '{"a":1}');
    const l = await get('/latin1');
    assert.ok(!('error' in l) && l.content === 'bær', JSON.stringify(l));
  });

  test('refuses unsupported content types', async () => {
    const r = await get('/pdf');
    assert.deepEqual(r, { url: `${base}/pdf`, error: 'unsupported content type application/pdf' });
  });

  test('enforces the 5 MB cap while streaming', async () => {
    const r = await get('/big');
    assert.ok('error' in r);
    assert.match(r.error, /5 MB/);
  });

  test('truncates long content with a note', async () => {
    const r = await get('/long');
    assert.ok(!('error' in r));
    assert.equal(r.truncated, true);
    assert.ok(r.content.startsWith('y'.repeat(MAX_CHARS)));
    assert.match(r.content, /Content cut at 40000 characters/);
  });

  test('follows redirects and reports the final URL', async () => {
    const r = await get('/redirect');
    assert.ok(!('error' in r));
    assert.equal(r.finalUrl, `${base}/text`);
    assert.equal(r.url, `${base}/redirect`);
  });

  test('re-checks every redirect hop', async () => {
    const r = await get('/redirect-private');
    assert.ok('error' in r);
    assert.match(r.error, /redirect to http:\/\/192\.168\.1\.1\/admin refused: blocked: 192\.168\.1\.1/);
  });

  test('stops after 5 redirects', async () => {
    const r = await get('/loop');
    assert.ok('error' in r);
    assert.match(r.error, /too many redirects/);
  });

  test('reports HTTP errors', async () => {
    const r = await get('/missing');
    assert.ok('error' in r);
    assert.match(r.error, /^HTTP 404/);
  });

  test('caller abort gives "stopped"', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const r = await get('/slow', ac.signal);
    assert.deepEqual(r, { url: `${base}/slow`, error: 'stopped' });
  });
});

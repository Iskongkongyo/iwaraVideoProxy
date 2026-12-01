'use strict';
// 单元测试：node test.js
const assert = require('assert');
const http = require('http');
const https = require('https');
const { PassThrough } = require('stream');
process.env.TRANSPORT = 'node';
process.env.EXTRA_HOSTS = 'assets.example.com';
const { rewriteText, parseTargetPath, isAllowedHost, isBlockedHost, PATCH_JS, server } = require('./proxy');

let failed = 0;

const cases = [
  // [输入, 期望输出]
  ['https://api.iwara.tv/videos?limit=2', '/p/api.iwara.tv/videos?limit=2'],
  ['https://www.iwara.tv/video/abc123', '/video/abc123'],
  ['https://iwara.tv/forum', '/forum'],
  ['https://i.iwara.tv/image/original/x.jpg?w=800', '/p/i.iwara.tv/image/original/x.jpg?w=800'],
  ['https://xxx.iwara.tv/video?expires=1700000000&hash=abcdef', '/p/xxx.iwara.tv/video?expires=1700000000&hash=abcdef'],
  // JSON 转义形式
  ['"https:\\/\\/i.iwara.tv\\/image\\/x.jpg"', '"/p/i.iwara.tv\\/image\\/x.jpg"'],
  // unicode 转义形式（Next.js flight payload）
  ['https\\u003A\\u002F\\u002Fapi.iwara.tv\\u002Fuser', '/p/api.iwara.tv\\u002Fuser'],
  // 百分号编码形式
  ['redirect=https%3A%2F%2Fapi.iwara.tv%2Fvideos', 'redirect=%2Fp%2Fapi.iwara.tv%2Fvideos'],
  // 协议相对
  ['<img src="//i.iwara.tv/image/a.png">', '<img src="/p/i.iwara.tv/image/a.png">'],
  // 无关 URL 不受影响
  ['https://example.com/path', 'https://example.com/path'],
  ['https://api.iwara.tvX/x', 'https://api.iwara.tvX/x'],
  ['https://api.iwara.tv.example/x', 'https://api.iwara.tv.example/x'],
  ['//api.iwara.tv:8443/x', '//api.iwara.tv:8443/x'],
  ['https%3A%2F%2Fapi.iwara.tv%2Eexample%2Fx', 'https%3A%2F%2Fapi.iwara.tv%2Eexample%2Fx'],
  ['https://not-iwara-tv.example.com/', 'https://not-iwara-tv.example.com/'],
];

// 绝对模式（JSON/API 响应用）：重写为本站绝对 URL，new URL() 可解析
const absCases = [
  ['"fileUrl":"https://filesq.iwara.tv/file/abc?expires=1&hash=2"',
   '"fileUrl":"http://127.0.0.1:8888/p/filesq.iwara.tv/file/abc?expires=1&hash=2"'],
  ['"view":"https://acheron.iwara.tv/view?hash=x"',
   '"view":"http://127.0.0.1:8888/p/acheron.iwara.tv/view?hash=x"'],
  ['"link":"https://www.iwara.tv/video/x"', '"link":"http://127.0.0.1:8888/video/x"'],
];
for (const [input, expect] of absCases) {
  const got = rewriteText(input, 'http://127.0.0.1:8888');
  try { assert.strictEqual(got, expect); console.log('PASS  abs ' + input.slice(0, 50)); }
  catch { failed++; console.error('FAIL  abs ' + input + '\n  expect: ' + expect + '\n  got   : ' + got); }
}
// 绝对模式下 new URL() 必须能解析且 pathname/search 正确
{
  const out = rewriteText('https://filesq.iwara.tv/file/abc?expires=1&hash=2', 'http://127.0.0.1:8888');
  const u = new URL(out);
  assert.strictEqual(u.pathname, '/p/filesq.iwara.tv/file/abc');
  assert.strictEqual(u.searchParams.get('expires'), '1');
  console.log('PASS  abs URL parseable');
}
for (const [input, expect] of cases) {
  const got = rewriteText(input);
  try { assert.strictEqual(got, expect); console.log('PASS  ' + input.slice(0, 60)); }
  catch { failed++; console.error('FAIL  ' + input + '\n  expect: ' + expect + '\n  got   : ' + got); }
}

// 路由解析
const routes = [
  ['/', { host: 'www.iwara.tv', path: '/' }],
  ['/video/abc?x=1', { host: 'www.iwara.tv', path: '/video/abc?x=1' }],
  ['/p/api.iwara.tv/user/login', { host: 'api.iwara.tv', path: '/user/login' }],
  ['/p/xxx.iwara.tv/video?expires=1&hash=2', { host: 'xxx.iwara.tv', path: '/video?expires=1&hash=2' }],
  ['/p/i.iwara.tv/image/a.jpg', { host: 'i.iwara.tv', path: '/image/a.jpg' }],
];
for (const [input, expect] of routes) {
  const got = parseTargetPath(input);
  try { assert.deepStrictEqual(got, expect); console.log('PASS  route ' + input); }
  catch { failed++; console.error('FAIL  route ' + input + '\n  expect: ' + JSON.stringify(expect) + '\n  got   : ' + JSON.stringify(got)); }
}

// host 白名单
assert.strictEqual(isAllowedHost('api.iwara.tv'), true);
assert.strictEqual(isAllowedHost('xxx.iwara.tv'), true);
assert.strictEqual(isAllowedHost('evil.com'), false);
assert.strictEqual(isAllowedHost('xx.iwara.tv.evil.com'), false);
console.log('PASS  host allowlist');

// 广告域名：允许进入代理（以便拦截），且命中黑名单
assert.strictEqual(isAllowedHost('service.iwara.tv'), true);
assert.strictEqual(isAllowedHost('service.iwara.shop'), true);
assert.strictEqual(isBlockedHost('service.iwara.tv'), true);
assert.strictEqual(isBlockedHost('for-iwara-tools.tyamahori.com'), true);
assert.strictEqual(isBlockedHost('www.googletagmanager.com'), true);
assert.strictEqual(isBlockedHost('api.iwara.tv'), false);
assert.strictEqual(isBlockedHost('www.iwara.tv'), false);
// 广告域名 URL 会被静态重写进代理（以便拦截）
assert.strictEqual(
  rewriteText('<script src="https://www.googletagmanager.com/gtag/js"></script>'),
  '<script src="/p/www.googletagmanager.com/gtag/js"></script>'
);
assert.ok(PATCH_JS.includes('googletagmanager'), '运行时补丁需包含广告域');
console.log('PASS  ad blocklist');

// 注入的浏览器补丁脚本必须是合法 JS（不执行）
new Function(PATCH_JS);
console.log('PASS  patch script syntax');

// AI 站实例模式：SITE_DOMAIN=iwara.ai 时需同时覆盖 .ai 与 .tv 两个域名家族
const { execFileSync } = require('child_process');
const aiScript = `
process.env.SITE_DOMAIN = 'iwara.ai';
const p = require('./proxy');
const assert = require('assert');
assert.strictEqual(p.isAllowedHost('www.iwara.ai'), true);
assert.strictEqual(p.isAllowedHost('api.iwara.tv'), true);
assert.strictEqual(p.isAllowedHost('i.iwara.tv'), true);
assert.strictEqual(p.isBlockedHost('service.iwara.tv'), true);
assert.strictEqual(p.rewriteText('https://www.iwara.ai/video/x'), '/video/x');
assert.strictEqual(p.rewriteText('https://api.iwara.tv/videos'), '/p/api.iwara.tv/videos');
assert.strictEqual(p.rewriteText('"//files.iwara.tv/x"'), '"/p/files.iwara.tv/x"');
new Function(p.PATCH_JS);
console.log('AI-MODE-OK');
`;
try {
  const out = execFileSync(process.execPath, ['-e', aiScript], { cwd: __dirname, encoding: 'utf8' });
  if (!out.includes('AI-MODE-OK')) throw new Error(out);
  console.log('PASS  AI 站实例模式 (SITE_DOMAIN=iwara.ai)');
} catch (e) { failed++; console.error('FAIL  AI mode: ' + String(e.message).slice(0, 300)); }

async function testResponses() {
  const seen = [];
  const source = 'const image = "https://i.iwara.tv/example.png";';
  const bytes = Buffer.from([0, 1, 128, 255]);
  const upstreamRequest = https.request;
  https.request = (options, reply) => {
    const { path, headers } = options;
    seen.push({ ...options, headers: { ...headers } });
    const outgoing = new PassThrough();
    outgoing.setTimeout = () => outgoing;
    outgoing.resume();
    const upstream = new PassThrough();
    upstream.statusCode = 200;
    upstream.headers = {};
    let body = '';
    switch (path) {
      case '/v1/videos':
        upstream.statusCode = 307;
        upstream.headers.location = '/v2/videos?q=1#top';
        break;
      case '/main.js':
        if (headers.range) {
          upstream.statusCode = 206;
          upstream.headers = { 'content-type': 'application/javascript', 'content-range': 'bytes 0-9/' + source.length };
          body = source.slice(0, 10);
        } else if (headers['if-none-match']) {
          upstream.statusCode = 304;
          upstream.headers.etag = '"old"';
        } else {
          upstream.headers = {
            'content-type': 'application/javascript', etag: '"original"', 'accept-ranges': 'bytes',
            'cache-control': 'public, max-age=31536000, immutable', 'cdn-cache-control': 'max-age=31536000',
          };
          body = source;
        }
        break;
      case '/clip':
        upstream.statusCode = 206;
        upstream.headers = { 'content-type': 'video/mp4', 'content-range': 'bytes 8-11/20', etag: '"video"' };
        body = bytes;
        break;
      case '/third-party':
        upstream.headers = { 'content-type': 'text/html', 'set-cookie': ['session=other'], 'clear-site-data': '"storage"' };
        body = 'example content';
        break;
      case '/image.png':
        upstream.headers['content-type'] = 'image/png';
        body = bytes;
        break;
      case '/user/login':
        upstream.statusCode = 429;
        upstream.headers = { 'content-type': 'text/plain', 'retry-after': '120' };
        body = 'Slow down';
        break;
      case '/maintenance':
      case '/challenge':
        upstream.statusCode = path === '/challenge' ? 403 : 503;
        upstream.headers['content-type'] = 'text/html';
        if (path === '/challenge') upstream.headers['cf-mitigated'] = 'challenge';
        body = '<h1>Service unavailable</h1>';
        break;
      default:
        throw new Error('Unexpected upstream path ' + path);
    }
    process.nextTick(() => {
      reply(upstream);
      upstream.end(body);
    });
    return outgoing;
  };

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const request = (path, headers, method = 'GET') => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });

    const redirect = await request('/p/api.iwara.tv/v1/videos');
    assert.strictEqual(redirect.status, 307);
    assert.strictEqual(redirect.headers.location, '/p/api.iwara.tv/v2/videos?q=1#top');

    for (const headers of [{ range: 'bytes=0-9' }, { 'if-none-match': '"old"' }]) {
      const before = seen.length;
      const script = await request('/main.js', headers);
      assert.strictEqual(seen.length, before + 2);
      assert.strictEqual(script.status, 200);
      assert.strictEqual(script.headers['cache-control'], 'no-store');
      for (const name of ['etag', 'accept-ranges', 'content-range', 'cdn-cache-control']) {
        assert.strictEqual(script.headers[name], undefined, name);
      }
      assert.strictEqual(script.body.toString(), 'const image = "/p/i.iwara.tv/example.png";');
    }
    const video = await request('/p/files.iwara.tv/clip', { range: 'bytes=8-11' });
    assert.strictEqual(seen[seen.length - 1].headers.range, 'bytes=8-11');
    assert.strictEqual(video.status, 206);
    assert.strictEqual(video.headers['content-range'], 'bytes 8-11/20');
    assert.strictEqual(video.headers.etag, '"video"');
    assert.deepStrictEqual(video.body, bytes);

    const credentials = { authorization: 'Bearer test', cookie: 'session=test', 'x-captcha': 'test' };
    const thirdParty = await request('/p/assets.example.com/third-party', credentials);
    for (const name of Object.keys(credentials)) assert.strictEqual(seen[seen.length - 1].headers[name], undefined, name);
    assert.match(thirdParty.headers['content-security-policy'], /^sandbox/);
    assert.strictEqual(thirdParty.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(thirdParty.headers['content-type'], 'application/octet-stream');
    assert.strictEqual(thirdParty.headers['content-disposition'], 'attachment');
    assert.strictEqual(thirdParty.headers['set-cookie'], undefined);
    assert.strictEqual(thirdParty.headers['clear-site-data'], undefined);
    const image = await request('/p/assets.example.com/image.png');
    assert.strictEqual(image.headers['content-type'], 'image/png');
    assert.deepStrictEqual(image.body, bytes);

    const login = await request('/p/api.iwara.tv/user/login', credentials, 'POST');
    assert.strictEqual(seen[seen.length - 1].headers.authorization, credentials.authorization);
    assert.strictEqual(login.status, 429);
    assert.strictEqual(login.headers['retry-after'], '120');
    assert.strictEqual(JSON.parse(login.body).code, 'too_many_requests');
    for (const [path, code] of [['/maintenance', 'upstream_error'], ['/challenge', 'upstream_blocked']]) {
      const error = await request('/p/api.iwara.tv' + path);
      assert.strictEqual(error.status, 503);
      assert.strictEqual(JSON.parse(error.body).code, code);
    }
    console.log('PASS  HTTP redirects, caching, ranges, third-party isolation and API errors');
  } finally {
    https.request = upstreamRequest;
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
}

testResponses().then(() => {
  if (failed) throw new Error(failed + ' test(s) failed');
  console.log('全部通过 ✔');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

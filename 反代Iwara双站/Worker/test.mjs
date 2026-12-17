import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as workerModule from './worker.js';
import {
  getConfig,
  isAllowedHost,
  isBlockedHost,
  parseTargetPath,
  rewriteText,
  buildClientPatch,
  upstreamHeaders,
  handleRequest,
  loginPageHtml,
  patchFormatjsCrash,
  resetRuntimeState,
} from './worker.js';

const { version: packageVersion } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
globalThis.crypto ??= webcrypto;
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS', name);
}
async function testAsync(name, fn) {
  await fn();
  passed++;
  console.log('PASS', name);
}

async function withUpstream(fetch, run) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetch;
  resetRuntimeState();
  try { await run(); }
  finally {
    globalThis.fetch = originalFetch;
    resetRuntimeState();
  }
}

test('worker entry exports a handler and function helpers', () => {
  const { default: entry, ...helpers } = workerModule;
  assert.equal(entry.fetch, handleRequest);
  for (const value of Object.values(helpers)) assert.equal(typeof value, 'function');
});

// 默认主站行为保持不变。
const tv = getConfig();
test('default site remains iwara.tv', () => {
  assert.equal(tv.siteHost, 'www.iwara.tv');
  assert.deepEqual(tv.siteDomains, ['iwara.tv']);
  assert.deepEqual(parseTargetPath('/video/abc?x=1', tv), {
    host: 'www.iwara.tv', path: '/video/abc?x=1',
  });
  assert.equal(rewriteText('https://api.iwara.tv/videos'), '/p/api.iwara.tv/videos');
  assert.equal(rewriteText('https://www.iwara.tv/video/x'), '/video/x');
  for (const link of ['https://i.iwara.tv.example/image', '//i.iwara.tv:8443/image',
    'https%3A%2F%2Fi.iwara.tv%2Eexample%2Fimage']) {
    assert.equal(rewriteText(link), link);
  }
});

// AI 单站实例：默认回源 iwara.ai，同时放行 iwara.tv 的 API/图片/视频后端。
const ai = getConfig({ SITE_DOMAIN: 'iwara.ai' });
test('AI site config and routing', () => {
  assert.equal(ai.siteHost, 'www.iwara.ai');
  assert.deepEqual(ai.siteDomains, ['iwara.tv', 'iwara.ai']);
  assert.deepEqual(parseTargetPath('/watch/abc', ai), {
    host: 'www.iwara.ai', path: '/watch/abc',
  });
  assert.deepEqual(parseTargetPath('/p/api.iwara.tv/videos', ai), {
    host: 'api.iwara.tv', path: '/videos',
  });
  assert.equal(isAllowedHost('www.iwara.ai', ai), true);
  assert.equal(isAllowedHost('api.iwara.tv', ai), true);
  assert.equal(isAllowedHost('files.iwara.ai', ai), true);
  assert.equal(isAllowedHost('evil.example', ai), false);
});

test('AI and shared backend URL rewriting', () => {
  assert.equal(rewriteText('https://www.iwara.ai//static.example/a', null, ai), '/p/www.iwara.ai//static.example/a');
  assert.equal(rewriteText('//www.iwara.ai/p/topic', null, ai), '/p/www.iwara.ai/p/topic');
  assert.equal(rewriteText('https://iwara.ai?q=search', null, ai), '/?q=search');
  assert.equal(rewriteText('https://iwara.ai/_iwara-proxy/login', null, ai), '/p/www.iwara.ai/_iwara-proxy/login');
  assert.equal(rewriteText('https://www.iwara.ai/video/x', null, ai), '/video/x');
  assert.equal(rewriteText('https://iwara.ai/forum', null, ai), '/forum');
  assert.equal(rewriteText('https://api.iwara.tv/videos', null, ai), '/p/api.iwara.tv/videos');
  assert.equal(rewriteText('https://i.iwara.tv/image/a.jpg', null, ai), '/p/i.iwara.tv/image/a.jpg');
  assert.equal(rewriteText('https://api.iwara.ai/user', null, ai), '/p/api.iwara.ai/user');
  assert.equal(
    rewriteText('"fileUrl":"https://files.iwara.tv/a.mp4"', 'https://ai-proxy.example.com', ai),
    '"fileUrl":"https://ai-proxy.example.com/p/files.iwara.tv/a.mp4"',
  );
  assert.equal(
    rewriteText('https\\u003A\\u002F\\u002Fapi.iwara.tv\\u002Fuser', null, ai),
    '/p/api.iwara.tv\\u002Fuser',
  );
});

test('AI ad host is intercepted and rewritable', () => {
  assert.equal(isAllowedHost('service.iwara.ai', ai), true);
  assert.equal(isBlockedHost('service.iwara.ai', ai), true);
  assert.equal(
    rewriteText('https://service.iwara.ai/ad.js', null, ai),
    '/p/service.iwara.ai/ad.js',
  );
});

// 单 Worker 双入口：两个代理域名映射到不同上游站点。
const dualEnv = {
  SITE_HOST_MAP: 'tv-proxy.example.com=www.iwara.tv,ai-proxy.example.com=www.iwara.ai',
};
const tvMapped = getConfig(dualEnv, 'https://tv-proxy.example.com/');
const aiMapped = getConfig(dualEnv, 'https://ai-proxy.example.com/');
test('one Worker can select both sites by incoming hostname', () => {
  assert.equal(tvMapped.siteHost, 'www.iwara.tv');
  assert.equal(aiMapped.siteHost, 'www.iwara.ai');
  assert.deepEqual(tvMapped.siteDomains, ['iwara.tv', 'iwara.ai']);
  assert.deepEqual(aiMapped.siteDomains, ['iwara.tv', 'iwara.ai']);
  assert.equal(rewriteText('https://www.iwara.ai/video/x', null, aiMapped), '/video/x');
  assert.equal(rewriteText('https://www.iwara.tv/video/x', null, tvMapped), '/video/x');
  const spaced = getConfig({ SITE_HOST_MAP: 'ai-proxy.example.com = iwara.ai, blank.example.com=' }, 'https://ai-proxy.example.com/');
  assert.equal(spaced.siteHost, 'www.iwara.ai');
  assert.equal(spaced.siteHostMap['blank.example.com'], undefined);
});

test('X-Site, Origin and Referer are rewritten for AI upstream', () => {
  const req = new Request('https://ai-proxy.example.com/p/api.iwara.tv/videos', {
    headers: {
      'x-site': 'ai-proxy.example.com',
      origin: 'https://ai-proxy.example.com',
      referer: 'https://ai-proxy.example.com/video/abc',
    },
  });
  const headers = upstreamHeaders(req, aiMapped);
  assert.equal(headers.get('x-site'), 'www.iwara.ai');
  assert.equal(headers.get('origin'), 'https://www.iwara.ai');
  assert.equal(headers.get('referer'), 'https://www.iwara.ai/video/abc');
});

// api.iwara.tv 的登录限流按 Origin / Referer 分桶（实测）：
// 主站桶被全网 Worker 打满，移除这两个头即可直达后端；X-Site 不是分桶键。
test('login spoof/strip defaults and overrides', () => {
  assert.equal(getConfig().loginSpoofSite, '');
  assert.deepEqual(getConfig().loginSpoofHeaders, []);
  assert.deepEqual(getConfig().loginStripHeaders, ['origin', 'referer']);
  assert.deepEqual(getConfig({ SITE_DOMAIN: 'iwara.ai' }).loginStripHeaders, []);

  // 显式开启借道时，不再默认移除 Origin/Referer，避免互相抵消。
  assert.equal(getConfig({ LOGIN_SPOOF_HEADERS: 'all' }).loginSpoofSite, 'www.iwara.ai');
  assert.deepEqual(getConfig({ LOGIN_SPOOF_HEADERS: 'all' }).loginSpoofHeaders, ['x-site', 'origin', 'referer']);
  assert.deepEqual(getConfig({ LOGIN_SPOOF_HEADERS: 'all' }).loginStripHeaders, []);

  // LOGIN_SPOOF_SITE=none 时借道实际关闭，不应把默认移除 Origin/Referer 也一并关掉。
  const spoofDisabled = getConfig({ LOGIN_SPOOF_SITE: 'none', LOGIN_SPOOF_HEADERS: 'all' });
  assert.equal(spoofDisabled.loginSpoofSite, '');
  assert.deepEqual(spoofDisabled.loginSpoofHeaders, []);
  assert.deepEqual(spoofDisabled.loginStripHeaders, ['origin', 'referer']);
  assert.equal(getConfig({ LOGIN_SPOOF_SITE: '0' }).loginSpoofSite, '');
  assert.deepEqual(getConfig({ LOGIN_SPOOF_HEADERS: 'referer,x-site' }).loginSpoofHeaders, ['referer', 'x-site']);
  assert.deepEqual(getConfig({ LOGIN_SPOOF_HEADERS: 'none' }).loginSpoofHeaders, []);

  assert.deepEqual(getConfig({ LOGIN_STRIP_HEADERS: 'origin,referer' }).loginStripHeaders, ['origin', 'referer']);
  assert.deepEqual(getConfig({ LOGIN_STRIP_HEADERS: 'all' }).loginStripHeaders, ['origin', 'referer']);
  assert.deepEqual(getConfig({ LOGIN_STRIP_HEADERS: '1' }).loginStripHeaders, ['origin', 'referer']);
  assert.deepEqual(getConfig({ LOGIN_STRIP_HEADERS: 'none' }).loginStripHeaders, []);
});

test('upstreamHeaders can borrow the AI site identity', () => {
  const req = new Request('https://tv-proxy.example.com/p/api.iwara.tv/user/login', {
    method: 'POST',
    headers: {
      'x-site': 'tv-proxy.example.com',
      origin: 'https://tv-proxy.example.com',
      referer: 'https://tv-proxy.example.com/login',
      'content-type': 'application/json',
    },
  });

  // 默认只改 X-Site，Origin / Referer 保持主站原样。
  const minimal = upstreamHeaders(req, tv, 'www.iwara.ai', ['x-site']);
  assert.equal(minimal.get('x-site'), 'www.iwara.ai');
  assert.equal(minimal.get('origin'), 'https://www.iwara.tv');
  assert.equal(minimal.get('referer'), 'https://www.iwara.tv/login');

  const spoofed = upstreamHeaders(req, tv, 'www.iwara.ai', ['x-site', 'origin', 'referer']);
  assert.equal(spoofed.get('x-site'), 'www.iwara.ai');
  assert.equal(spoofed.get('origin'), 'https://www.iwara.ai');
  assert.equal(spoofed.get('referer'), 'https://www.iwara.ai/login');

  // 只改 Origin / 只改 Referer，用于 A/B 定位分桶键。
  const originOnly = upstreamHeaders(req, tv, 'www.iwara.ai', ['origin']);
  assert.equal(originOnly.get('x-site'), 'www.iwara.tv');
  assert.equal(originOnly.get('origin'), 'https://www.iwara.ai');
  assert.equal(originOnly.get('referer'), 'https://www.iwara.tv/login');

  const refererOnly = upstreamHeaders(req, tv, 'www.iwara.ai', ['referer']);
  assert.equal(refererOnly.get('x-site'), 'www.iwara.tv');
  assert.equal(refererOnly.get('origin'), 'https://www.iwara.tv');
  assert.equal(refererOnly.get('referer'), 'https://www.iwara.ai/login');

  // 直接移除 Origin / Referer，模拟原生客户端。
  const stripped = upstreamHeaders(req, tv, undefined, undefined, ['origin', 'referer']);
  assert.equal(stripped.get('x-site'), 'www.iwara.tv');
  assert.equal(stripped.get('origin'), null);
  assert.equal(stripped.get('referer'), null);

  const normal = upstreamHeaders(req, tv);
  assert.equal(normal.get('x-site'), 'www.iwara.tv');
  assert.equal(normal.get('origin'), 'https://www.iwara.tv');
  assert.equal(normal.get('referer'), 'https://www.iwara.tv/login');
});

await testAsync('login is sent as AI site while other API calls stay on TV', async () => {
  const originalFetch = globalThis.fetch;
  resetRuntimeState();
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: new Headers(init.headers) });
    return new Response('{"message":"errors.invalidLogin"}', {
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  };
  const makeLogin = (headers = {}) => new Request('https://tv-proxy.example.com/p/api.iwara.tv/user/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-site': 'tv-proxy.example.com',
      origin: 'https://tv-proxy.example.com',
      referer: 'https://tv-proxy.example.com/login',
      ...headers,
    },
    body: '{"email":"a@b.c","password":"x"}',
  });
  try {
    // 默认：X-Site 保持主站，移除 Origin / Referer（实测可绕过 1015）。
    const first = await handleRequest(makeLogin(), {});
    assert.equal(first.status, 400);
    assert.equal(seen[0].headers.get('x-site'), 'www.iwara.tv');
    assert.equal(seen[0].headers.get('origin'), null);
    assert.equal(seen[0].headers.get('referer'), null);

    await handleRequest(new Request('https://tv-proxy.example.com/p/api.iwara.tv/videos', {
      headers: { 'x-site': 'tv-proxy.example.com' },
    }), {});
    assert.equal(seen[1].headers.get('x-site'), 'www.iwara.tv');

    // 显式借道 AI 站：三个头都改写，且不再移除。
    await handleRequest(makeLogin(), { LOGIN_SPOOF_HEADERS: 'all' });
    assert.equal(seen[2].headers.get('x-site'), 'www.iwara.ai');
    assert.equal(seen[2].headers.get('origin'), 'https://www.iwara.ai');
    assert.equal(seen[2].headers.get('referer'), 'https://www.iwara.ai/login');

    // 显式关闭移除：恢复主站 Origin / Referer。
    await handleRequest(makeLogin(), { LOGIN_STRIP_HEADERS: 'none' });
    assert.equal(seen[3].headers.get('x-site'), 'www.iwara.tv');
    assert.equal(seen[3].headers.get('origin'), 'https://www.iwara.tv');
    assert.equal(seen[3].headers.get('referer'), 'https://www.iwara.tv/login');
  } finally {
    globalThis.fetch = originalFetch;
    resetRuntimeState();
  }
});

test('runtime patch compiles and includes both site families', () => {
  const patch = buildClientPatch(ai);
  assert.doesNotThrow(() => new Function(patch));
  assert.match(patch, /iwara\\\\\.ai/);
  assert.match(patch, /www\.iwara\.ai/);
  assert.match(patch, /DOMALT/);
  const domainAlt = 'iwara\\.tv|iwara\\.ai';
  const basePattern = new RegExp('^\\/p\\/((?:[a-z0-9-]+\\.)*(?:' + domainAlt + '))(?:\\/.*)?$', 'i');
  assert.equal(basePattern.exec('/p/files.iwara.ai/video.mp4')[1], 'files.iwara.ai');
});

await testAsync('request host map selects upstream and rewrites JSON response', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl;
  let capturedHeaders;
  globalThis.fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedHeaders = new Headers(init.headers);
    return new Response('{"fileUrl":"https://files.iwara.tv/video.mp4"}', {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  };
  try {
    const request = new Request('https://ai-proxy.example.com/p/api.iwara.tv/video/123', {
      headers: { 'x-site': 'ai-proxy.example.com' },
    });
    const response = await handleRequest(request, dualEnv);
    const body = await response.text();
    assert.equal(capturedUrl, 'https://api.iwara.tv/video/123');
    assert.equal(capturedHeaders.get('x-site'), 'www.iwara.ai');
    assert.match(body, /https:\/\/ai-proxy\.example\.com\/p\/files\.iwara\.tv\/video\.mp4/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 上游 429 + "error code: 1015" 纯文本：必须转成 JSON，前端不能再抛 SyntaxError。
await testAsync('Cloudflare 1015 plain-text error becomes JSON', async () => {
  const originalFetch = globalThis.fetch;
  resetRuntimeState();
  globalThis.fetch = async () => new Response('error code: 1015\n', {
    status: 429,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
  try {
    const request = new Request('https://tv-proxy.example.com/p/api.iwara.tv/user/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.c', password: 'x' }),
    });
    const response = await handleRequest(request, { LOGIN_COOLDOWN: '30' });
    const text = await response.text();
    assert.equal(response.status, 429);
    assert.match(response.headers.get('content-type'), /application\/json/);
    const data = JSON.parse(text);
    assert.equal(data.message, 'errors.tooManyRequests');
    assert.equal(data.code, 'rate_limited');
    assert.equal(data.upstreamStatus, 429);
    assert.ok(data.retryAfter >= 1);
    assert.ok(response.headers.get('retry-after'));
    assert.match(data.detail, /1015/);
    assert.ok(text.startsWith('{'), '响应必须是 JSON 而不是纯文本');
  } finally {
    globalThis.fetch = originalFetch;
    resetRuntimeState();
  }
});

await testAsync('structured Cloudflare 1015 uses the same error code and cooldown', async () => {
  const login = () => new Request('https://tv-proxy.example.com/p/api.iwara.tv/user/login', { method: 'POST' });
  for (const [body, responseHeaders, expectedDelay] of [
    [{ error_code: 1015, cloudflare_error: true, retry_after: 75 }, {
      'content-type': 'application/problem+json', 'retry-after': '120',
    }, 120],
    [{ error_code: 1015, retry_after: 55 }, { 'content-type': 'application/json' }, 55],
  ]) {
    let calls = 0;
    await withUpstream(async () => {
      calls++;
      return new Response(JSON.stringify(body), { status: 429, headers: responseHeaders });
    }, async () => {
      const first = await handleRequest(login());
      assert.equal(first.status, 429);
      assert.equal(first.headers.get('x-iwara-proxy-error'), 'rate_limited');
      assert.equal(first.headers.get('retry-after'), String(expectedDelay));
      const error = await first.json();
      assert.equal(error.code, 'rate_limited');
      assert.equal(error.message, 'errors.tooManyRequests');
      assert.equal(error.retryAfter, expectedDelay);

      const second = await handleRequest(login());
      const cooldown = await second.json();
      assert.equal(second.status, 429);
      assert.equal(cooldown.code, 'rate_limited');
      assert.ok(cooldown.retryAfter > 0 && cooldown.retryAfter <= expectedDelay);
      assert.equal(calls, 1);
    });
  }
});

await testAsync('structured 429 explicitly marked as origin stays an ordinary cooldown', async () => {
  const login = () => new Request('https://tv-proxy.example.com/p/api.iwara.tv/user/login', { method: 'POST' });
  const body = { error_code: 1015, cloudflare_error: false, message: 'errors.tooManyRequests' };
  await withUpstream(async () => new Response(JSON.stringify(body), {
    status: 429, headers: { 'content-type': 'application/json' },
  }), async () => {
    const first = await handleRequest(login());
    assert.equal(first.status, 429);
    assert.deepEqual(await first.json(), body);
    const second = await handleRequest(login());
    assert.equal((await second.json()).code, 'login_cooldown');
  });
});

// 限流后的冷却期内不再打上游，直接返回 JSON。
await testAsync('login cooldown short-circuits repeated attempts', async () => {
  const originalFetch = globalThis.fetch;
  resetRuntimeState();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return calls === 1
      ? new Response('error code: 1015\n', { status: 429, headers: { 'content-type': 'text/plain' } })
      : new Response('{"token":"ok"}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const makeRequest = () => new Request('https://tv-proxy.example.com/p/api.iwara.tv/user/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"email":"a@b.c","password":"x"}',
  });
  try {
    const first = await handleRequest(makeRequest(), { LOGIN_COOLDOWN: '30' });
    assert.equal(first.status, 429);
    const second = await handleRequest(makeRequest(), { LOGIN_COOLDOWN: '30' });
    const secondData = JSON.parse(await second.text());
    assert.equal(second.status, 429);
    assert.equal(calls, 1, '冷却期内不应再请求上游');
    assert.ok(secondData.retryAfter >= 1);

    // 关闭冷却（LOGIN_COOLDOWN=0）后恢复请求。
    const third = await handleRequest(makeRequest(), { LOGIN_COOLDOWN: '0' });
    assert.equal(third.status, 200);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    resetRuntimeState();
  }
});

// Iwara 后端自己的短时 429 与 Cloudflare 1015 要区分开，提示文案才不会误导。
await testAsync('backend 429 sets login_cooldown instead of rate_limited', async () => {
  const originalFetch = globalThis.fetch;
  resetRuntimeState();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response('{"message":"errors.tooManyRequests"}', {
      status: 429,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  };
  const makeReq = () => new Request('https://tv-proxy.example.com/p/api.iwara.tv/user/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"email":"a@b.c","password":"x"}',
  });
  try {
    const first = await handleRequest(makeReq(), { LOGIN_COOLDOWN: '30' });
    assert.equal(first.status, 429);
    const firstData = JSON.parse(await first.text());
    assert.equal(firstData.message, 'errors.tooManyRequests');

    const second = await handleRequest(makeReq(), { LOGIN_COOLDOWN: '30' });
    const secondData = JSON.parse(await second.text());
    assert.equal(second.status, 429);
    assert.equal(secondData.code, 'login_cooldown');
    assert.equal(secondData.message, 'errors.tooManyRequests');
    assert.equal(calls, 1, '冷却期内不应再请求上游');
  } finally {
    globalThis.fetch = originalFetch;
    resetRuntimeState();
  }
});

// 单 Worker 双站时，主站触发 1015 冷却不应连带拦住 AI 站登录。
await testAsync('login cooldown is isolated per siteHost in dual-site Worker', async () => {
  const originalFetch = globalThis.fetch;
  resetRuntimeState();
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++;
    const xSite = new Headers(init.headers).get('x-site');
    if (xSite === 'www.iwara.tv') {
      return new Response('error code: 1015\n', {
        status: 429,
        headers: { 'content-type': 'text/plain', 'retry-after': '600' },
      });
    }
    return new Response('{"token":"ai-ok"}', {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  };
  const dualCooldownEnv = { ...dualEnv, LOGIN_COOLDOWN: '30' };
  const makeLogin = (host) => new Request(`https://${host}/p/api.iwara.tv/user/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-site': host },
    body: '{"email":"a@b.c","password":"x"}',
  });
  try {
    const tv1 = await handleRequest(makeLogin('tv-proxy.example.com'), dualCooldownEnv);
    assert.equal(tv1.status, 429);
    const tv2 = await handleRequest(makeLogin('tv-proxy.example.com'), dualCooldownEnv);
    assert.equal(tv2.status, 429);
    assert.equal(calls, 1, '主站冷却期内应短路');

    const ai1 = await handleRequest(makeLogin('ai-proxy.example.com'), dualCooldownEnv);
    assert.equal(ai1.status, 200, 'AI 站不应被主站冷却连带拦住');
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    resetRuntimeState();
  }
});

// API 拿到 Cloudflare 验证页：转 503 JSON；页面导航仍原样透传验证页。
await testAsync('API challenge becomes JSON, page challenge stays HTML', async () => {
  const originalFetch = globalThis.fetch;
  const challenge = () => new Response('<html><title>Just a moment...</title></html>', {
    status: 403,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cf-mitigated': 'challenge' },
  });
  globalThis.fetch = async () => challenge();
  try {
    for (const path of ['api.iwara.tv/videos', 'apiq.iwara.tv/videos', 'filesq.iwara.tv/file/id']) {
      const api = await handleRequest(new Request('https://tv-proxy.example.com/p/' + path));
      assert.equal(api.status, 503);
      assert.match(api.headers.get('content-type'), /application\/json/);
      const data = await api.json();
      assert.equal(data.message, 'errors.serverError');
      assert.equal(data.code, 'upstream_blocked');
    }
    const stream = await handleRequest(new Request('https://tv-proxy.example.com/p/filesq.iwara.tv/view'));
    assert.equal(stream.status, 403);
    assert.match(stream.headers.get('content-type'), /text\/html/);

    const page = await handleRequest(new Request('https://tv-proxy.example.com/video/abc'), {});
    assert.equal(page.status, 403);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.match(await page.text(), /Just a moment/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 其它非 JSON 的上游错误也不能透传给前端。
await testAsync('non-JSON API 5xx becomes JSON', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html>boom</html>', {
    status: 502,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
  try {
    const response = await handleRequest(
      new Request('https://tv-proxy.example.com/p/api.iwara.tv/videos'),
      {},
    );
    assert.equal(response.status, 502);
    const data = JSON.parse(await response.text());
    assert.equal(data.message, 'errors.serverError');
    assert.equal(data.code, 'upstream_error');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('login token page is served locally', () => {
  const html = loginPageHtml(getConfig());
  assert.match(html, /localStorage\.getItem\("token"\)/);
  assert.match(html, /_iwara-proxy\/login|\/_iwara-proxy\/login|localStorage\.setItem\('token'/);
  assert.match(html, /检测登录通道/);
  assert.match(html, /'x-site':location\.hostname/);
  assert.match(html, /移除 Origin \/ Referer/);
  assert.ok(html.includes('Worker v' + packageVersion));
});

await testAsync('version endpoint reports deployed config without hitting upstream', async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw new Error('should not hit upstream');
  };
  try {
    const res = await handleRequest(new Request('https://tv-proxy.example.com/_iwara-proxy/version'), {
      LOGIN_SPOOF_HEADERS: 'none',
      LOGIN_STRIP_HEADERS: 'origin,referer',
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    const data = JSON.parse(await res.text());
    assert.equal(data.version, packageVersion);
    assert.equal(data.anime4k, true);
    assert.equal(data.siteHost, 'www.iwara.tv');
    assert.deepEqual(data.loginSpoofHeaders, []);
    assert.deepEqual(data.loginStripHeaders, ['origin', 'referer']);
    assert.equal(called, false);
    const login = await handleRequest(new Request('https://tv-proxy.example.com/_iwara-proxy/login'));
    assert.equal(login.status, 200);
    assert.ok((await login.text()).includes('Worker v' + packageVersion));
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await testAsync('Anime4K defaults on, loads a local hashed module and respects the deployment switch', async () => {
  const site = 'https://ai-proxy.example.com';
  const page = () => new Request(site + '/video/demo');
  const disabled = { ...dualEnv, ANIME4K: '0' };
  await withUpstream(async url => {
    assert.equal(url, 'https://www.iwara.ai/video/demo');
    return new Response('<html><head></head></html>', { headers: { 'content-type': 'text/html' } });
  }, async () => {
    const html = await (await handleRequest(page(), dualEnv)).text();
    assert.match(html, /data-iwara-anime4k/);
    assert.doesNotMatch(html, /ANIME4K_DENOISE_M/);
    const modulePath = html.match(/const moduleUrl = '([^']+)'/)[1];
    const asset = (method = 'GET') => new Request(site + modulePath, { method });
    const response = await handleRequest(asset(), dualEnv);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /javascript/);
    assert.match(response.headers.get('cache-control'), /immutable/);
    const source = await response.text();
    const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
    assert.equal(modulePath, '/_iwara-proxy/anime4k.js?v=' + hash);
    assert.match(source, /export class Anime4KRenderer/);
    assert.equal((await handleRequest(asset('HEAD'), dualEnv)).body, null);
    assert.equal((await handleRequest(asset('POST'), dualEnv)).status, 405);
    assert.equal((await handleRequest(asset(), disabled)).status, 404);
    assert.doesNotMatch(await (await handleRequest(page(), disabled)).text(), /data-iwara-anime4k/);
  });
});

// 上游前端把空 id 传给 react-intl 时会抛断言并整页 Crash，代理层只兜住这一条。
const FORMATJS_SNIPPET =
  'var g=function(e,t,n){var b=n.id,y=n.defaultMessage;(0,c.kG)(!!b,"[@formatjs/intl] An `id` must be provided to format a message. You can either:\\n1. Configure your build toolchain with [babel-plugin-formatjs] or 2. Configure your `eslint` config to include [eslint-plugin-formatjs] to autofix this issue");var C=String(b);return C};';

test('formatjs missing-id crash is guarded', () => {
  const patched = patchFormatjsCrash(FORMATJS_SNIPPET);
  assert.doesNotMatch(patched, /An `id` must be provided/);
  assert.match(patched, /if\(!b\)\{/);
  assert.doesNotThrow(() => new Function(patched));
  const fn = new Function('n', 'c', patched + '; return g(null, null, n);');
  const result = fn({ id: '' }, { kG: () => { throw new Error('should not be called'); } });
  assert.equal(result, '');
});

test('formatjs patch is a no-op for unrelated scripts', () => {
  const plain = 'console.log("hello");';
  assert.equal(patchFormatjsCrash(plain), plain);
});

await testAsync('JS responses get the formatjs guard, unless disabled', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(FORMATJS_SNIPPET, {
    status: 200,
    headers: { 'content-type': 'application/javascript; charset=utf-8' },
  });
  try {
    const req = () => new Request('https://tv-proxy.example.com/main.abc.js');
    const on = await handleRequest(req(), {});
    const onBody = await on.text();
    assert.match(onBody, /if\(!b\)\{/);
    assert.doesNotMatch(onBody, /An `id` must be provided/);

    const off = await handleRequest(req(), { FIX_FORMATJS_CRASH: '0' });
    const offBody = await off.text();
    assert.match(offBody, /An `id` must be provided/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const proxyOrigin = 'https://tv-proxy.example.com';

await testAsync('API 503 and ordinary 429 keep distinct error codes, and cooldown honors HTTP dates', async () => {
  const retryAt = new Date(Date.now() + 120_000).toUTCString();
  let calls = 0;
  await withUpstream(async (url) => {
    if (!url.endsWith('/user/login')) {
      return new Response('<h1>Maintenance</h1>', { status: 503, headers: { 'content-type': 'text/html' } });
    }
    calls++;
    return new Response('Slow down', {
      status: 429, headers: { 'content-type': 'text/plain', 'retry-after': retryAt },
    });
  }, async () => {
    const maintenance = await handleRequest(new Request(proxyOrigin + '/p/api.iwara.tv/videos'));
    assert.equal(maintenance.status, 503);
    assert.equal((await maintenance.json()).code, 'upstream_error');

    const login = () => new Request(proxyOrigin + '/p/api.iwara.tv/user/login', { method: 'POST' });
    const first = await handleRequest(login());
    const error = await first.json();
    assert.equal(error.code, 'too_many_requests');
    assert.ok(error.retryAfter >= 118 && error.retryAfter <= 120);
    const second = await handleRequest(login());
    const cooldown = await second.json();
    assert.equal(cooldown.code, 'login_cooldown');
    assert.ok(cooldown.retryAfter >= 118 && cooldown.retryAfter <= 120);
    assert.equal(calls, 1);
  });
});

await testAsync('oversized API error stream is cancelled after collecting its prefix', async () => {
  const chunk = new TextEncoder().encode('error code: 1015\n' + 'x'.repeat(8192));
  let pulled = 0;
  let cancelled = false;
  await withUpstream(async () => new Response(new ReadableStream({
    pull(controller) {
      if (pulled++ === 16) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() { cancelled = true; },
  }), { status: 429, headers: { 'content-type': 'text/plain' } }), async () => {
    const response = await handleRequest(new Request(proxyOrigin + '/p/api.iwara.tv/videos'));
    assert.equal((await response.json()).code, 'rate_limited');
    assert.ok(cancelled);
    assert.ok(pulled <= 5);
  });
});

await testAsync('third-party responses are passive and do not receive or set site credentials', async () => {
  const env = { EXTRA_HOSTS: 'assets.example.com' };
  const headers = { authorization: 'Bearer test', cookie: 'session=test', 'x-captcha': 'test', referer: proxyOrigin + '/' };
  await withUpstream(async (url, init) => {
    if (url.startsWith('https://api.iwara.tv/')) {
      assert.equal(init.headers.get('authorization'), headers.authorization);
      return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
    }
    for (const name of Object.keys(headers)) assert.equal(init.headers.get(name), null, name);
    if (url.endsWith('.png')) return new Response(Uint8Array.of(1, 2), { headers: { 'content-type': 'image/png' } });
    return new Response('example content', { headers: {
      'content-type': 'text/html', 'set-cookie': 'session=other', 'clear-site-data': '"storage"',
    } });
  }, async () => {
    const request = (path) => new Request(proxyOrigin + path, { headers });
    const api = await handleRequest(request('/p/api.iwara.tv/test'), env);
    assert.deepEqual(await api.json(), { ok: true });
    const page = await handleRequest(request('/p/assets.example.com/test'), env);
    assert.match(page.headers.get('content-security-policy'), /^sandbox/);
    assert.equal(page.headers.get('content-type'), 'application/octet-stream');
    assert.equal(page.headers.get('content-disposition'), 'attachment');
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(page.headers.get('set-cookie'), null);
    assert.equal(page.headers.get('clear-site-data'), null);
    const image = await handleRequest(request('/p/assets.example.com/image.png'), env);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.deepEqual(new Uint8Array(await image.arrayBuffer()), Uint8Array.of(1, 2));
  });
});

await testAsync('redirects resolve against the upstream path and retain the target host', async () => {
  for (const [location, expected] of [
    ['/v2/videos', '/p/api.iwara.tv/v2/videos'],
    ['../videos?q=1#top', '/p/api.iwara.tv/videos?q=1#top'],
    ['https://www.iwara.tv', '/'],
    ['https://www.iwara.ai/video/x', '/p/www.iwara.ai/video/x'],
    ['https://external.example/video/x', 'https://external.example/video/x'],
  ]) {
    await withUpstream(async () => new Response(null, { status: 307, headers: { location } }), async () => {
      const res = await handleRequest(new Request(proxyOrigin + '/p/api.iwara.tv/v1/videos'), dualEnv);
      assert.equal(res.status, 307);
      assert.equal(res.headers.get('location'), expected);
    });
  }
});

await testAsync('text ranges and stale validators retry once, while video ranges keep exact bytes', async () => {
  const bytes = Uint8Array.of(0, 1, 128, 255);
  const js = 'const image = "https://i.iwara.tv/example.png";';
  await withUpstream(async (url, { headers }) => {
    if (url.endsWith('/video')) {
      assert.equal(headers.get('range'), 'bytes=8-11');
      return new Response(bytes, { status: 206, headers: {
        'content-type': 'video/mp4', 'content-range': 'bytes 8-11/20', etag: '"video"',
      } });
    }
    if (headers.has('range')) {
      return new Response(js.slice(0, 15), { status: 206, headers: {
        'content-type': 'application/javascript', 'content-range': 'bytes 0-14/' + js.length,
      } });
    }
    if (headers.has('if-none-match')) return new Response(null, { status: 304, headers: { etag: '"old"' } });
    return new Response(js, { headers: {
      'content-type': 'application/javascript', etag: '"upstream"', 'accept-ranges': 'bytes',
      'cache-control': 'public, max-age=31536000, immutable', 'cdn-cache-control': 'max-age=31536000',
    } });
  }, async () => {
    for (const headers of [{ range: 'bytes=0-14' }, { 'if-none-match': '"old"' }]) {
      const res = await handleRequest(new Request(proxyOrigin + '/main.js', { headers }));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      for (const name of ['etag', 'accept-ranges', 'content-range', 'cdn-cache-control']) {
        assert.equal(res.headers.get(name), null, name);
      }
      assert.equal(await res.text(), 'const image = "/p/i.iwara.tv/example.png";');
    }
    const video = await handleRequest(new Request(proxyOrigin + '/p/files.iwara.tv/video', { headers: { range: 'bytes=8-11' } }));
    assert.equal(video.status, 206);
    assert.equal(video.headers.get('content-range'), 'bytes 8-11/20');
    assert.equal(video.headers.get('etag'), '"video"');
    assert.deepEqual(new Uint8Array(await video.arrayBuffer()), bytes);
  });
});

await testAsync('client patch resolves API base paths and forwards Request bodies and ranges', async () => {
  const vm = await import('node:vm');
  const location = new URL('https://proxy.example/video/id');
  const ctx = vm.createContext({
    location, URL, Request, Response, Headers, addEventListener() {},
    fetch: async (input, init) => new Response(await new Request(input, init).text(), {
      headers: { 'x-url': input.url || input, 'x-range': input.headers?.get('range') || '' },
    }),
  });
  ctx.window = ctx;
  vm.runInContext(buildClientPatch(ai), ctx);
  const base = new ctx.URL('/p/apiq.iwara.tv/v1/list');
  assert.equal(new ctx.URL('next', base).pathname, '/p/apiq.iwara.tv/v1/next');
  assert.equal(new ctx.URL('/videos', '/p/apiq.iwara.tv').pathname, '/p/apiq.iwara.tv/videos');
  assert.equal(new ctx.URL('//i.iwara.tv/test', base).pathname, '/p/i.iwara.tv/test');
  const post = await ctx.fetch(new Request('https://apiq.iwara.tv/posts', { method: 'POST', body: 'hello' }));
  assert.equal(post.headers.get('x-url'), location.origin + '/p/apiq.iwara.tv/posts');
  assert.equal(await post.text(), 'hello');
  const video = await ctx.fetch(new Request('https://files.iwara.tv/view?hash=a%2Fb', { headers: { range: 'bytes=4-8' } }));
  assert.equal(video.headers.get('x-url'), location.origin + '/p/files.iwara.tv/view?hash=a%2Fb');
  assert.equal(video.headers.get('x-range'), 'bytes=4-8');
});

// 客户端补丁实测：协议相对 URL //api.iwara.tv/user/login 的 429/503/502 弹窗 + 登录按钮右侧挂载 Token 按钮。
await testAsync('client patch toasts on protocol-relative login errors and mounts Token button next to submit', async () => {
  const vm = await import('node:vm');
  const patch = buildClientPatch(ai);

  function makeEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      id: '',
      type: '',
      className: '',
      textContent: '',
      title: '',
      href: '',
      style: { cssText: '' },
      children: [],
      parentNode: null,
      get nextElementSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.children.indexOf(this);
        return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
      },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
          this.children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      insertAdjacentElement(pos, child) {
        if (pos === 'afterend' && this.parentNode) {
          if (child.parentNode) child.parentNode.removeChild(child);
          const idx = this.parentNode.children.indexOf(this);
          child.parentNode = this.parentNode;
          this.parentNode.children.splice(idx + 1, 0, child);
        }
        return child;
      },
      querySelector(sel) {
        if (sel.includes('type="password"')) {
          return this.children.find((c) => c.tagName === 'INPUT' && c.type === 'password') || null;
        }
        if (sel.includes('type="submit"')) {
          return this.children.find((c) => c.tagName === 'BUTTON' && c.type === 'submit') || null;
        }
        return null;
      },
      querySelectorAll() { return []; },
      matches() { return false; },
    };
    return el;
  }

  function findById(root, id) {
    if (root.id === id) return root;
    for (const c of root.children || []) {
      const hit = findById(c, id);
      if (hit) return hit;
    }
    return null;
  }

  function collectText(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.textContent || '';
    return (node.textContent || '') + (node.children || []).map(collectText).join('');
  }

  const rootEl = makeEl('html');
  const bodyEl = makeEl('body');
  rootEl.appendChild(bodyEl);
  let formList = [];
  const observers = [];
  const locationObj = { pathname: '/', href: 'https://tv.example.com/' };

  let nextResponse = null;
  let capturedFetchUrl = null;
  const mockFetch = async (u) => {
    capturedFetchUrl = u;
    return nextResponse();
  };

  const doc = {
    documentElement: rootEl,
    body: bodyEl,
    createElement: makeEl,
    createTextNode(text) { return { nodeType: 3, textContent: String(text), parentNode: null }; },
    getElementById(id) { return findById(rootEl, id); },
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel.includes('form')) return formList;
      return [];
    },
    addEventListener() {},
  };

  const ctx = vm.createContext({
    document: doc,
    location: locationObj,
    Headers,
    Response,
    Request,
    URL,
    WeakSet,
    setTimeout: () => 0,
    MutationObserver: class {
      constructor(cb) { this.cb = cb; observers.push(this); }
      observe() {}
    },
    Element: { prototype: { setAttribute() {} } },
    XMLHttpRequest: { prototype: { open() {} } },
    addEventListener() {},
    fetch: mockFetch,
  });
  ctx.window = ctx;
  vm.runInContext(patch, ctx);

  // 1) Iwara main.js 使用协议相对 URL "//api.iwara.tv/user/login"
  nextResponse = () => new Response(
    JSON.stringify({ message: 'errors.tooManyRequests', code: 'rate_limited' }),
    { status: 429, headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': '30', 'x-iwara-proxy-error': 'rate_limited' } },
  );
  const res429 = await ctx.fetch('//api.iwara.tv/user/login', { method: 'POST' });
  assert.equal(capturedFetchUrl, '/p/api.iwara.tv/user/login');
  assert.equal(res429.status, 429);
  const toast429 = doc.getElementById('iwara-proxy-toast');
  assert.ok(toast429, '429 时必须弹出 toast');
  assert.match(collectText(toast429), /1015.*30 秒/);

  // 2) 上游纯文本 429（即使无代理头）也要按 1015 弹 toast 并附带 Token 入口，且转为带 message 的 JSON
  nextResponse = () => new Response('error code: 1015\n', {
    status: 429,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
  const resPlain = await ctx.fetch('//api.iwara.tv/user/login', { method: 'POST' });
  const plainJson = JSON.parse(await resPlain.text());
  assert.equal(plainJson.message, 'errors.tooManyRequests');
  assert.equal(plainJson.code, 'rate_limited');
  const toastPlain = doc.getElementById('iwara-proxy-toast');
  assert.ok(toastPlain);
  assert.match(collectText(toastPlain), /Cloudflare 1015.*去导入 Token/);

  // 2b) 未确认来源的 429 使用通用限流提示。
  nextResponse = () => new Response('{"message":"errors.tooManyRequests","code":"login_cooldown"}', {
    status: 429,
    headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': '25', 'x-iwara-proxy-error': 'login_cooldown' },
  });
  await ctx.fetch('//api.iwara.tv/user/login', { method: 'POST' });
  assert.match(collectText(doc.getElementById('iwara-proxy-toast')), /请求过于频繁.*25 秒/);

  // 3) 503 拦截也要弹 toast
  nextResponse = () => new Response('{"message":"errors.serverError","code":"upstream_blocked"}', {
    status: 503,
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-iwara-proxy-error': 'upstream_blocked' },
  });
  await ctx.fetch('//api.iwara.tv/user/login', { method: 'POST' });
  assert.match(collectText(doc.getElementById('iwara-proxy-toast')), /拦截|人机验证/);

  // 4) SPA 路由切到 /login 后动态渲染表单：必须跳过顶部搜索栏 .header__search，挂到密码表单的 Submit 按钮紧右侧
  locationObj.pathname = '/login';
  const searchForm = makeEl('form');
  searchForm.classList = { contains: (c) => c === 'header__search' };
  const searchBtn = makeEl('button');
  searchBtn.type = 'submit';
  searchForm.appendChild(searchBtn);

  const loginForm = makeEl('form');
  loginForm.classList = { contains: () => false };
  const pwdInput = makeEl('input');
  pwdInput.type = 'password';
  const submitBtn = makeEl('button');
  submitBtn.type = 'submit';
  const forgotWrap = makeEl('div');
  loginForm.appendChild(pwdInput);
  loginForm.appendChild(submitBtn);
  loginForm.appendChild(forgotWrap);

  bodyEl.appendChild(searchForm);
  bodyEl.appendChild(loginForm);
  formList = [searchForm, loginForm];
  observers.forEach((o) => o.cb([{ addedNodes: [loginForm] }]));

  const tokenBtn = doc.getElementById('iwara-proxy-token-btn');
  assert.ok(tokenBtn, '登录页应挂载 Token 登录按钮');
  assert.equal(searchBtn.nextElementSibling, null, '不能误挂到顶部搜索栏按钮旁');
  assert.equal(submitBtn.nextElementSibling, tokenBtn, 'Token 按钮应紧挨在登录 Submit 按钮右侧');
  tokenBtn.onclick();
  assert.equal(locationObj.href, '/_iwara-proxy/login');

  // 5) 离开 /login 后按钮自动清理
  locationObj.pathname = '/';
  formList = [searchForm];
  observers.forEach((o) => o.cb([{ addedNodes: [] }]));
  assert.equal(doc.getElementById('iwara-proxy-token-btn'), null);
});

console.log(`全部通过：${passed} 项测试 ✔`);

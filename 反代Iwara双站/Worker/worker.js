/**
 * Iwara Reverse Proxy — Cloudflare Workers 原生版本
 *
 * Iwara Worker Dual：同时兼容 iwara.tv / iwara.ai。
 * 路由：
 *   /                  -> 当前入口映射的站点（默认 https://www.iwara.tv/...）
 *   /p/<host>/<path>   -> https://<host>/<path>
 *   /_iwara-proxy/login -> 本地 Token 导入页（密码登录被 1015 限流时使用）
 *
 * SITE_HOST_MAP 可让同一个 Worker 根据不同代理 hostname 选择不同站点。
 * 说明：Worker 使用平台 fetch() 访问上游，不支持 curl 子进程、任意 TCP
 * CONNECT 隧道或自定义 TLS 指纹。因此无法保证绕过上游 Cloudflare Challenge。
 */

const PREFIX = '/p/';
const LOCAL_LOGIN_PATH = '/_iwara-proxy/login';
const LOCAL_VERSION_PATH = '/_iwara-proxy/version';
const WORKER_VERSION = '1.5.3';
const LOGIN_API_PATH = '/user/login';
const LOGIN_COOLDOWN_DEFAULT = 30;
const MAX_ERROR_BODY = 32 * 1024;

// 仅作用于单个 Worker isolate：登录被上游 429 后按站点分别短暂跳过重复请求，
// 避免主站 1015 冷却连带拦住同一 Worker 下的 AI 站。
// reason 区分「Cloudflare 1015」与「Iwara 后端短时限流」，供前端/探测页准确提示。
const loginCooldownMap = new Map();

function getLoginCooldown(siteHost) {
  return loginCooldownMap.get(siteHost) || null;
}

function setLoginCooldown(siteHost, retryAfterSec, reason) {
  const until = Date.now() + retryAfterSec * 1000;
  const prev = loginCooldownMap.get(siteHost);
  if (!prev || until >= prev.until) {
    loginCooldownMap.set(siteHost, { until, reason });
  }
}

function resetRuntimeState() {
  loginCooldownMap.clear();
}

const AD_HOSTS = [
  'service.iwara.tv',
  'service.iwara.ai',
  'service.iwara.shop',
  'for-iwara-tools.tyamahori.com',
  'www.googletagmanager.com',
  'www.google-analytics.com',
  'analytics.google.com',
  'stats.g.doubleclick.net',
];

const RE_AD_HOSTS = [
  'service\\.iwara\\.ai',
  'service\\.iwara\\.shop',
  'for-iwara-tools\\.tyamahori\\.com',
  'www\\.googletagmanager\\.com',
  'www\\.google-analytics\\.com',
  'analytics\\.google\\.com',
  'stats\\.g\\.doubleclick\\.net',
];

const PUBLIC_REQ_HEADERS = [
  'user-agent', 'content-type',
  'range', 'if-none-match', 'if-modified-since', 'if-match',
  'if-unmodified-since', 'if-range', 'accept-language',
];
const SITE_REQ_HEADERS = PUBLIC_REQ_HEADERS.concat(
  'cookie', 'authorization',
  'x-version', 'x-captcha', 'x-requested-with', 'x-umami-cache', 'x-site',
);
const PUBLIC_RES_HEADERS = new Set([
  'content-type', 'content-length', 'content-encoding', 'content-range', 'accept-ranges',
  'cache-control', 'etag', 'last-modified', 'expires', 'vary',
]);
const TRANSFORMED_RES_HEADERS = [
  'content-length', 'content-encoding', 'content-range', 'accept-ranges',
  'etag', 'last-modified', 'expires', 'age', 'content-md5', 'digest', 'content-digest', 'repr-digest',
  'cdn-cache-control', 'cloudflare-cdn-cache-control', 'surrogate-control',
];
const FULL_RESPONSE_REQUEST_HEADERS = ['range', 'if-range', 'if-none-match', 'if-modified-since'];

const STRIP_RES_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding',
  'content-security-policy', 'content-security-policy-report-only',
  'x-frame-options', 'cross-origin-opener-policy',
  'cross-origin-embedder-policy', 'cross-origin-resource-policy',
  'alt-svc', 'alt-used', 'report-to', 'nel',
]);

const REWRITE_CT = [
  'text/html', 'application/json', 'text/json',
  'application/vnd.api+json', 'javascript', 'ecmascript',
  'text/css', 'text/x-component', 'application/manifest', 'text/plain',
];

function csv(value) {
  return String(value || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function inferSiteDomain(value) {
  const host = cleanHost(value);
  if (host === 'iwara.ai' || host.endsWith('.iwara.ai')) return 'iwara.ai';
  return 'iwara.tv';
}

function normalizeSiteHost(value, fallbackDomain = 'iwara.tv') {
  const host = cleanHost(value || ('www.' + fallbackDomain));
  if (host === 'iwara.tv' || host === 'www.iwara.tv') return 'www.iwara.tv';
  if (host === 'iwara.ai' || host === 'www.iwara.ai') return 'www.iwara.ai';
  return /^[a-z0-9.-]+$/.test(host) ? host : ('www.' + fallbackDomain);
}

// api.iwara.tv 的 /user/login 在 Cloudflare 上按站点来源分桶限流（主站桶长期被
// 全网 Worker 打到 1015，AI 站桶很空闲）。两站共用账号与 Token，因此主站代理
// 可以用 AI 站身份登录，再把拿到的 Token 用在主站。
function normalizeLoginSpoofSite(value, siteHost) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'off' || raw === 'none') return '';
  if (raw) {
    const host = normalizeSiteHost(raw);
    return host === siteHost ? '' : host;
  }
  return siteHost === 'www.iwara.tv' ? 'www.iwara.ai' : '';
}

// 登录借道时改写哪些请求头。默认不借道（改用下面的「移除 Origin/Referer」），
// 需要走 AI 站配额时设为 all 或逗号列表。
const SPOOF_HEADER_NAMES = ['x-site', 'origin', 'referer'];

function parseSpoofHeaders(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return [];
  if (raw === 'all' || raw === '1' || raw === 'full') return [...SPOOF_HEADER_NAMES];
  if (raw === 'none' || raw === '0' || raw === 'off') return [];
  const picked = raw.split(',')
    .map((s) => s.trim())
    .filter((s) => SPOOF_HEADER_NAMES.includes(s));
  return picked.length ? [...new Set(picked)] : [];
}

function parseStripHeaders(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw === 'none' || raw === '0' || raw === 'off') return [];
  if (raw === 'all' || raw === '1' || raw === 'full') return ['origin', 'referer'];
  return [...new Set(raw.split(',')
    .map((s) => s.trim())
    .filter((s) => SPOOF_HEADER_NAMES.includes(s)))];
}

// 实测：api.iwara.tv 的登录限流按 Origin/Referer 分桶，移除这两个头即可直达后端。
// 因此主站入口默认移除它们；显式开启借道（spoof）时不再默认移除，避免互相抵消。
function resolveStripHeaders(value, siteHost, spoofEnabled) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'none' || raw === '0' || raw === 'off') return [];
  if (raw === '') {
    if (spoofEnabled) return [];
    return siteHost === 'www.iwara.tv' ? ['origin', 'referer'] : [];
  }
  return parseStripHeaders(raw);
}

function parseSiteHostMap(value) {
  const map = Object.create(null);
  for (const item of String(value || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const split = item.indexOf('=');
    if (split <= 0) continue;
    const proxyHost = cleanHost(item.slice(0, split).trim());
    const upstreamHost = cleanHost(item.slice(split + 1).trim());
    if (!/^[a-z0-9.-]+$/.test(proxyHost)) continue;
    // 站点映射只允许两个官方站点，避免配置项意外变成任意回源入口。
    if (['iwara.tv', 'www.iwara.tv', 'iwara.ai', 'www.iwara.ai'].includes(upstreamHost)) {
      map[proxyHost] = normalizeSiteHost(upstreamHost);
    }
  }
  return map;
}

function getConfig(env = {}, requestUrl = null) {
  const rawUpstream = String(env.UPSTREAM_SITE || '').trim().toLowerCase();
  const rawDomain = String(env.SITE_DOMAIN || '').trim().toLowerCase();
  const primaryDomain = rawDomain === 'iwara.ai' || rawDomain === 'iwara.tv'
    ? rawDomain
    : inferSiteDomain(rawUpstream || 'www.iwara.tv');
  const defaultSiteHost = normalizeSiteHost(rawUpstream || ('www.' + primaryDomain), primaryDomain);
  const siteHostMap = parseSiteHostMap(env.SITE_HOST_MAP);
  let requestHost = '';
  if (requestUrl) {
    try { requestHost = cleanHost(new URL(requestUrl).hostname); } catch {}
  }
  const siteHost = siteHostMap[requestHost] || defaultSiteHost;
  const siteDomains = new Set(['iwara.tv']);
  if (primaryDomain === 'iwara.ai' || defaultSiteHost === 'www.iwara.ai' ||
      Object.values(siteHostMap).includes('www.iwara.ai')) {
    siteDomains.add('iwara.ai');
  }
  const extraHosts = csv(env.EXTRA_HOSTS).filter((h) => /^[a-z0-9.-]+$/.test(h));
  const userBlockHosts = csv(env.BLOCK_HOSTS).filter((h) => /^[a-z0-9.-]+$/.test(h));
  const cooldownRaw = String(env.LOGIN_COOLDOWN ?? '').trim();
  const cooldownNum = cooldownRaw === '' ? LOGIN_COOLDOWN_DEFAULT : Number(cooldownRaw);
  const loginCooldown = Number.isFinite(cooldownNum) && cooldownNum >= 0
    ? Math.min(cooldownNum, 600)
    : LOGIN_COOLDOWN_DEFAULT;
  const loginSpoofSiteRaw = normalizeLoginSpoofSite(env.LOGIN_SPOOF_SITE, siteHost);
  const loginSpoofHeadersRaw = parseSpoofHeaders(env.LOGIN_SPOOF_HEADERS);
  const loginSpoofSite = loginSpoofHeadersRaw.length ? loginSpoofSiteRaw : '';
  const loginSpoofHeaders = loginSpoofSite ? loginSpoofHeadersRaw : [];
  return {
    siteHost,
    siteDomains: [...siteDomains],
    siteHostMap,
    extraHosts,
    userBlockHosts,
    loginCooldown,
    loginSpoofSite,
    loginSpoofHeaders,
    loginStripHeaders: resolveStripHeaders(env.LOGIN_STRIP_HEADERS, siteHost, Boolean(loginSpoofSite)),
    fixFormatjs: String(env.FIX_FORMATJS_CRASH ?? '1') !== '0',
    allowAnyHost: String(env.ALLOW_ANY_HOST || '0') === '1',
    noAdBlock: String(env.NO_AD_BLOCK || '0') === '1',
    debug: String(env.DEBUG || '0') === '1',
  };
}

function cleanHost(host) {
  return String(host || '').toLowerCase().replace(/\.+$/, '').replace(/:\d+$/, '');
}

function isBlockedHost(host, config = getConfig()) {
  if (config.noAdBlock) return false;
  const h = cleanHost(host);
  const blocked = new Set(AD_HOSTS.concat(config.userBlockHosts).map(cleanHost));
  return blocked.has(h);
}

function isAllowedHost(host, config = getConfig()) {
  const raw = String(host || '').toLowerCase().replace(/\.+$/, '');
  if (!/^[a-z0-9.-]+$/.test(raw)) return false;
  const h = cleanHost(raw);
  if (!h) return false;

  // 广告域名必须能进入代理层，才能由代理返回 204；关闭广告拦截时也允许访问。
  if (AD_HOSTS.some((d) => h === d || h.endsWith('.' + d))) return true;
  if (config.userBlockHosts.some((d) => h === d || h.endsWith('.' + d))) return true;
  if (config.allowAnyHost) return true;
  if (config.siteDomains.some((d) => h === d || h.endsWith('.' + d))) return true;
  return config.extraHosts.some((d) => h === d || h.endsWith('.' + d));
}

function isTrustedHost(host, config) {
  const h = cleanHost(host);
  return h === config.siteHost || ['iwara.tv', 'iwara.ai'].some((d) => h === d || h.endsWith('.' + d));
}

function parseTargetPath(raw, config = getConfig()) {
  if (raw === PREFIX || raw.startsWith(PREFIX)) {
    const rest = raw.slice(PREFIX.length);
    const qIdx = rest.indexOf('?');
    const pathname = qIdx === -1 ? rest : rest.slice(0, qIdx);
    const search = qIdx === -1 ? '' : rest.slice(qIdx);
    const slashIdx = pathname.indexOf('/');
    const host = slashIdx === -1 ? pathname : pathname.slice(0, slashIdx);
    const path = slashIdx === -1 ? '/' : pathname.slice(slashIdx);
    if (isAllowedHost(host, config)) return { host: cleanHost(host), path: path + search };
    return null;
  }
  return { host: config.siteHost, path: raw || '/' };
}

function rewriteLocation(value, upstreamUrl, config) {
  try {
    const url = new URL(value, upstreamUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = cleanHost(url.hostname);
    const path = url.pathname + url.search + url.hash;
    if (url.port || url.username || url.password ||
        (host !== config.siteHost && !isAllowedHost(host, config))) return url.href;
    const isSite = host === config.siteHost || 'www.' + host === config.siteHost;
    if (isSite && !/^\/(?:\/|p\/|_iwara-proxy\/)/.test(path)) return path;
    return PREFIX + (isSite ? config.siteHost : host) + path;
  } catch {
    return null;
  }
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeRewriter(origin, config = getConfig()) {
  const domainAlt = config.siteDomains.map(escapeRe).join('|');
  const baseLabel = '(?:[a-zA-Z0-9-]+\\.)*(?:' + domainAlt + ')';
  const hostsSrc = '(?:' + [baseLabel].concat(
    RE_AD_HOSTS,
    config.extraHosts.map(escapeRe),
    config.userBlockHosts.map(escapeRe),
  ).join('|') + ')';
  const bareHosts = new Set();
  for (const domain of config.siteDomains) {
    bareHosts.add(domain);
    bareHosts.add('www.' + domain);
  }

  const reAbs = new RegExp(
    'https(?::|\\\\u003[aA]|\\\\x3[aA])(?:\\/\\/|\\\\\\/\\\\\\/|\\\\u002[fF]\\\\u002[fF])'
      + '(' + hostsSrc + ')(?::443)?(?![a-z0-9.@:_-])',
    'gi',
  );
  const rePct = new RegExp('https%3a%2f%2f(' + hostsSrc + ')(?:(?::|%3a)443)?(?![a-z0-9.@:_-]|%2e|%40|%3a)', 'gi');
  const reRel = new RegExp('(?<![\\w.:-])\\/\\/(' + hostsSrc + ')(?::443)?(?![a-z0-9.@:_-])', 'gi');

  const abs = (host) => {
    const h = host.toLowerCase().replace(/:443$/, '');
    if (bareHosts.has(h)) return origin || '';
    return origin ? origin + PREFIX + h : PREFIX + h;
  };

  return function rewriteText(text) {
    let result = String(text);
    result = result.replace(reAbs, (_m, host) => abs(host));
    result = result.replace(rePct, (_m, host) => {
      const replacement = abs(host);
      return replacement ? encodeURIComponent(replacement) : '';
    });
    result = result.replace(reRel, (_m, host) => abs(host));
    return result;
  };
}

function rewriteText(text, origin = null, config = getConfig()) {
  return makeRewriter(origin, config)(text);
}

function buildClientPatch(config = getConfig()) {
  const domainAlt = config.siteDomains.map(escapeRe).join('|');
  const extraClientHosts = RE_AD_HOSTS.concat(
    config.extraHosts.map(escapeRe),
    config.userBlockHosts.map(escapeRe),
  );
  const clientHostSrc = '((?:[a-z0-9-]+\\.)*(?:' + domainAlt +
    (extraClientHosts.length ? '|' + extraClientHosts.join('|') : '') + '))';
  const bareHosts = {};
  for (const domain of config.siteDomains) {
    bareHosts[domain] = 1;
    bareHosts['www.' + domain] = 1;
  }

  return [
    '(function(){',
    '"use strict";',
    'window.__iwaraProxyErrors=[];',
    'window.addEventListener("error",function(e){window.__iwaraProxyErrors.push(String(e.message||e.error)+" @ "+String(e.filename||"").slice(-70)+":"+e.lineno);});',
    'window.addEventListener("unhandledrejection",function(e){window.__iwaraProxyErrors.push("REJ: "+String(e.reason).slice(0,150)+" STACK: "+String(e.reason&&e.reason.stack||"").slice(0,400));});',
    'var HS=' + JSON.stringify(clientHostSrc) + ';',
    'var BARE=' + JSON.stringify(bareHosts) + ';',
    'var DOMALT=' + JSON.stringify(domainAlt) + ';',
    'var FAKE="http://iwara-proxy.invalid";',
    'var RX=new RegExp("^https?://"+HS+"(?::443)?(?=[/?#]|$)","i");',
    'var RX3=new RegExp("^//"+HS+"(?::443)?(?=[/?#]|$)","i");',
    'var RX2=/^http:\\/\\/iwara-proxy\\.invalid(?=[\\/?#:]|$)/;',
    'function fix(u){',
    ' try{',
    '  if(u&&typeof u==="object"&&typeof u.href==="string")u=u.href;',
    '  if(typeof u!=="string"||!u)return u;',
    '  if(u.charAt(0)==="/"&&u.charAt(1)==="/"){',
    '   var m3=RX3.exec(u);',
    '   if(m3){var h3=m3[1].toLowerCase(),r3=u.slice(m3[0].length);',
    '    if(BARE[h3])return r3||"/";',
    '    return "/p/"+h3+r3;}',
    '   return u;}',
    '  if(u.charAt(0)==="/"&&u.charAt(1)!=="/")return u;',
    '  if(RX2.test(u))return u.slice(FAKE.length)||"/";',
    '  var m=RX.exec(u);',
    '  if(!m)return u;',
    '  var h=m[1].toLowerCase(),rest=u.slice(m[0].length);',
    '  if(BARE[h])return rest||"/";',
    '  return "/p/"+h+rest;',
    ' }catch(e){return u;}',
    '}',
    'function apiUrl(u){return typeof u==="string"&&(/\\/p\\/api\\.[^\\/]+\\//i.test(u)||/^(?:https?:)?\\/\\/api\\.[^\\/]+\\//i.test(u));}',
    'function loginUrl(u){return apiUrl(u)&&/\\/user\\/login(?:[?#]|$)/i.test(u);}',
    'function toast(msg,href,label){',
    ' try{',
    '  var old=document.getElementById("iwara-proxy-toast");',
    '  if(old&&old.parentNode)old.parentNode.removeChild(old);',
    '  var d=document.createElement("div");d.id="iwara-proxy-toast";d.title="点击关闭";',
    '  d.style.cssText="position:fixed;z-index:2147483647;left:50%;top:16px;transform:translateX(-50%);max-width:min(92vw,560px);padding:10px 16px;border-radius:10px;background:rgba(24,24,27,.96);border:1px solid rgba(251,191,36,.55);color:#fff;font:13px/1.6 system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);text-align:center;cursor:pointer";',
    '  d.onclick=function(e){if(e&&e.target&&e.target.tagName==="A")return;if(d.parentNode)d.parentNode.removeChild(d);};',
    '  d.appendChild(document.createTextNode(msg));',
    '  if(href){var a=document.createElement("a");a.href=href;a.textContent=label||href;',
    '   a.style.cssText="display:inline-block;margin-left:8px;color:#7dd3fc;font-weight:600;text-decoration:underline";d.appendChild(a);}',
    '  (document.body||document.documentElement).appendChild(d);',
    '  setTimeout(function(){d.style.transition="opacity .3s";d.style.opacity="0";',
    '   setTimeout(function(){if(d.parentNode)d.parentNode.removeChild(d);},320);},9000);',
    ' }catch(e){}',
    '}',
    'function notifyLogin(res,url,code){',
    '  var st=res.status;',
    '  if(loginUrl(url)&&st>=400){',
    '   var ra=res.headers.get("retry-after");',
    '   if(code==="rate_limited"){',
    '    toast(ra?("登录被 Iwara 上游限流（Cloudflare 1015，约 "+ra+" 秒后可重试），建议改用 Token 登录。"):"登录被 Iwara 上游限流（Cloudflare 1015），密码登录暂时不可用。","/_iwara-proxy/login","去导入 Token");',
    '   }else if(st===429){',
    '    toast(ra?("登录请求过于频繁，请等约 "+ra+" 秒再试。"):"登录请求过于频繁，请稍后重试。");',
    '   }else if(code==="upstream_blocked"){',
    '    toast("登录被 Iwara 上游拦截或触发人机验证（HTTP "+st+"），建议改用 Token 登录。","/_iwara-proxy/login","去导入 Token");',
    '   }else if(st>=500||st===403||code){',
    '    toast("登录请求失败（HTTP "+st+"），请稍后重试或改用 Token 登录。","/_iwara-proxy/login","去导入 Token");',
    '   }',
    '  }',
    '}',
    'function normRes(res,u){',
    ' try{',
    '  var url=u||(res&&res.url)||"";',
    '  if(!res||!apiUrl(url))return res;',
    '  var st=res.status,ct=(res.headers.get("content-type")||"").toLowerCase();',
    '  var proxyErr=res.headers.get("x-iwara-proxy-error")||"";',
    '  if(st>=400&&ct.indexOf("json")<0){',
    '   return res.text().catch(function(){return "";}).then(function(t){',
    '    var cf=res.headers.get("cf-mitigated")==="challenge";',
    '    var limited=/error code:\\s*1015\\b/i.test(t);',
    '    var code=proxyErr||(cf?"upstream_blocked":limited?"rate_limited":st===429?"too_many_requests":"upstream_error");',
    '    var msgId=(st===429||limited)?"errors.tooManyRequests":"errors.serverError";',
    '    var h=new Headers(res.headers);',
    '    h.set("content-type","application/json; charset=utf-8");h.set("x-iwara-proxy-error",code);',
    '    h.delete("content-encoding");h.delete("content-length");',
    '    var normalized=new Response(JSON.stringify({message:msgId,code:code,upstreamStatus:st}),',
    '     {status:cf?503:limited?429:st,headers:h});',
    '    notifyLogin(normalized,url,code);',
    '    return normalized;',
    '   }).catch(function(){return res;});',
    '  }',
    '  notifyLogin(res,url,proxyErr);',
    ' }catch(e){}',
    ' return res;',
    '}',
    'try{var of=window.fetch;if(of)window.fetch=function(input,init){',
    ' var u="";',
    ' try{',
    '  if(typeof input==="string"){input=fix(input);u=input;}',
    '  else if(input&&typeof input.href==="string"){input=fix(input.href);u=input;}',
    '  else if(input&&typeof input.url==="string"){',
    '   var fu=fix(input.url);u=fu;',
    '   if(fu!==input.url&&typeof Request==="function"){try{input=new Request(fu,input);}catch(e){}}',
    '  }',
    ' }catch(e){}',
    ' var p=of.call(this,input,init);',
    ' if(p&&typeof p.then==="function")return p.then(function(r){return normRes(r,u||(r&&r.url)||"");},function(err){',
    '  if(loginUrl(u))toast("登录请求失败（网络异常），请稍后重试或改用 Token 登录。","/_iwara-proxy/login","去导入 Token");',
    '  throw err;',
    ' });',
    ' return p;',
    '};}catch(e){}',
    'var tokenBtnMounted=false;',
    'function mountTokenBtn(){',
    ' try{',
    '  var onLogin=/^\\/login\\/?$/i.test(location.pathname);',
    '  var existing=document.getElementById("iwara-proxy-token-btn");',
    '  if(!onLogin){',
    '   if(existing&&existing.parentNode)existing.parentNode.removeChild(existing);',
    '   tokenBtnMounted=false;return;',
    '  }',
    '  var btn=null;',
    '  var forms=document.querySelectorAll(".page-login form, form");',
    '  for(var i=0;i<forms.length;i++){',
    '   var f=forms[i];',
    '   if(f.classList&&f.classList.contains("header__search"))continue;',
    '   if(f.querySelector&&f.querySelector("input[type=\\"password\\"]")){btn=f.querySelector("button[type=\\"submit\\"]");if(btn)break;}',
    '  }',
    '  if(!btn||!btn.parentNode)return;',
    '  if(existing&&existing.parentNode===btn.parentNode&&btn.nextElementSibling===existing){tokenBtnMounted=true;return;}',
    '  if(existing&&existing.parentNode)existing.parentNode.removeChild(existing);',
    '  var tb=document.createElement("button");tb.id="iwara-proxy-token-btn";tb.type="button";',
    '  tb.className="button mt-4 ml-2 button--ghost button--primary";',
    '  tb.textContent="Token 登录";',
    '  tb.title="密码登录被限流时，改用官方站 Token 登录";',
    '  tb.style.cssText="margin-left:10px;padding:8.6px 12px";',
    '  tb.onclick=function(){location.href="/_iwara-proxy/login";};',
    '  btn.insertAdjacentElement("afterend",tb);',
    '  tokenBtnMounted=true;',
    ' }catch(e){}',
    '}',
    'try{',
    ' mountTokenBtn();',
    ' document.addEventListener("DOMContentLoaded",mountTokenBtn);',
    ' window.addEventListener("popstate",mountTokenBtn);',
    '}catch(e){}',
    'try{var oo=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(){',
    '  var a=[].slice.call(arguments);if(typeof a[1]==="string")a[1]=fix(a[1]);',
    '  return oo.apply(this,a);};}catch(e){}',
    'try{var os=Element.prototype.setAttribute;Element.prototype.setAttribute=function(n,v){',
    '  if(typeof v==="string"&&/^(src|href|poster|action|data)$/i.test(n))v=fix(v);',
    '  return os.call(this,n,v);};}catch(e){}',
    '[["HTMLImageElement","src"],["HTMLSourceElement","src"],["HTMLIFrameElement","src"],',
    ' ["HTMLScriptElement","src"],["HTMLTrackElement","src"],["HTMLMediaElement","src"],',
    ' ["HTMLMediaElement","poster"],["HTMLAnchorElement","href"],["HTMLLinkElement","href"],',
    ' ["HTMLFormElement","action"]].forEach(function(p){try{',
    '  var C=window[p[0]];if(!C)return;',
    '  var d=Object.getOwnPropertyDescriptor(C.prototype,p[1]);',
    '  if(d&&d.set&&d.configurable)Object.defineProperty(C.prototype,p[1],{',
    '    configurable:true,enumerable:d.enumerable,get:d.get,',
    '    set:function(v){return d.set.call(this,fix(v));}});',
    ' }catch(e){}});',
    'try{window.URL=(function(PU){return class extends PU{constructor(u,b){try{',
    '  if(typeof b==="string"&&b.charAt(0)==="/"){',
    '    var m=new RegExp("^\\\\/p\\\\/((?:[a-z0-9-]+\\\\.)*(?:"+DOMALT+"))(?:\\\\/.*)?$","i").exec(b);',
    '    if(m){if(typeof u==="string"&&u.charAt(0)==="/")u=FAKE+u;b=FAKE+"/p/"+m[1]+"/";}',
    '  }',
    '}catch(e){}super(u,b);}};})(URL);}catch(e){}',
    'try{',
    'var revealed=new WeakSet();',
    'function revealBtn(b){try{if(!revealed.has(b)){revealed.add(b);b.click();}}catch(e){}}',
    'function scanReveal(root){try{',
    '  var bs=(root.querySelectorAll?root.querySelectorAll(".markdown__image button"):[]);',
    '  for(var i=0;i<bs.length;i++)revealBtn(bs[i]);',
    '}catch(e){}}',
    'scanReveal(document);',
    'new MutationObserver(function(muts){',
    '  var onLogin=/^\\/login\\/?$/i.test(location.pathname);',
    '  if(onLogin||tokenBtnMounted)mountTokenBtn();',
    '  for(var i=0;i<muts.length;i++){',
    '  var add=muts[i].addedNodes;',
    '  for(var j=0;j<add.length;j++){var n=add[j];',
    '   if(n.nodeType!==1)continue;',
    '   if(n.matches&&n.matches(".markdown__image button"))revealBtn(n);',
    '   else if(n.querySelectorAll)scanReveal(n);',
    '  }}}).observe(document.documentElement,{childList:true,subtree:true});',
    '}catch(e){}',
    '})();',
  ].join('\n');
}

function injectPatch(html, config = getConfig()) {
  const adblockCss = config.noAdBlock ? '' :
    '<style data-iwara-proxy-adblock>.contentBlock{display:none!important}</style>';
  const tag = adblockCss + '<script data-iwara-proxy="1">' + buildClientPatch(config) + '</script>';
  const match = /<head\b[^>]*>/i.exec(html);
  if (match) return html.slice(0, match.index + match[0].length) + tag + html.slice(match.index + match[0].length);
  return tag + html;
}

function mapOurUrl(value, config, siteHost = config.siteHost) {
  if (!value) return null;
  try {
    const url = new URL(value);
    const path = url.pathname + url.search;
    if (url.pathname.startsWith(PREFIX)) {
      const target = parseTargetPath(path, config);
      if (target) return 'https://' + target.host + target.path;
    }
    return 'https://' + siteHost + path;
  } catch {
    return null;
  }
}

function upstreamHeaders(request, config, spoofSiteHost, spoofHeaders, stripHeaders, trusted = true) {
  const headers = new Headers();
  for (const name of trusted ? SITE_REQ_HEADERS : PUBLIC_REQ_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (!trusted) return headers;

  // 登录请求可临时以另一个站点的身份发出（两站共用账号），用于绕开
  // Cloudflare 按来源头分桶的登录限流；其余请求始终使用当前入口站点。
  // spoofHeaders 控制改写哪些头，默认只改 X-Site；stripHeaders 可移除指定头。
  const siteHost = spoofSiteHost || config.siteHost;
  const spoofSet = spoofSiteHost ? new Set(spoofHeaders || ['x-site']) : null;

  const refererSite = spoofSet && spoofSet.has('referer') ? siteHost : config.siteHost;
  const referer = mapOurUrl(request.headers.get('referer'), config, refererSite);
  if (referer) headers.set('referer', referer);

  if (spoofSet && spoofSet.has('origin')) {
    headers.set('origin', 'https://' + siteHost);
  } else if (request.headers.has('origin')) {
    headers.set('origin', 'https://' + config.siteHost);
  }

  if (spoofSet && spoofSet.has('x-site')) {
    headers.set('x-site', siteHost);
  } else if (request.headers.has('x-site')) {
    headers.set('x-site', config.siteHost);
  }

  for (const name of stripHeaders || []) headers.delete(name);

  return headers;
}

function isRewritableCt(contentType) {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  return ct.endsWith('+json') || REWRITE_CT.some((token) => ct.includes(token));
}

// Iwara 前端用 react-intl 渲染文案；某些代码路径会传入空 id，
// 触发 @formatjs/intl 的 invariant 并让整个 React 树被错误边界接管
// （表现为官网的 Crash 页）。这里只把这一条断言改成“返回空字符串”，
// 其余逻辑保持原样，避免代理站因为上游文案 bug 直接白屏。
const FORMATJS_ID_MARKER = '[@formatjs/intl] An `id` must be provided';
const FORMATJS_ID_RE = /var ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\.id,([A-Za-z_$][\w$]*)=\2\.defaultMessage;\(0,([A-Za-z_$][\w$]*)\.kG\)\(!!\1,"\[@formatjs\/intl\] An `id` must be provided[\s\S]{0,900}?autofix this issue"\);/;

function patchFormatjsCrash(text) {
  if (!text || !text.includes(FORMATJS_ID_MARKER)) return text;
  try {
    return text.replace(FORMATJS_ID_RE, (_m, idVar, descVar, dmVar) =>
      'var ' + idVar + '=' + descVar + '.id,' + dmVar + '=' + descVar + '.defaultMessage;' +
      'if(!' + idVar + '){try{if(!window.__iwaraFmtWarned){window.__iwaraFmtWarned=1;' +
      'console.warn("[iwara-proxy] formatMessage without id @ "+location.pathname,' + descVar + ');}}catch(e){}return"";}');
  } catch {
    return text;
  }
}

function isApiTarget(target) {
  return /^api\./i.test(target.host);
}

function isLoginTarget(target) {
  return isApiTarget(target) && target.path.split('?')[0] === LOGIN_API_PATH;
}

function isJsonCt(contentType) {
  return /json/i.test(String(contentType || ''));
}

const ERROR_TEXT = {
  rate_limited: '请求被 Iwara 上游限流（Cloudflare 1015），请稍后重试。',
  login_cooldown: '登录请求过于频繁，请稍后再试。',
  too_many_requests: '请求过于频繁，请稍后再试。',
  upstream_blocked: 'Iwara 上游对该请求返回了人机验证或拦截，Worker 无法自动通过，请稍后再试。',
  upstream_error: 'Iwara 上游返回了错误响应，请稍后再试。',
};

const ERROR_MESSAGE_ID = {
  rate_limited: 'errors.tooManyRequests',
  login_cooldown: 'errors.tooManyRequests',
  too_many_requests: 'errors.tooManyRequests',
  upstream_blocked: 'errors.serverError',
  upstream_error: 'errors.serverError',
};

// API 请求失败时必须返回 JSON：Iwara 前端会直接 res.json()，
// 透传上游的纯文本（error code: 1015）或验证页 HTML 只会得到 SyntaxError。
// 同时补上 Iwara 内置的 message i18n key，避免前端 <FormattedMessage id={data.message}> 渲染为空或崩溃。
function jsonErrorResponse(clientStatus, code, meta = {}) {
  const payload = {
    message: ERROR_MESSAGE_ID[code] || 'errors.serverError',
    error: ERROR_TEXT[code] || ERROR_TEXT.upstream_error,
    code,
    upstreamStatus: meta.upstreamStatus === undefined ? clientStatus : meta.upstreamStatus,
  };
  if (meta.retryAfter != null) payload.retryAfter = meta.retryAfter;
  if (meta.detail) payload.detail = String(meta.detail).slice(0, 200);

  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-iwara-proxy-error': code,
  });
  if (meta.retryAfter != null) headers.set('retry-after', String(meta.retryAfter));
  if (meta.contentRange) headers.set('content-range', meta.contentRange);
  return new Response(meta.headOnly ? null : JSON.stringify(payload), { status: clientStatus, headers });
}

async function readTextLimited(response, limit) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let remaining = limit;
  try {
    while (remaining > 0) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.byteLength;
    }
  } catch {
    // 保留出错前已经读到的诊断内容。
  } finally {
    if (remaining <= 0) reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return text;
}

function parseRetryAfter(value) {
  if (!value) return null;
  const raw = value.trim();
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isSafeInteger(seconds * 1000) ? seconds : null;
  }
  if (!/^[a-z]{3}/i.test(raw)) return null;
  const time = Date.parse(raw);
  return Number.isFinite(time) ? Math.max(0, Math.ceil((time - Date.now()) / 1000)) : null;
}

function loginRetryAfter(upstream, config, reason, retryAfterHint = null) {
  const retryAfter = parseRetryAfter(upstream.headers.get('retry-after')) ?? retryAfterHint ?? config.loginCooldown;
  if (config.loginCooldown > 0 && retryAfter > 0) {
    setLoginCooldown(config.siteHost, retryAfter, reason);
  }
  return retryAfter;
}

function cloudflare1015Response(upstream, config, loginRequest, { detail, retryAfterHint = null } = {}) {
  const retryAfter = loginRequest
    ? loginRetryAfter(upstream, config, 'rate_limited', retryAfterHint)
    : parseRetryAfter(upstream.headers.get('retry-after')) ?? retryAfterHint;
  return jsonErrorResponse(429, 'rate_limited', { upstreamStatus: upstream.status, retryAfter, detail });
}

async function readCloudflare1015(upstream) {
  try {
    const text = await readTextLimited(upstream.clone(), MAX_ERROR_BODY);
    const error = JSON.parse(text);
    // 兼容只包含错误码的响应，同时尊重显式的来源标记。
    if (error?.error_code === 1015 && (error.cloudflare_error === undefined || error.cloudflare_error === true)) {
      return error;
    }
  } catch {
    // 无法识别的 JSON 继续按上游响应处理。
  }
  return null;
}

async function apiFailureResponse(upstream, config, loginRequest, headOnly, challenge) {
  const status = upstream.status;
  if (challenge) {
    upstream.body?.cancel().catch(() => {});
    return jsonErrorResponse(503, 'upstream_blocked', {
      upstreamStatus: status, headOnly, retryAfter: parseRetryAfter(upstream.headers.get('retry-after')),
    });
  }
  const text = headOnly ? '' : await readTextLimited(upstream, MAX_ERROR_BODY);
  const detail = /(?:^\s*<|<html|<!doctype)/i.test(text) ? '' : text;
  if (/error code:\s*1015\b/i.test(text)) {
    return cloudflare1015Response(upstream, config, loginRequest, { detail });
  }
  const code = status === 429 ? 'too_many_requests' : 'upstream_error';
  const retryAfter = loginRequest && status === 429
    ? loginRetryAfter(upstream, config, 'login_cooldown')
    : parseRetryAfter(upstream.headers.get('retry-after'));
  const contentRange = status === 416 ? upstream.headers.get('content-range') : null;
  return jsonErrorResponse(status, code, { upstreamStatus: status, retryAfter, detail, headOnly, contentRange });
}

function loginCooldownResponse(config) {
  if (!config.loginCooldown) return null;
  const entry = getLoginCooldown(config.siteHost);
  if (!entry) return null;
  const remain = entry.until - Date.now();
  if (remain <= 0) {
    loginCooldownMap.delete(config.siteHost);
    return null;
  }
  return jsonErrorResponse(429, entry.reason === 'login_cooldown' ? 'login_cooldown' : 'rate_limited', {
    upstreamStatus: 429,
    retryAfter: Math.max(1, Math.ceil(remain / 1000)),
  });
}

function loginPageHtml(config = getConfig()) {
  const labelOf = (name) => ({ 'x-site': 'X-Site', origin: 'Origin', referer: 'Referer' })[name] || name;
  const spoof = config.loginSpoofSite;
  const spoofLabels = (config.loginSpoofHeaders || []).map(labelOf);
  const stripLabels = (config.loginStripHeaders || []).map(labelOf);
  const actions = [];
  if (spoof) actions.push('把 ' + spoofLabels.join(' / ') + ' 改写为 ' + spoof);
  if (stripLabels.length) actions.push('移除 ' + stripLabels.join(' / '));
  const configSummary = actions.length ? actions.join('，并') : '未启用登录优化';
  const spoofNote = actions.length
    ? '<p class="hint">当前 Worker 会在登录请求中' + htmlEscape(configSummary) +
      '，以避开主站的登录限流（两站共用账号与 Token）。</p>'
    : '';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Iwara 登录 / 导入令牌</title>
<style>
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#f5f6f8;color:#1f2328;font:14px/1.65 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.card{width:100%;max-width:580px;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:24px 26px;box-shadow:0 10px 30px rgba(15,23,42,.06)}
h1{margin:0 0 6px;font-size:18px}
p{margin:8px 0}
ol{margin:8px 0 16px;padding-left:20px}
li{margin:4px 0}
code{background:#f1f3f5;border-radius:5px;padding:1px 5px;font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
input{width:100%;padding:10px 12px;border:1px solid #d0d7de;border-radius:9px;font:13px/1.4 ui-monospace,Consolas,monospace;background:#fff;color:#1f2328}
input:focus{outline:2px solid #bfdbfe;border-color:#60a5fa}
.row{display:flex;gap:10px;margin-top:14px;flex-wrap:wrap}
button{border:0;border-radius:9px;padding:10px 16px;font-size:14px;cursor:pointer}
button:disabled{opacity:.55;cursor:default}
#save{background:#2563eb;color:#fff}
#save:hover{background:#1d4ed8}
#probe{background:#ecfdf5;color:#047857}
#clear{background:#f1f3f5;color:#374151}
#msg{min-height:22px;margin-top:10px;font-size:13px;color:#b45309}
.hint{margin-top:12px;padding:10px 12px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:9px;font-size:12.5px;color:#1e40af}
.note{margin-top:12px;padding:10px 12px;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:9px;font-size:12.5px;color:#475569}
.ver{margin-top:10px;font-size:11.5px;color:#94a3b8;text-align:center}
</style></head>
<body><div class="card">
<h1>Iwara 登录 / 导入令牌</h1>
<p>先在站内用账号密码登录；如果仍被 Cloudflare 限流（1015），再改为导入官方站已有的 Token。</p>
${spoofNote}
<ol>
<li>在能正常登录的 <b>www.iwara.tv</b> 或 <b>www.iwara.ai</b> 完成登录。</li>
<li>按 F12 → Console，执行 <code>localStorage.getItem("token")</code>。</li>
<li>复制返回的整段字符串（形如 <code>xxx.yyy.zzz</code>）粘贴到下面。</li>
</ol>
<input id="token" autocomplete="off" spellcheck="false" placeholder="粘贴 token">
<div class="row"><button id="save">保存并返回首页</button><button id="probe">检测登录通道</button><button id="clear">清除本地登录</button></div>
<div id="msg"></div>
<div class="note">保存时 Token 写入当前代理域名的 localStorage。登录后的认证请求会经此 Worker 转发至可信上游。Token 与账号等价，请勿分享。</div>
<div class="ver">Worker v${WORKER_VERSION} · ${htmlEscape(configSummary)}</div>
</div>
<script>
(function(){
  var input=document.getElementById('token'),msg=document.getElementById('msg');
  try{if(localStorage.getItem('token'))input.placeholder='已存在 Token，粘贴新的以覆盖';}catch(e){}
  document.getElementById('save').onclick=function(){
    var v=String(input.value||'').trim().replace(/^Bearer\\s+/i,'');
    if(!v){msg.textContent='请先粘贴 token';return;}
    if(!/^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$/.test(v)){msg.textContent='这看起来不是 JWT（应为三段 x.y.z），请确认复制完整';return;}
    try{localStorage.setItem('token',v);}catch(e){msg.textContent='写入 localStorage 失败：'+e;return;}
    msg.textContent='已保存，正在返回首页…';
    location.href='/';
  };
  document.getElementById('probe').onclick=function(){
    var btn=this;btn.disabled=true;msg.textContent='检测中…（不会使用你的账号）';
    fetch('/p/api.iwara.tv/user/login',{method:'POST',headers:{'content-type':'application/json','x-site':location.hostname},
      body:JSON.stringify({email:'probe@example.invalid',password:'proxy-probe'})})
      .then(function(r){return r.json().catch(function(){return null;}).then(function(d){return {r:r,d:d};});})
      .then(function(x){
        var r=x.r,d=x.d||{};
        if(d.message==='errors.invalidLogin'||d.message==='errors.incorrectPassword'){
          msg.textContent='登录通道正常：请求已到达 Iwara 后端（返回预期的账号或密码错误）。如紧接着登录触发后端短时限流，等约 30 秒再试即可。';
        }else if(r.status===429){
          if(d.code==='rate_limited'){
            msg.textContent='Cloudflare 1015 仍在拦截'+(d.retryAfter?('，约 '+d.retryAfter+' 秒后解封'):'')+'。';
          }else{
            var wait=d.retryAfter||r.headers.get('retry-after');
            msg.textContent='登录请求过于频繁。'+(wait?('请等约 '+wait+' 秒再试。'):'请稍后重试。');
          }
        }else{
          msg.textContent='返回 HTTP '+r.status+'：'+String(JSON.stringify(d)).slice(0,160);
        }
      })
      .catch(function(e){msg.textContent='检测失败：'+e;})
      .then(function(){btn.disabled=false;});
  };
  document.getElementById('clear').onclick=function(){
    try{localStorage.removeItem('token');localStorage.removeItem('access_token');localStorage.removeItem('accessToken');}catch(e){}
    msg.textContent='已清除本地 Token';
  };
})();
</script>
</body></html>`;
}

function fixCookie(cookie) {
  // 删除上游 Domain，令浏览器将 Cookie 保存到反代域名；HTTPS 下保留 Secure。
  return String(cookie).replace(/;\s*domain=[^;]*/gi, '');
}

function splitSetCookie(headers) {
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  if (typeof headers.getAll === 'function') {
    try { return headers.getAll('set-cookie'); } catch {}
  }
  const raw = headers.get('set-cookie');
  if (!raw) return [];
  // 兼容不提供 getSetCookie() 的运行时；Expires 日期中的逗号不会匹配此规则。
  return raw.split(/,(?=\s*[^;,=\s]+=[^;,]*)/g);
}

function appendCookies(sourceHeaders, targetHeaders) {
  for (const cookie of splitSetCookie(sourceHeaders)) {
    targetHeaders.append('set-cookie', fixCookie(cookie));
  }
}

function normalResponseHeaders(upstream, upstreamUrl, config, contentType, trusted) {
  const headers = new Headers();
  for (const [name, value] of upstream.headers) {
    const key = name.toLowerCase();
    if (STRIP_RES_HEADERS.has(key) || key === 'set-cookie' || key === 'location' || key === 'link') continue;
    if (trusted || PUBLIC_RES_HEADERS.has(key)) headers.set(name, value);
  }

  const rawLocation = upstream.headers.get('location');
  const location = rawLocation && rewriteLocation(rawLocation, upstreamUrl, config);
  if (location) headers.set('location', location);
  if (trusted) {
    appendCookies(upstream.headers, headers);
    const link = upstream.headers.get('link');
    if (link) headers.set('link', rewriteText(link, null, config));
  } else {
    headers.set('content-security-policy', "sandbox; default-src 'none'");
    headers.set('x-content-type-options', 'nosniff');
    const mime = contentType.split(';')[0].trim();
    if (!/^(?:image|video|audio|font)\//.test(mime) &&
        !/^(?:application\/(?:json|dash\+xml|(?:vnd\.apple\.|x-)mpegurl|font-woff|vnd\.ms-fontobject)|text\/(?:plain|vtt)|multipart\/byteranges)$/.test(mime)) {
      headers.set('content-type', 'application/octet-stream');
      headers.set('content-disposition', 'attachment');
    }
  }
  return headers;
}

function challengeResponse(upstream, headOnly) {
  // 不改写 CF challenge 页面及其 CSP/脚本资源；仅移除 Domain 以便浏览器保存 Cookie。
  const headers = new Headers(upstream.headers);
  headers.delete('set-cookie');
  appendCookies(upstream.headers, headers);
  const status = upstream.status;
  const body = headOnly || status === 204 || status === 205 || status === 304 ? null : upstream.body;
  return new Response(body, { status, headers });
}

function isChallengeResponse(response) {
  return String(response.headers.get('cf-mitigated') || '').toLowerCase() === 'challenge';
}

function htmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

function errorPage(error) {
  return '<!doctype html><meta charset="utf-8"><title>Iwara Worker Proxy Error</title>' +
    '<body style="font-family:sans-serif;background:#111;color:#ddd;padding:2rem">' +
    '<h2>Iwara Worker 访问上游失败</h2><pre style="white-space:pre-wrap">' + htmlEscape(error) +
    '</pre><p>请检查 Worker 出站请求及上游可访问性。Worker fetch 无法配置本地 HTTP CONNECT 代理或 curl TLS 指纹。</p></body>';
}

function log(config, ...args) {
  if (config.debug) console.log('[iwara-worker]', ...args);
}

async function handleRequest(request, env = {}) {
  const incomingUrl = new URL(request.url);
  const config = getConfig(env, request.url);

  // 本地自检：确认当前部署的版本与生效的登录配置（不含任何凭据）。
  if (incomingUrl.pathname === LOCAL_VERSION_PATH || incomingUrl.pathname === LOCAL_VERSION_PATH + '/') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    const body = JSON.stringify({
      version: WORKER_VERSION,
      siteHost: config.siteHost,
      loginSpoofSite: config.loginSpoofSite,
      loginSpoofHeaders: config.loginSpoofHeaders,
      loginStripHeaders: config.loginStripHeaders,
      loginCooldown: config.loginCooldown,
      fixFormatjs: config.fixFormatjs,
    }, null, 2);
    return new Response(request.method === 'HEAD' ? null : body, {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  // 本地页面：密码登录被上游限流时，可在这里导入官方站的 token。
  if (incomingUrl.pathname === LOCAL_LOGIN_PATH || incomingUrl.pathname === LOCAL_LOGIN_PATH + '/') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    return new Response(request.method === 'HEAD' ? null : loginPageHtml(config), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  const target = parseTargetPath(incomingUrl.pathname + incomingUrl.search, config);

  if (!target) {
    return new Response('<h1>403</h1><p>Host 不在白名单内。可通过 EXTRA_HOSTS 添加额外域名。</p>', {
      status: 403,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  if (isBlockedHost(target.host, config)) {
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }

  const trusted = isTrustedHost(target.host, config);
  const apiRequest = trusted && isApiTarget(target);
  const loginRequest = apiRequest && request.method === 'POST' && isLoginTarget(target);
  const headOnly = request.method === 'HEAD';
  if (loginRequest) {
    const cooling = loginCooldownResponse(config);
    if (cooling) {
      const entry = getLoginCooldown(config.siteHost);
      log(config, 'LOGIN COOLDOWN', config.siteHost, entry ? Math.ceil((entry.until - Date.now()) / 1000) + 's' : '');
      return cooling;
    }
  }

  const targetPath = target.path.split('?')[0];
  if (trusted && request.method === 'GET' && targetPath === '/service-worker.js') {
    const body = '// service worker disabled by iwara reverse proxy\n' +
      'self.addEventListener("install",function(e){self.skipWaiting()});\n';
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }

  const upstreamUrl = 'https://' + target.host + target.path;
  const loginSpoof = loginRequest ? config.loginSpoofSite : '';
  const loginStrip = loginRequest ? config.loginStripHeaders : null;
  const init = {
    method: request.method,
    headers: upstreamHeaders(request, config, loginSpoof || undefined, config.loginSpoofHeaders, loginStrip || undefined, trusted),
    redirect: 'manual',
    cache: 'no-store',
    signal: request.signal,
  };
  if (request.method !== 'GET' && !headOnly) init.body = request.body;

  let upstream;
  try {
    upstream = await fetch(upstreamUrl, init);
    const contentType = upstream.headers.get('content-type') || '';
    // 请求完整的文本表示。缺少类型的 304 也可能对应浏览器缓存的旧补丁。
    const partialText = upstream.status === 206 && isRewritableCt(contentType) && init.headers.has('range');
    const staleText = upstream.status === 304 &&
      (isRewritableCt(contentType) || (!contentType && !init.headers.has('range'))) &&
      (init.headers.has('if-none-match') || init.headers.has('if-modified-since'));
    if (trusted && (request.method === 'GET' || headOnly) && (partialText || staleText)) {
      const original = upstream;
      original.body?.cancel().catch(() => {});
      const headers = new Headers(init.headers);
      for (const name of FULL_RESPONSE_REQUEST_HEADERS) headers.delete(name);
      upstream = await fetch(upstreamUrl, { ...init, headers });
      const fullType = upstream.headers.get('content-type') || '';
      if (staleText && !contentType && upstream.status === 200 && fullType && !isRewritableCt(fullType)) {
        upstream.body?.cancel().catch(() => {});
        upstream = original;
      }
    }
  } catch (error) {
    log(config, 'UPSTREAM ERROR', request.method, incomingUrl.pathname, String(error));
    if (apiRequest) {
      return jsonErrorResponse(502, 'upstream_error', {
        detail: error && error.message ? error.message : String(error),
        headOnly,
      });
    }
    return new Response(headOnly ? null : errorPage(error && error.message ? error.message : error), {
      status: 502,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  const contentType = String(upstream.headers.get('content-type') || '').toLowerCase();
  const status = upstream.status;

  if (trusted && isChallengeResponse(upstream)) {
    log(config, 'CF CHALLENGE', status, target.host + target.path);
    // API 调用拿到验证页 HTML 时前端只会得到 SyntaxError，统一转成 JSON。
    if (apiRequest) return apiFailureResponse(upstream, config, loginRequest, headOnly, true);
    return challengeResponse(upstream, headOnly);
  }

  // 429 / 1015 等纯文本错误同样不能让前端去 JSON.parse。
  if (apiRequest && status >= 400 && !isJsonCt(contentType)) {
    log(config, 'API ERROR', status, target.host + target.path);
    return apiFailureResponse(upstream, config, loginRequest, headOnly, false);
  }

  if (apiRequest && status === 429 && !headOnly && isJsonCt(contentType)) {
    const cloudflareError = await readCloudflare1015(upstream);
    if (cloudflareError) {
      upstream.body?.cancel().catch(() => {});
      const retryAfterHint = typeof cloudflareError.retry_after === 'number'
        ? parseRetryAfter(String(cloudflareError.retry_after))
        : null;
      return cloudflare1015Response(upstream, config, loginRequest, { retryAfterHint });
    }
  }

  const headers = normalResponseHeaders(upstream, upstreamUrl, config, contentType, trusted);
  if (loginRequest && status === 429) {
    headers.set('retry-after', String(loginRetryAfter(upstream, config, 'login_cooldown')));
  }

  const canHaveBody = !headOnly && status !== 204 && status !== 205 && status !== 304;
  const rewritableText = trusted && (canHaveBody || headOnly) && request.method !== 'OPTIONS' &&
    status !== 206 && status !== 304 && status !== 416 && isRewritableCt(contentType);
  if (rewritableText) {
    for (const name of TRANSFORMED_RES_HEADERS) headers.delete(name);
    headers.set('cache-control', 'no-store');
  }

  if (!canHaveBody || !rewritableText) {
    const body = canHaveBody ? upstream.body : null;
    log(config, request.method, incomingUrl.pathname, '->', target.host + target.path, status);
    return new Response(body, { status, headers });
  }

  let text;
  try {
    text = await upstream.text();
  } catch (error) {
    log(config, 'BODY READ ERROR', String(error));
    if (apiRequest) return jsonErrorResponse(502, 'upstream_error');
    return new Response(errorPage('读取上游响应失败：' + (error && error.message ? error.message : error)), {
      status: 502,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  try {
    const origin = /json|x-component|text\/plain/i.test(contentType) ? incomingUrl.origin : null;
    text = makeRewriter(origin, config)(text);
  } catch (error) {
    log(config, 'REWRITE ERROR', String(error));
  }

  if (config.fixFormatjs && /javascript|ecmascript/i.test(contentType) && text.includes(FORMATJS_ID_MARKER)) {
    const patched = patchFormatjsCrash(text);
    if (patched !== text) {
      text = patched;
      log(config, 'FORMATJS GUARD', target.host + target.path);
    } else {
      log(config, 'FORMATJS PATTERN MISS', target.host + target.path);
    }
  }

  if (contentType.includes('text/html')) {
    try {
      text = injectPatch(text, config);
    } catch (error) {
      log(config, 'HTML INJECT ERROR', String(error));
    }
  }

  log(config, request.method, incomingUrl.pathname, '->', target.host + target.path, status, text.length + ' chars');
  return new Response(text, { status, headers });
}

export {
  getConfig,
  parseSiteHostMap,
  isAllowedHost,
  isBlockedHost,
  parseTargetPath,
  rewriteText,
  makeRewriter,
  buildClientPatch,
  injectPatch,
  upstreamHeaders,
  handleRequest,
  isApiTarget,
  isLoginTarget,
  loginCooldownResponse,
  loginPageHtml,
  patchFormatjsCrash,
  resetRuntimeState,
};

export default {
  fetch: handleRequest,
};

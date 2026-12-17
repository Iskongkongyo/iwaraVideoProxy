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
const WORKER_VERSION = '1.6.0';
const ANIME4K_PATH = '/_iwara-proxy/anime4k.js';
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
    anime4k: String(env.ANIME4K ?? '1') !== '0',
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

  const replaceHost = (match, host, offset, input) => {
    const h = host.toLowerCase();
    const encoded = /^https%/i.test(match);
    let result = origin || '';
    if (!bareHosts.has(h)) {
      result += PREFIX + h;
    } else {
      // 保留上游路径语义，避免双斜杠变成站外链接、/p/ 被当成代理路由。
      const start = offset + match.length;
      let path = input.slice(start, start + 48).replace(/\\u002f|\\\//gi, '/');
      if (encoded) path = path.replace(/%2f/gi, '/').replace(/%3f/gi, '?').replace(/%23/gi, '#');
      if (path.startsWith('//') || path.startsWith('/p/') || path.startsWith('/_iwara-proxy/')) {
        result += PREFIX + config.siteHost;
      } else if (path.startsWith('?') || path.startsWith('#')) {
        result += '/';
      }
    }
    return encoded ? encodeURIComponent(result) : result;
  };

  return function rewriteText(text) {
    return String(text).replace(reAbs, replaceHost).replace(rePct, replaceHost).replace(reRel, replaceHost);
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
    'var proxyPath=new RegExp("^/p/(?:[a-z0-9-]+\\\\.)*(?:"+DOMALT+")(?=[/?#]|$)","i");',
    'var RX=new RegExp("^https?://"+HS+"(?::443)?(?=[/?#]|$)","i");',
    'var RX3=new RegExp("^//"+HS+"(?::443)?(?=[/?#]|$)","i");',
    'function route(h,rest){',
    ' if(!BARE[h]||rest.startsWith("//")||rest.startsWith("/p/")||rest.startsWith("/_iwara-proxy/"))return "/p/"+h+rest;',
    ' return rest.startsWith("/")?rest:"/"+rest;',
    '}',
    'function fix(u){',
    ' try{',
    '  if(u&&typeof u==="object"&&typeof u.href==="string")u=u.href;',
    '  if(typeof u!=="string"||!u)return u;',
    '  if(u.charAt(0)==="/"&&u.charAt(1)==="/"){',
    '   var m3=RX3.exec(u);',
    '   if(m3)return route(m3[1].toLowerCase(),u.slice(m3[0].length));',
    '   return u;}',
    '  if(u.charAt(0)==="/"&&u.charAt(1)!=="/")return u;',
    '  var m=RX.exec(u);',
    '  if(!m)return u;',
    '  return route(m[1].toLowerCase(),u.slice(m[0].length));',
    ' }catch(e){return u;}',
    '}',
    'function apiUrl(u){',
    ' try{var parsed=new URL(u,location.href);',
    '  return parsed.origin===new URL(location.href).origin&&/^\\/p\\/(?:apiq?\\.iwara\\.(?:tv|ai)\\/|filesq?\\.iwara\\.(?:tv|ai)\\/file\\/)/i.test(parsed.pathname);',
    ' }catch(e){return false;}',
    '}',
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
    // 把带正文的 Request 转为 Blob，避免将普通表单变成 HTTP/1.1 不支持的流式上传。
    'function sendRequest(fetcher,receiver,url,input,init){',
    ' var req=new Request(input,init);',
    ' var local=new URL(url,location.href).href;',
    ' if(!req.body)return fetcher.call(receiver,new Request(local,req));',
    ' return req.blob().then(function(body){',
    '  return fetcher.call(receiver,local,{method:req.method,headers:req.headers,body:body,',
    '   signal:req.signal,credentials:req.credentials,mode:req.mode,cache:req.cache,',
    '   redirect:req.redirect,referrer:req.referrer,referrerPolicy:req.referrerPolicy,',
    '   integrity:req.integrity,keepalive:req.keepalive});',
    ' });',
    '}',
    'try{var of=window.fetch;if(of)window.fetch=function(input,init){',
    ' var u="",p;',
    ' try{',
    '  if(typeof input==="string"||(input&&typeof input.href==="string")){input=fix(input);u=input;}',
    '  else if(typeof Request==="function"&&input instanceof Request){',
    '   u=fix(input.url);',
    '   if(u!==input.url)p=sendRequest(of,this,u,input,init);',
    '  }',
    ' }catch(e){return Promise.reject(e);}',
    ' if(!p)p=of.call(this,input,init);',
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
    // 先按上游目录解析相对链接，再映射回本站，保留 /p/<host> 和签名查询串。
    'try{window.URL=(function(PU){return class extends PU{constructor(u,b){',
    '  var base=b instanceof PU?b.href:b;',
    '  if(typeof base==="string"&&base.startsWith(location.origin+"/p/"))base=base.slice(location.origin.length);',
    '  if(typeof u==="string"&&proxyPath.test(u)&&(b===undefined||proxyPath.test(base)))b=location.href;',
    '  else if(typeof base==="string"&&proxyPath.test(base)){',
    '    u=fix(new PU(u,"https://"+base.slice(3)).href);',
    '    b=location.href;',
    '  }',
    '  super(u,b);',
    '}};})(URL);}catch(e){}',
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

function injectPatch(html, config = getConfig(), rendererUrl = ANIME4K_PATH) {
  const adblockCss = config.noAdBlock ? '' :
    '<style data-iwara-proxy-adblock>.contentBlock{display:none!important}</style>';
  const tag = adblockCss + '<script data-iwara-proxy="1">' + buildClientPatch(config) + '</script>' +
    (config.anime4k ? anime4kTag(rendererUrl) : '');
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
  return /^apiq?\./i.test(target.host) ||
    (/^filesq?\./i.test(target.host) && /^\/file\//.test(target.path));
}

function isLoginTarget(target) {
  return /^api\./i.test(target.host) && target.path.split('?')[0] === LOGIN_API_PATH;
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

  if (incomingUrl.pathname === ANIME4K_PATH) {
    if (!config.anime4k) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    const current = incomingUrl.pathname + incomingUrl.search === await anime4kUrl();
    return new Response(request.method === 'HEAD' ? null : ANIME4K_CLIENT, {
      headers: {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': current ? 'public, max-age=31536000, immutable' : 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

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
      anime4k: config.anime4k,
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
    log(config, 'CF CHALLENGE', status, target.host + targetPath);
    // API 调用拿到验证页 HTML 时前端只会得到 SyntaxError，统一转成 JSON。
    if (apiRequest) return apiFailureResponse(upstream, config, loginRequest, headOnly, true);
    return challengeResponse(upstream, headOnly);
  }

  // 429 / 1015 等纯文本错误同样不能让前端去 JSON.parse。
  if (apiRequest && status >= 400 && !isJsonCt(contentType)) {
    log(config, 'API ERROR', status, target.host + targetPath);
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
    log(config, request.method, incomingUrl.pathname, '->', target.host, status);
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
      log(config, 'FORMATJS GUARD', target.host + targetPath);
    } else {
      log(config, 'FORMATJS PATTERN MISS', target.host + targetPath);
    }
  }

  if (contentType.includes('text/html')) {
    try {
      text = injectPatch(text, config, config.anime4k ? await anime4kUrl() : undefined);
    } catch (error) {
      log(config, 'HTML INJECT ERROR', String(error));
    }
  }

  log(config, request.method, incomingUrl.pathname, '->', target.host, status, text.length + ' chars');
  return new Response(text, { status, headers });
}

// 与 Worker部署/worker.js 共用同一版渲染器和模型，内嵌以支持独立部署。
const ANIME4K_CLIENT = `
  // Anime4K v4.0.1 的 CNN x2 (S)。保留上游 MIT 声明和模型参数。
  // https://github.com/bloc97/Anime4K/blob/v4.0.1/glsl/Upscale/Anime4K_Upscale_CNN_x2_S.glsl
  const ANIME4K_CNN = String.raw\`
// MIT License

// Copyright (c) 2019-2021 bloc97
// All rights reserved.

// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:

// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

//!DESC Anime4K-v3.2-Upscale-CNN-x2-(S)-Conv-4x3x3x3
//!HOOK MAIN
//!BIND MAIN
//!SAVE conv2d_tf
//!WIDTH MAIN.w
//!HEIGHT MAIN.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (MAIN_texOff(vec2(x_off, y_off)))
vec4 hook() {
    vec4 result = mat4(-0.0057322932, 0.12928207, -0.056848746, 0.18680117, -0.0306273, 0.25602463, 0.053723164, 0.20419341, 0.0018709862, 0.022848232, -0.04105527, 0.10169034, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, -1.0);
    result += mat4(0.009471417, -0.12957802, 0.096014425, 0.21836184, 0.00021601951, -0.22997683, 0.23666254, 0.41192335, 0.021762101, 0.0047863554, 0.008233427, 0.108514786, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 0.0);
    result += mat4(-0.01156376, -0.18988979, 0.04614705, -0.044767227, 0.01050636, -0.26426336, 0.23741047, 0.0027636609, -0.027718676, -0.14202335, -0.016650287, -0.06637125, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 1.0);
    result += mat4(0.057809234, -0.11033858, 0.056533534, -0.06292466, 0.13880666, -0.18710336, 0.2441031, -0.25326246, 0.0032683122, -0.026437074, 0.0023248852, 7.640766e-05, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, -1.0);
    result += mat4(-0.49110603, 0.4429004, -0.44015464, -0.41174838, -0.87738293, 0.7808468, -1.0929365, -0.59699076, -0.18409836, 0.185138, -0.11773224, -0.17097276, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 0.0);
    result += mat4(0.10580959, -0.055947904, -0.03431237, -0.080236495, 0.14862584, -0.15393938, -0.18872876, -0.3170681, 0.03559387, -0.003990826, 0.021298569, 0.012844483, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 1.0);
    result += mat4(-0.040715586, -0.25781113, 0.08896714, -0.1225879, -0.15790503, -0.54010904, 0.29588607, 0.10401059, 0.003413123, -0.108357325, 0.0112870345, -0.11888622, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, -1.0);
    result += mat4(0.0049315444, 0.02376202, -0.08224771, 0.121118225, -0.041512914, -0.027994309, -0.585988, -0.069672115, -0.017247835, 0.0056576864, 0.04319012, 0.055003505, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 0.0);
    result += mat4(0.37521392, 0.15916082, 0.059708964, 0.19046007, 0.8120325, 0.38343868, 0.3436578, 0.5287958, 0.16570656, 0.06957687, 0.014022592, 0.074799836, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 1.0);
    result += vec4(-0.01050964, -0.00939481, 0.17684458, 0.027366742);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_tf
//!SAVE conv2d_1_tf
//!WIDTH conv2d_tf.w
//!HEIGHT conv2d_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.011029496, 0.05866063, -0.09460646, -0.017664742, -0.022488879, 0.18384217, -0.00397663, -0.064733066, 0.08466802, 0.10667488, 8.0212536e-05, 0.0908869, 0.13580276, 0.00097438256, 0.12176522, -0.08218466) * go_0(-1.0, -1.0);
    result += mat4(0.16062798, -0.10190268, 0.03280682, 0.05621916, -0.009684231, -0.08464307, 0.17058301, -0.096469186, 0.1967505, -0.1450099, 0.093607284, -0.28240147, -0.21377413, 0.10079291, -0.1741522, 0.17330575) * go_0(-1.0, 0.0);
    result += mat4(-0.060160473, 0.06316997, 0.0046929033, -0.049405966, 0.13851729, 0.06830702, -0.0586872, -0.040827133, 0.007052838, -0.03576886, -0.111261636, 0.039155316, -0.07380389, -0.09369825, 0.04471156, 0.09678487) * go_0(-1.0, 1.0);
    result += mat4(-0.36683616, -0.035950605, -0.24414362, -0.009159744, 0.19335322, -0.099253505, 0.075083904, -0.00076695543, 0.65291303, -0.25599423, 0.19827642, 0.065899536, -0.07423247, -0.068967685, 0.0050554527, -0.060272824) * go_0(0.0, -1.0);
    result += mat4(-0.020688485, -0.83178276, 0.11104878, 0.26454413, 0.13655476, 0.37675047, -0.22219229, -0.01751935, 0.44552696, 0.92510307, 0.16063261, -0.62011045, 0.19366647, -0.06996067, -0.2504841, 0.00803723) * go_0(0.0, 0.0);
    result += mat4(0.0051537007, -0.057168536, -0.16110587, 0.25232598, -0.04447099, 0.11997351, 0.14808103, -0.34443566, -0.26212573, -0.21970181, 0.2724405, 0.21050811, -0.07949061, -0.064808235, -0.21208277, -0.0042361654) * go_0(0.0, 1.0);
    result += mat4(-0.0888952, -0.20169449, 0.19144905, -0.016882861, -0.013283103, 0.07552998, -0.24686803, 0.012453213, -0.065454446, -0.016123284, -0.47316182, 0.070926026, 0.09219782, 0.13118166, 0.074736096, 0.0077910526) * go_0(1.0, -1.0);
    result += mat4(0.5832154, 0.1138069, -0.039765622, 0.3182784, -0.25497997, 0.0013993139, 0.39285088, -0.48511526, -0.39891505, -0.19094779, -0.082146175, -0.20826934, 0.020590555, -0.0012490178, -0.4398621, 0.14377014) * go_0(1.0, 0.0);
    result += mat4(0.21917395, 3.4314657e-05, 0.25734863, -0.3433305, 0.015720673, 0.2676127, -0.06807297, 0.15040149, -0.23638041, -0.0050233034, -0.13666134, 0.4542111, -0.033572577, -0.08450588, -0.23341487, 0.053490847) * go_0(1.0, 1.0);
    result += mat4(-0.17482175, 0.057647135, 0.33135444, 0.0850751, -0.1718849, -0.0854123, 0.036795795, -0.13874969, -0.10903869, -0.19007301, -0.06064334, -0.03786032, -0.036696054, 0.07844446, 0.012523185, -0.01562906) * go_1(-1.0, -1.0);
    result += mat4(-0.04411997, -0.10331819, 0.10050193, 0.12406485, 0.07431592, 0.30109692, -0.17511666, -0.13263564, -0.10192587, 0.07821255, -0.22415096, 0.25552443, 0.17881326, -0.13914281, 0.109979235, -0.0016463579) * go_1(-1.0, 0.0);
    result += mat4(-0.01911644, -0.15412527, 0.028903123, 0.20831817, 0.00375175, 0.08110953, 0.074919395, -0.17581624, -0.015677985, 0.06504228, 0.08817818, -0.12518327, -0.09537373, 0.028905088, -0.051288474, 0.054334078) * go_1(-1.0, 1.0);
    result += mat4(0.2852779, -0.28924024, 0.36805123, 0.21079305, -0.28336474, 0.1679663, -0.08641141, -0.10699407, -0.16090055, 0.1287612, -0.15910125, 0.05734755, 0.15883245, 0.0053026294, 0.080674745, 0.0505137) * go_1(0.0, -1.0);
    result += mat4(0.17639062, 0.3790122, -0.19588692, -0.020314282, 0.26197383, 0.09014768, 0.19696823, -0.41025418, -0.08308115, -0.33279485, -0.22528782, 0.06172439, -0.1365661, -0.13094363, -0.005086559, 0.089024484) * go_1(0.0, 0.0);
    result += mat4(0.05262993, 0.0006296959, 0.1657725, -0.32591924, 0.12126701, 0.061543245, -0.10526848, 0.041583937, 0.094976954, 0.09416157, -0.22019257, -0.058390073, -0.2073888, 0.057273377, 0.19558284, 0.004208022) * go_1(0.0, 1.0);
    result += mat4(0.30005738, 0.18478931, -0.23342943, 0.22455733, -0.016488122, 0.099634305, 0.31620836, -0.15731157, 0.09595808, 0.0013774688, 0.48273298, -0.07027936, -0.18764344, -0.26194447, -0.11794225, -0.012173601) * go_1(1.0, -1.0);
    result += mat4(0.117986746, -0.13846518, -0.019614812, -0.3011192, 0.5501164, 0.3408611, -0.40090847, 0.15706886, 0.13050972, 0.051776595, 0.20792943, 0.23389706, -0.22965533, -0.053367328, 0.3911586, -0.032988597) * go_1(1.0, 0.0);
    result += mat4(0.054753624, -0.008485731, -0.2451672, 0.17528129, 0.13657846, 0.010480436, 0.07651423, -0.43316832, 0.12736236, 0.13804524, 0.12529011, -0.30946237, -0.14423579, 0.08403089, 0.24335162, 0.057288036) * go_1(1.0, 1.0);
    result += vec4(0.012077211, 0.013045883, 0.0380778, -0.02908858);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_1_tf
//!SAVE conv2d_2_tf
//!WIDTH conv2d_1_tf.w
//!HEIGHT conv2d_1_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.036115196, -0.06971895, -0.07508942, 0.016036168, 0.12120111, 0.24536026, 0.044755507, -0.20663576, 0.029635755, -0.15427187, 0.027148994, -0.20795093, 0.10170582, 0.077919215, 0.66063017, -0.4632968) * go_0(-1.0, -1.0);
    result += mat4(-0.0052889925, -0.019060908, -0.08660142, -0.022095207, -0.08097976, -0.015142803, -0.18552722, -0.078493506, -0.16293915, -0.20099808, -0.08370822, 0.3701389, 0.09094984, 0.2487225, 0.24338846, 0.044003833) * go_0(-1.0, 0.0);
    result += mat4(-0.061406493, -0.017232792, -0.10917424, 0.11203319, 0.040699825, -0.019294346, 0.084953666, -0.018133596, 0.07209552, 0.016069936, 0.17805555, -0.089537814, 0.15809004, 0.1027023, 0.15044671, -0.15530108) * go_0(-1.0, 1.0);
    result += mat4(0.0948676, -0.040305693, -0.005591629, -0.048048403, -0.07547777, 0.056606572, 0.021390207, 0.32600567, -0.20805131, -0.099587254, 0.029613169, 0.0092129605, -0.29429698, -0.09898621, 0.44470885, -0.89487344) * go_0(0.0, -1.0);
    result += mat4(-0.122259885, 0.11445877, 0.06666907, 0.1869428, -0.1553992, -0.1658741, 0.2988138, -0.57746625, -0.34609964, 0.11169158, -0.41877756, 0.38075635, 0.21293911, 0.09640372, -0.12754214, -0.08026104) * go_0(0.0, 0.0);
    result += mat4(0.15128808, 0.050087795, 0.09219755, -0.18080945, 0.0044571217, -0.046019405, -0.1289922, 0.20305426, 0.19601224, 0.04667917, 0.17465587, 0.027672665, 0.18441725, 0.06845396, 0.11288585, -0.23283863) * go_0(0.0, 1.0);
    result += mat4(-0.072962, -0.06639447, 0.049347494, -0.1386401, 0.10396071, 0.08187777, -0.04280746, 0.07390891, 0.06628344, 0.037797406, 0.021885803, -0.013147403, 0.22376558, 0.36243078, 0.12874891, -0.0023783944) * go_0(1.0, -1.0);
    result += mat4(0.074945286, 0.16045591, -0.11798349, 0.12910712, 0.054760084, -0.095626175, -0.047832094, 0.03493912, 0.11817307, 0.037452437, -0.14301221, -0.027356789, -0.052390423, 0.11373512, 0.07686775, 0.010008694) * go_0(1.0, 0.0);
    result += mat4(-0.023999173, -0.091900624, 0.02388157, 0.03173873, 0.0065633506, -0.033716757, -0.1198324, 0.12057766, 0.026465805, -0.07517131, -0.07760598, 0.060463097, 0.07345541, 0.046037503, 0.21101558, -0.26785463) * go_0(1.0, 1.0);
    result += mat4(0.15544604, -0.03902825, 0.04630384, -0.25173616, -0.0691359, 0.07476507, 0.009071253, 0.089964196, -0.26539803, -0.3958477, -0.22155671, 0.20735882, -0.105860494, -0.003996804, -0.044815883, 0.39544627) * go_1(-1.0, -1.0);
    result += mat4(0.6169709, 0.23717614, -0.37884676, -0.7484867, 0.020169826, -0.30718836, 1.0965588, -0.20711036, -0.39149985, -0.06843563, -0.06522909, 0.103805855, 0.03265825, -0.15137726, 0.12837899, -0.01294922) * go_1(-1.0, 0.0);
    result += mat4(-0.23638196, -0.4560866, -0.11948684, -0.1464144, 0.10690008, 0.007835961, 0.11864342, -0.13101323, -0.16509797, 0.075027354, 0.08122998, 0.13451207, 0.0011890623, 0.052157886, 0.08372405, -0.07085038) * go_1(-1.0, 1.0);
    result += mat4(-0.21997726, -0.16488647, -0.0291317, 0.17997476, 0.1493211, 0.027494298, 0.0034613227, -0.3207727, 0.18699001, 0.14728633, -0.042895135, -0.07612043, 0.125076, -0.14714554, -0.03480009, -0.22753975) * go_1(0.0, -1.0);
    result += mat4(-0.5342686, -0.7426105, -0.38294584, 0.42549992, 0.46053204, 0.7867879, 0.106234804, -0.041163098, 0.5198579, -0.5219404, 0.14809476, -0.41802374, 0.06810794, -0.15122683, -0.047409, 0.13178343) * go_1(0.0, 0.0);
    result += mat4(-0.50428164, 0.18220626, 0.35510704, -0.081787474, 0.03155813, 0.019284263, 0.0032388573, -0.20513348, -0.05385551, 0.17803182, -0.26206362, 0.2870375, 0.008557827, 0.08401449, -0.027598893, -0.010791235) * go_1(0.0, 1.0);
    result += mat4(0.16657415, 0.067647465, 0.093076974, -0.14438486, -0.10017002, 0.0022367141, 0.03250936, -0.052794546, -0.009178676, -0.019673595, -0.0016697067, -0.15424626, -0.112123474, -0.11079971, 0.011987111, -0.11747758) * go_1(1.0, -1.0);
    result += mat4(-0.023021797, -0.058703423, -0.037978355, -0.062433913, -0.13130441, 0.048656322, 0.056839373, 0.109036915, -0.07823158, 0.14785293, 0.058555078, -0.11679035, -0.14002073, 0.07395252, 0.098268874, -0.06710464) * go_1(1.0, 0.0);
    result += mat4(0.14906375, 0.030001195, -0.10338215, 0.0662968, -0.161953, -0.13682815, 0.09563142, 0.009514228, -0.009491218, 0.06737101, -0.1393389, 0.15231515, -0.073147796, 0.00767062, 0.028675212, 0.014213088) * go_1(1.0, 1.0);
    result += vec4(0.018736731, -0.0026039074, 0.050130025, -0.055364225);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_2_tf
//!SAVE conv2d_last_tf
//!WIDTH conv2d_2_tf.w
//!HEIGHT conv2d_2_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(0.019100675, -0.014241565, 0.004667036, -0.03865062, 0.106731094, 0.026099661, 0.014594411, -0.011881356, 0.0040967264, -0.004626336, 0.006469508, 0.010875305, -0.033909045, -0.085905954, 0.07861378, 0.019452631) * go_0(-1.0, -1.0);
    result += mat4(0.20777655, -0.060354974, 0.0023840065, -0.064121604, -0.17397617, 0.019293457, -0.09707183, 0.080641985, 0.01025124, -0.017382381, 0.008661793, -0.010995665, 0.21943407, -0.115574986, 0.14471593, -0.068836235) * go_0(-1.0, 0.0);
    result += mat4(0.057942886, -0.06311754, 0.2253396, -0.04159292, -0.020731755, 0.007877151, 0.041525815, 0.025278691, 0.03041967, -0.025137542, 0.024364179, -0.024543528, 0.029438615, -0.015506873, 0.081686, -0.07812221) * go_0(-1.0, 1.0);
    result += mat4(0.054237515, 0.0676094, -0.0047708177, 0.0043467237, -0.10032304, -0.020498628, 0.04240586, 0.07272254, 0.0784221, 0.017945962, -0.022310399, -0.013134622, 0.015638694, -0.10001543, 0.1043031, 0.05898838) * go_0(0.0, -1.0);
    result += mat4(-0.021652509, 0.35796642, 0.059497777, 0.23948468, 0.15454951, -0.10017235, -0.19072174, -0.44812536, -0.03974552, 0.04529369, 0.22207436, 0.026222564, -0.09705454, 0.5623026, -0.3354105, -0.017278556) * go_0(0.0, 0.0);
    result += mat4(-0.053682446, -0.03411237, -0.09399936, 0.15128824, -0.07463, -0.042020727, 0.0031783928, 0.13481957, -0.07731454, 0.044114403, -0.23085599, 0.060444202, -0.15015422, 0.0018040676, -0.18684982, 0.2812511) * go_0(0.0, 1.0);
    result += mat4(0.0029329916, 0.001596018, 0.0007512241, 0.016544111, -0.04876942, -0.05272409, 0.037884697, 0.049948208, 0.015518177, 0.11368592, -0.03815777, -0.013149978, -0.027638039, 0.107719295, -0.04115787, 0.02745414) * go_0(1.0, -1.0);
    result += mat4(0.016691081, 0.010204119, 0.04078854, 0.01613337, 0.03325829, 0.0114824055, -0.017286912, -0.07284126, -0.110984206, -0.21041764, 0.0089543555, 0.18986733, 0.01537506, -0.2059135, 0.029074017, 0.013117443) * go_0(1.0, 0.0);
    result += mat4(0.013965926, 0.029871881, 0.0034499036, -0.011343668, 0.022120327, -0.0068748263, 0.009324342, -0.039081004, 0.08032371, 0.050809264, 0.035050742, -0.2032847, 0.06305391, -0.021958945, 0.038569167, -0.22465245) * go_0(1.0, 1.0);
    result += mat4(0.046307724, -0.012419472, 0.007673863, -0.042344846, 0.011042414, 0.016994251, -0.018166406, -0.016955731, -0.13240299, 0.01768431, -0.027607648, 0.0699927, -0.02840628, 0.004414203, 0.0049618417, 0.011084679) * go_1(-1.0, -1.0);
    result += mat4(-0.119954154, -0.007455482, -0.031108133, -0.009946449, 0.0077065965, 0.01660345, 0.032943666, 0.016376585, 0.10273124, 0.1556573, -0.24643841, 0.107307844, -0.068235755, 0.0561896, -0.0104672015, 0.042693343) * go_1(-1.0, 0.0);
    result += mat4(-0.01634601, 0.04195375, -0.10401894, 0.047641944, -0.034602515, -0.0034419263, -0.010457858, 0.015194475, -0.03962551, -0.030031368, 0.16036317, 0.019283568, -0.05877721, 0.016504882, -0.15523468, 0.018161612) * go_1(-1.0, 1.0);
    result += mat4(-0.08083991, 0.0024665035, -0.049373373, 0.030371357, 0.0113322195, -0.014676956, 0.011646689, -0.01142667, 0.124930486, 0.06625774, -0.045840867, -0.009693036, -0.012649251, -0.07388084, 0.008790075, 0.0013844534) * go_1(0.0, -1.0);
    result += mat4(-0.33941835, -0.2763476, -0.118311435, -0.063535266, 0.20936015, 0.13731301, 0.13443594, 0.07464433, 0.059650812, -0.36973104, 0.16444235, -0.37082872, 0.06432777, -0.18283032, -0.044489607, -0.13895285) * go_1(0.0, 0.0);
    result += mat4(0.13533665, 0.08268915, -0.03675727, -0.14348659, 0.0186255, -0.05051692, 0.056702953, 0.0061717895, 0.047663026, -0.088188455, 0.23254345, -0.014015464, 0.08400204, -0.0073777726, 0.2202068, -0.12366078) * go_1(0.0, 1.0);
    result += mat4(0.04361004, 0.046543695, 0.0064863074, -0.03358146, -0.022602187, 0.018138997, -0.011071864, 0.010244091, -0.019814799, -0.17250171, 0.040823266, -0.040131986, 0.010125854, 0.020660749, 0.0020435036, -0.010819304) * go_1(1.0, -1.0);
    result += mat4(-0.004810193, -0.11286074, 0.051985834, 0.04788631, -0.023950428, 0.036145125, -0.038203828, 0.052401308, 0.022986965, 0.26420745, -0.06076917, -0.09252999, 0.03164547, 0.15652153, -0.037934, -0.0035418556) * go_1(1.0, 0.0);
    result += mat4(0.03358366, -0.005219482, 0.007060882, -0.06569114, -0.02941682, 0.00966056, -0.0153679885, 0.019905418, -0.107232265, -0.03405676, -0.044340115, 0.26892832, -0.04723829, -0.02589829, 0.004563232, 0.19318114) * go_1(1.0, 1.0);
    result += vec4(-0.00346731, -0.0046263863, -0.004627155, -0.0057769152);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(S)-Depth-to-Space
//!HOOK MAIN
//!BIND MAIN
//!BIND conv2d_last_tf
//!SAVE MAIN
//!WIDTH conv2d_last_tf.w 2 *
//!HEIGHT conv2d_last_tf.h 2 *
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
vec4 hook() {
    vec2 f0 = fract(conv2d_last_tf_pos * conv2d_last_tf_size);
    ivec2 i0 = ivec2(f0 * vec2(2.0));
    float c0 = conv2d_last_tf_tex((vec2(0.5) - f0) * conv2d_last_tf_pt + conv2d_last_tf_pos)[i0.y * 2 + i0.x];
    float c1 = c0;
    float c2 = c1;
    float c3 = c2;
    return vec4(c0, c1, c2, c3) + MAIN_tex(MAIN_pos);
}
\`;

  // https://github.com/bloc97/Anime4K/blob/v4.0.1/glsl/Upscale/Anime4K_Upscale_CNN_x2_M.glsl
  const ANIME4K_UPSCALE_M = String.raw\`
// MIT License

// Copyright (c) 2019-2021 bloc97
// All rights reserved.

// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:

// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

//!DESC Anime4K-v3.2-Upscale-CNN-x2-(M)-Conv-4x3x3x3
//!HOOK MAIN
//!BIND MAIN
//!SAVE conv2d_tf
//!WIDTH MAIN.w
//!HEIGHT MAIN.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (MAIN_texOff(vec2(x_off, y_off)))
vec4 hook() {
    vec4 result = mat4(-0.010995803, 0.077095956, -0.043992598, 0.06048717, 0.1164834, -0.11689607, 0.072985925, -0.078805886, 0.01182932, 0.054985743, -0.09018186, 0.044907484, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, -1.0);
    result += mat4(0.1813623, -0.14752422, 0.025720436, -0.17639883, 0.15697388, 0.10445984, -0.1843076, 0.5264643, 0.047516696, -0.097305484, 0.09740847, -0.29619336, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 0.0);
    result += mat4(-0.014534763, 0.09486465, 0.046173926, 0.039391946, 0.09609376, -0.060574662, 0.042200956, -0.3269777, 0.051006425, 0.059818447, 0.04366627, 0.17699827, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 1.0);
    result += mat4(0.04268535, -0.08152529, 0.10577459, -0.036936995, -0.051562306, 0.054872766, 0.09194519, 0.0025066638, -0.01073954, 0.00064474024, 0.10038221, 0.02131141, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, -1.0);
    result += mat4(-0.51751363, -0.40028602, 0.3469574, 0.5933738, -0.91357684, -0.67692596, 0.57815677, 0.39809322, -0.16341521, -0.27169713, 0.12232366, 0.4318641, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 0.0);
    result += mat4(0.12601124, -0.06263236, -0.45907676, -0.41514075, 0.3330334, -0.1929565, -0.6333532, -0.6552794, -0.045809917, 0.046351526, -0.26173338, -0.30252662, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 1.0);
    result += mat4(0.0030332592, 0.012103107, 0.010537323, -0.02038607, 0.095558085, 0.097704545, 0.083433494, 0.026790185, 0.01943357, -0.061712462, -0.00015703632, -0.032268334, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, -1.0);
    result += mat4(0.016870102, 0.5215812, -0.11525501, 0.027527615, -0.09045733, 0.61310345, -0.1575268, 0.1905386, 0.020172214, 0.3503187, -0.08209157, -0.051328037, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 0.0);
    result += mat4(0.005494087, -0.010656317, 0.07682753, -0.08116042, -0.03934524, 0.16589017, 0.101483546, -0.066603065, 0.03494657, -0.07885597, 0.074227594, 0.0016264897, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 1.0);
    result += vec4(0.014463938, -0.0031906287, 0.007015422, -0.003888468);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_tf
//!SAVE conv2d_1_tf
//!WIDTH conv2d_tf.w
//!HEIGHT conv2d_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.08532478, -0.14302494, -0.017921071, -0.0032664281, -0.09841952, 0.024187077, 0.10701477, 0.14110753, -0.05714981, -0.10897174, 0.073803626, 0.103992954, 0.07914382, 0.032193683, -0.18346278, -0.09723936) * go_0(-1.0, -1.0);
    result += mat4(-0.034482613, -0.10742312, -0.047286414, -0.08641124, -0.33896688, -0.036533825, -0.48337597, 0.034040943, -0.13598205, -0.080917805, 0.08540263, -0.012667689, -0.009171425, -0.120026454, -0.20536867, -0.032149274) * go_0(-1.0, 0.0);
    result += mat4(0.18687321, 0.066278316, 0.024327392, 0.08816582, -0.08017908, 0.09488853, 0.26018232, -0.101504356, 0.17487666, 0.31057635, 0.14785016, -0.09622089, -0.07537452, -0.13844088, -0.05810814, 0.09907489) * go_0(-1.0, 1.0);
    result += mat4(-0.04183032, 0.15207712, 0.005002397, 0.32277516, -0.16169126, -0.119836345, -0.04068436, -0.096728764, 0.11943901, 0.1789597, -0.20412198, 0.19009817, 0.36630696, 0.06946421, -0.5254373, -0.11896399) * go_0(0.0, -1.0);
    result += mat4(-0.31916487, -0.98911583, 1.0728644, -0.39280394, 0.33458877, -0.17325239, -0.645045, -0.28524077, -0.14512783, 0.24996442, -0.09837877, 0.05468934, 0.31559715, -0.020504637, -0.026724018, 0.24507573) * go_0(0.0, 0.0);
    result += mat4(-0.23759829, -0.08530173, -0.16665787, -0.22463752, 0.109896734, 0.13446991, -0.049552456, -0.02385489, -0.01245375, 0.3833208, 0.05758832, 0.1528937, 0.0501858, -0.19651426, 0.0076587177, -0.03297025) * go_0(0.0, 1.0);
    result += mat4(0.14554465, -0.01826686, 0.10284085, -0.19152659, -0.017585073, -0.05511482, 0.06362406, 0.023924058, -0.0018977845, -0.103172876, 0.03287086, -0.20085956, 0.36062446, 0.10749464, -0.20984372, 0.018256644) * go_0(1.0, -1.0);
    result += mat4(-0.005534592, 0.3709197, -0.18287498, 0.1720451, 0.030155553, -0.023265475, 0.0058617783, -0.031765483, 0.037328955, -0.2730994, 0.35090837, -0.3269043, -0.028477207, 0.32756507, -0.15989502, 0.12158258) * go_0(1.0, 0.0);
    result += mat4(0.10873739, 0.19583772, 0.060394943, 0.09410379, -0.04739245, 0.026561242, 0.022990001, 0.1093272, -0.01071349, -0.022938967, -0.046423864, 0.2385325, -0.0319821, 0.046962265, 0.09081178, -0.11001857) * go_0(1.0, 1.0);
    result += mat4(0.13012704, 0.112289295, 0.030790284, -0.050499484, 0.11784853, 0.08107028, -0.07556717, -0.15643, 0.015249331, 0.015299608, 0.07748125, 0.054485757, 0.044857923, 0.12161275, -0.048292994, -0.033995003) * go_1(-1.0, -1.0);
    result += mat4(0.12931514, 0.15114146, 0.070513315, 0.11246343, 0.4142387, 0.213479, -0.5439916, 0.07776645, 0.13109331, 0.2021147, 0.25932786, -0.22157331, 0.02377734, -0.014970623, -0.1943276, 0.18440372) * go_1(-1.0, 0.0);
    result += mat4(-0.22365458, -0.19829084, -0.06881161, -0.06468993, 0.17202774, 0.0048758537, -0.09235021, 0.18941896, 0.064125344, -0.09067088, 0.09748182, 0.13561936, -0.05876288, -0.0122420965, -0.054380875, -0.17743628) * go_1(-1.0, 1.0);
    result += mat4(0.18582906, -0.09263032, -0.08210888, -0.20515606, 0.11484005, 0.08557595, 0.0009253741, -0.051202174, -0.18535301, -0.1529345, -0.13092944, 0.03770747, -0.020947013, 0.19187425, -0.15494856, -0.048979875) * go_1(0.0, -1.0);
    result += mat4(-0.38131633, 0.4278787, 0.19763695, 0.27655518, -0.08711912, 0.07374453, -0.064803004, 0.5983854, 0.2361923, -0.057221692, -0.37138999, -0.24259573, 0.13890724, 0.25706333, -0.54021406, 0.08095518) * go_1(0.0, 0.0);
    result += mat4(0.0991328, -0.022651536, -0.029148921, -0.009812537, -0.09523686, -0.15704902, 0.052389514, 0.21561539, 0.1950314, -0.08572602, 0.0016523858, 0.14125621, -0.030999828, 0.12009709, 0.0373512, -0.105043754) * go_1(0.0, 1.0);
    result += mat4(-0.11251988, 0.12106985, 0.011923068, 0.3662747, 0.004800994, 0.017972551, 0.004761366, -0.07934206, -0.13755941, -0.022852683, 0.1502225, 0.009758547, -0.16964264, 0.00984782, 0.07855833, 0.035730787) * go_1(1.0, -1.0);
    result += mat4(0.01964957, -0.27226487, 0.033933397, -0.117632054, -0.009058229, 0.047830686, -0.01125145, 0.136628, 0.0056388285, 0.3028781, -0.12286517, 0.23498532, -0.009319075, -0.444048, 0.16174883, -0.06367683) * go_1(1.0, 0.0);
    result += mat4(0.02343933, -0.010915871, -0.058680378, -0.21886891, -0.010750894, -0.06671997, 0.0602906, -0.07903071, 0.066891186, 0.06650588, 0.14362891, -0.101870626, 0.02264628, -0.06940821, -0.077616625, 0.110911585) * go_1(1.0, 1.0);
    result += vec4(0.032014452, -0.020821465, 0.0826416, -0.002838458);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_1_tf
//!SAVE conv2d_2_tf
//!WIDTH conv2d_1_tf.w
//!HEIGHT conv2d_1_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.06963679, -0.07560548, -0.069522075, 0.0038078027, -0.08002613, 0.13671301, 0.084461786, -0.039376218, 0.19136548, -0.123174496, 0.26566333, -0.16583005, -0.18664864, -0.023539122, -0.21928434, -0.026818147) * go_0(-1.0, -1.0);
    result += mat4(0.16660932, -0.18558703, 0.37230486, 0.118128106, -0.14098641, 0.14659132, -0.22217897, 0.12952235, -0.4139033, -0.04308319, 0.12885277, -0.17986743, -0.23556231, -0.08351981, -0.43240538, 0.019033253) * go_0(-1.0, 0.0);
    result += mat4(-0.18008037, -0.04448665, 0.011906908, -0.023056917, 0.18136618, -0.04723555, -0.0050158803, -0.14823224, -0.2105281, 0.023047728, -0.14040631, -0.03178526, -0.13477588, -0.01820428, 0.058358394, 0.23792502) * go_0(-1.0, 1.0);
    result += mat4(0.07363309, -0.061728477, 0.03573137, -0.0050971056, -0.012813505, -0.17236637, 0.1697835, 0.055788577, -0.22263195, 0.10324512, 0.58971673, -0.4872246, -0.1555681, 0.032747746, -0.096495196, 0.070196226) * go_0(0.0, -1.0);
    result += mat4(0.14174286, 0.099460006, -0.088765986, 0.58350676, -0.025177564, -0.46004987, 0.37007022, -0.11437029, -0.5164534, -0.60465246, 0.38859612, -0.32846406, 0.050266482, -0.20334712, 0.18316261, -0.19327633) * go_0(0.0, 0.0);
    result += mat4(-0.09377763, -0.0012762006, -0.028991895, -0.26523829, 0.20173682, 0.037923716, -0.03174243, 0.07103378, -0.10764164, -0.30752546, 0.20556998, -0.1892279, 0.08115748, -0.023550175, -0.07627362, 0.11746628) * go_0(0.0, 1.0);
    result += mat4(-0.06998859, -0.017997518, 0.069938794, -0.14943017, -0.14179112, 0.16643842, -0.110231474, 0.08895815, -0.24074875, 0.3277253, -0.07435203, -0.23452802, 0.039962552, -0.07145652, -0.022511544, -0.04571222) * go_0(1.0, -1.0);
    result += mat4(-0.059785757, -0.23771374, -0.030571314, 0.25222278, 0.106601834, 0.34398326, 0.14511436, -0.03867526, -0.38982397, -0.11944689, 0.12997924, -0.13079585, 0.005729482, 0.012653905, -0.063693404, 0.09632285) * go_0(1.0, 0.0);
    result += mat4(-0.04933823, 0.0547175, 0.050636575, -0.10060694, 0.1344485, 0.19752938, -0.100068115, -0.028829506, -0.14096203, -0.079092234, 0.092109434, 0.011606209, -0.04052607, -0.008347507, 0.06956573, -0.028109524) * go_0(1.0, 1.0);
    result += mat4(0.21918017, -0.11115073, 0.2262453, -0.06889667, -0.11256312, -0.07438075, -0.088454485, 0.13672407, -0.06905764, 0.08128395, 0.016103368, 0.050190717, 0.09691516, 0.05845721, 0.4886816, 0.041121427) * go_1(-1.0, -1.0);
    result += mat4(-0.3449472, 0.09711974, -0.13881907, -0.018265123, 0.27855873, -0.07030004, 0.29545054, 0.37216932, 0.08657718, 0.099066615, -0.10574013, -0.17667885, -0.14855732, -0.11351448, 0.66945946, 0.11312157) * go_1(-1.0, 0.0);
    result += mat4(0.2526151, -0.04594331, -0.06606611, 0.09104881, 0.06857995, -0.075284235, -0.17664689, 0.21578754, 0.0696524, 0.09142951, 0.080997564, -0.0682772, -0.0011445724, -0.11736295, 0.2519232, -0.101926275) * go_1(-1.0, 1.0);
    result += mat4(-0.12913518, 0.058357026, 0.195421, -0.15651494, 0.2877076, 0.0033844314, -0.07831594, 0.052855384, -0.031295884, 0.03301088, -0.18408822, 0.06732994, 0.23742151, -0.12568143, 0.22810535, -0.11545694) * go_1(0.0, -1.0);
    result += mat4(-0.49203303, -0.22656603, 0.1723193, -0.51250046, -0.09742038, 0.758559, -0.3387505, -0.6193586, 0.14136684, 0.27679884, -0.050113205, 0.31041816, -0.36475047, -0.48746544, 0.3233227, 0.4579754) * go_1(0.0, 0.0);
    result += mat4(0.46636763, 0.1507748, -0.2581362, 0.15413165, -0.17160143, 0.14256273, -0.074575804, -0.099299066, -0.0017214464, 0.13778336, -0.07378213, -0.15489665, -0.10533715, -0.0011083825, 0.39584312, 0.0023906573) * go_1(0.0, 1.0);
    result += mat4(0.026959421, -0.06391859, 0.0034752619, 0.14521928, -0.0010877338, -0.032619733, 0.005375293, -0.018952755, 0.03381545, -0.007652831, 0.034141563, 0.046016496, 0.11219674, 0.030913852, 0.077403754, 0.17192438) * go_1(1.0, -1.0);
    result += mat4(0.040326044, 0.17290725, -0.1220239, -0.09594783, -0.025229257, 0.17913155, -0.26623353, -0.033396784, -0.03075146, 0.009143897, -0.0136083895, -0.13886899, 0.075683735, -0.11584183, 0.22182357, 0.19350322) * go_1(1.0, 0.0);
    result += mat4(0.15726025, -0.10215694, -0.060057458, 0.26487043, -0.04075552, -0.016496127, 0.0015382086, 0.108562306, 0.026795091, 0.0441233, -0.08754318, -0.0460157, 0.048422016, 0.14107347, 0.07986661, 0.1047697) * go_1(1.0, 1.0);
    result += vec4(0.0766796, 0.08115133, -0.05703058, 0.14025708);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_2_tf
//!SAVE conv2d_3_tf
//!WIDTH conv2d_2_tf.w
//!HEIGHT conv2d_2_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.18038331, 0.21830973, -0.10019419, -0.022745568, -0.14944611, -0.15669158, 0.46361133, -0.07289843, 0.02976627, -0.09000817, 0.113060996, 0.05635241, 0.012762965, -0.022688959, 0.01629751, 0.061114635) * go_0(-1.0, -1.0);
    result += mat4(0.024338024, -0.10004009, -0.13709056, -0.0851965, 0.23927099, -0.024349794, -0.16574804, 0.084686354, -0.047885604, 0.09688507, -0.12733915, 0.06980246, 0.11480734, 0.014669346, -0.07505829, 0.04676309) * go_0(-1.0, 0.0);
    result += mat4(0.054203495, 0.011881634, -0.036115017, -0.0686298, -0.13682245, -0.15678032, 0.057050128, -0.03368558, 0.13011025, 0.033391044, -0.09841339, -0.027057761, -0.18701133, 0.20852546, -0.13660902, 0.0005817616) * go_0(-1.0, 1.0);
    result += mat4(-0.08077834, 0.35952288, -0.07647382, -0.0033230998, 0.13929126, -0.09155619, 0.14128102, 0.16005981, 0.18161216, -0.09485738, 0.0029118075, 0.052682754, 0.03242074, 0.08299826, 0.073796146, -0.06446532) * go_0(0.0, -1.0);
    result += mat4(-0.36655015, 0.4606936, 0.19073649, 0.31655258, -0.006838053, -0.579939, 0.089126326, -0.14021218, -0.3437716, 0.16714323, 0.17705944, -0.22418492, -0.3883696, -0.2302651, 0.2581861, 0.21983066) * go_0(0.0, 0.0);
    result += mat4(0.0992383, -0.014257871, -0.023896435, 0.19868234, 0.0408007, 0.07995299, 0.16102871, -0.11668251, 0.22458278, -0.05587917, 0.19373615, -0.016202094, -0.25106144, 0.15634494, 0.11624891, -0.2930768) * go_0(0.0, 1.0);
    result += mat4(0.024616942, 0.36248252, -0.14779098, -0.019894283, -0.007111256, 0.010641561, -0.09541178, 0.21236233, 0.009501827, 0.08132797, -0.13983901, 0.027207611, 0.038444366, -0.013995817, -0.16242191, 0.03294123) * go_0(1.0, -1.0);
    result += mat4(0.0131698875, -0.18124102, -0.13503514, -0.06099072, 0.07422735, -0.20906176, -0.049005672, 0.08739405, -0.031758767, -0.1978915, 0.23094437, 0.54512614, 0.21338555, -0.011205669, -0.23727885, -0.29533875) * go_0(1.0, 0.0);
    result += mat4(-0.0010255767, -0.07168225, -0.033568826, 0.22161655, -0.087293416, 0.11350447, 0.13653576, 0.061226424, -0.13074352, 0.058425818, 0.038460605, 0.2749964, -0.012814839, 0.085885845, -0.038151987, -0.17960808) * go_0(1.0, 1.0);
    result += mat4(0.19728905, -0.040724937, -0.18270236, 0.046735186, 0.03507326, 0.119867206, -0.12691991, 0.18119748, -0.052895024, 0.11348764, -0.043787055, 0.004703516, 0.006752757, -0.06939761, -0.009801806, -0.075640485) * go_1(-1.0, -1.0);
    result += mat4(0.051735226, 0.1732299, -0.10672899, 0.0320877, -0.4913656, 0.2102274, 0.43920282, 0.059108034, 0.08349019, -0.16517872, 0.15436842, -0.1075667, 0.022741623, -0.26693836, 0.3645307, 0.017874828) * go_1(-1.0, 0.0);
    result += mat4(0.034464058, 0.014929155, 0.054227423, 0.14167373, -0.0023630706, -0.08904212, 0.11918041, -0.034539603, 0.06048089, -0.06807333, 0.14447778, 0.035260547, 0.09979546, -0.1924939, 0.14596114, -0.12069667) * go_1(-1.0, 1.0);
    result += mat4(-0.04427228, -0.23673469, 0.010357103, -0.2907043, -0.06845721, -0.078984015, 0.06867713, -0.058163825, -0.12154615, 0.08430951, 0.1922373, 0.030108064, -0.43081748, -0.38715646, -0.022240646, -0.15403675) * go_1(0.0, -1.0);
    result += mat4(0.46885306, -0.33421394, -0.6695223, -0.41841158, 0.30317923, 0.24244753, -0.1047785, -0.18656285, 0.06261881, -0.4405616, 0.24233986, 0.40070608, 0.81440526, 0.11305212, -0.8826317, -0.023478031) * go_1(0.0, 0.0);
    result += mat4(-0.07879348, -0.024378026, -0.041883785, -0.17030984, 0.23229122, -0.011237109, 0.12058088, 0.20766267, -0.36519575, 0.09599417, -0.1271098, 0.06990154, 0.21161246, 0.041002538, -0.36046275, 0.007304667) * go_1(0.0, 1.0);
    result += mat4(0.10873893, 0.003872542, -0.13476561, -0.036068805, -0.054637462, 0.02304618, 0.04707738, -0.2856381, 0.07124422, 0.010866545, 0.20484549, -0.008342406, -0.43660247, -0.041055538, 0.33536008, -0.060022205) * go_1(1.0, -1.0);
    result += mat4(0.1966458, 0.0016302796, -0.25712642, -0.09639119, -0.006955351, 0.10882133, 0.1107341, 0.062697805, -0.1074494, 0.17361663, 0.6429869, -0.39846307, -0.26302996, 0.048710946, 0.40387508, 0.4299715) * go_1(1.0, 0.0);
    result += mat4(0.18948616, 0.24086732, -0.064474985, -0.11069709, 0.1279659, -0.13438123, -0.028438117, 0.125883, 0.018153818, -0.21942288, 0.020390838, -0.22797634, -0.10821287, -0.17175092, 0.122016855, 0.20699544) * go_1(1.0, 1.0);
    result += vec4(-0.05101961, -0.060740646, -0.024465766, 0.058471628);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_3_tf
//!SAVE conv2d_4_tf
//!WIDTH conv2d_3_tf.w
//!HEIGHT conv2d_3_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_3_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_3_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.14533128, 0.07266841, 0.13238011, -0.23328504, 0.031516243, 0.058471266, -0.06394412, 0.090752736, -0.0042359144, 0.12357294, -0.04377495, 0.0011743477, 0.05412243, -0.08146249, 0.04002749, -0.032876283) * go_0(-1.0, -1.0);
    result += mat4(-0.036972385, -0.15238069, -0.3453321, -0.36025128, 0.07597202, -0.02368151, -0.3889606, 0.34607083, 0.3133179, -0.21712309, -0.4210954, 0.21450534, 0.15226828, 0.25326282, 0.45327064, -0.3350824) * go_0(-1.0, 0.0);
    result += mat4(0.019018406, -0.33060563, -0.092601225, 0.14970545, 0.1441509, -0.19228427, -0.032771986, 0.26331595, 0.052981265, -0.06627376, -0.08634131, 0.038706224, 0.13403937, -4.4842476e-05, 0.049002815, -0.12719193) * go_0(-1.0, 1.0);
    result += mat4(0.17527401, -0.0035254909, -0.047959115, -0.4526988, -0.07510284, 0.0013256798, -0.07539148, 0.24220634, -0.08708839, -0.14494033, -0.17085724, -0.099797316, 0.0068515535, -0.08918779, 0.27164719, -0.1702649) * go_0(0.0, -1.0);
    result += mat4(0.31848368, 0.48983255, -0.44140294, -0.65174145, -0.004199057, 0.19494705, 0.5196497, -0.027118586, 0.032509074, -0.23900363, -0.14489244, 0.36314297, -0.23168536, -0.20960593, 0.61471456, 0.12401275) * go_0(0.0, 0.0);
    result += mat4(-0.24317405, 0.21560913, 0.15564032, 0.11606844, -0.15039803, -0.59578896, 0.14100945, -0.026194477, 0.37237462, -0.49472088, -0.15215331, -0.38820064, -0.25089455, -0.29643852, -0.09513793, 0.019779462) * go_0(0.0, 1.0);
    result += mat4(0.12498539, 0.0710632, -0.25012368, -0.2272255, -0.08647026, 0.12277892, 0.011025097, -0.12168395, -0.13489573, 0.016708186, -0.15583871, -0.057124946, 0.1216943, 0.019803725, 0.06952334, -0.032985855) * go_0(1.0, -1.0);
    result += mat4(0.28794885, 0.33783793, -0.14469545, -0.081780486, -0.50320613, -0.067601606, -0.06847453, -0.021648854, -0.34295765, 0.15071863, -0.06619896, -0.084465064, 0.31909832, 0.015414661, 0.14930317, -0.11295768) * go_0(1.0, 0.0);
    result += mat4(0.24530606, 0.25526014, 0.09971985, -0.07749641, -0.2361951, -0.07997673, 0.03617294, 0.02959561, -0.4498983, -0.014073485, -0.20587012, 0.06396779, 0.1262825, 0.027433183, 0.14469334, 0.011538011) * go_0(1.0, 1.0);
    result += mat4(-0.038572453, -0.023108613, -0.039481267, -0.012160024, -0.004521989, -0.028665857, 0.04295255, 0.10580258, 0.05439479, -0.072261885, 0.11030243, 0.08934696, 0.09133867, 0.017547369, 0.097613186, 0.05491059) * go_1(-1.0, -1.0);
    result += mat4(-0.09972817, 0.057730395, 0.12665828, 0.32861367, -0.16186063, 0.0745509, 0.2394045, -0.08687853, -0.034404907, -0.05843572, 0.0684561, -0.1355754, 0.19248672, -0.60372186, 0.12583947, 0.4388962) * go_1(-1.0, 0.0);
    result += mat4(0.10341107, 0.061113223, 0.08773817, -0.082504354, -0.16612078, 0.2681751, 0.019737698, -0.17122322, -0.135949, 0.3048101, 0.087803006, 0.11373851, 0.013192192, -0.27022064, 0.35529897, -0.15321451) * go_1(-1.0, 1.0);
    result += mat4(-0.032835662, 0.11123062, -0.11322452, -0.17300649, 0.04680824, 0.12849288, 0.17269878, -0.048671383, 0.05189037, -0.009078046, 0.22105052, 0.013008137, -0.009738674, 0.15391739, 0.20969556, 0.14189166) * go_1(0.0, -1.0);
    result += mat4(-0.47377753, 0.3038031, 0.18604809, 0.1931698, -0.2964668, -0.12287907, -0.7107761, 0.26619422, -0.33923018, 0.19200724, 0.013786281, -0.17496964, 0.079325035, -0.3694445, 0.0054486147, -0.33018264) * go_1(0.0, 0.0);
    result += mat4(0.14903802, -0.028043179, 1.5238678e-05, 0.021232028, 0.16025065, 0.14746875, -0.22831628, -0.12177345, 0.038778774, 0.32188168, -0.042017702, 0.27155936, 0.17920609, 0.04099755, 0.28527525, 0.074623376) * go_1(0.0, 1.0);
    result += mat4(0.057019282, -0.112741895, 0.030361209, 0.14567861, 0.056265317, -0.01573537, -0.06707608, 0.016657263, 0.09829025, -0.026795063, 0.023042196, 0.09438241, -0.025483066, -0.052787006, 0.19730279, 0.021218104) * go_1(1.0, -1.0);
    result += mat4(0.19868211, -0.01531125, 0.108596824, -0.035456363, 0.0033609823, 0.057961613, -0.013726211, 0.101742364, 0.33357215, 0.14468077, 0.29711527, -0.24662566, -0.119014986, -0.1899639, 0.11246697, -0.0035374009) * go_1(1.0, 0.0);
    result += mat4(-0.05602109, -0.15539522, 0.010730943, 0.057116497, -0.02037749, 0.084210664, -0.028235348, 0.10574697, 0.056925274, 0.07922333, -0.090088, 0.1615985, -0.0044301567, -0.089945644, 0.024176618, -0.041844133) * go_1(1.0, 1.0);
    result += vec4(0.0015292584, -0.043625206, -0.09429898, -0.06280405);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_4_tf
//!SAVE conv2d_5_tf
//!WIDTH conv2d_4_tf.w
//!HEIGHT conv2d_4_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_4_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_4_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(0.06051604, -0.028152643, -0.21418124, 0.13032125, 0.42565975, -0.09571944, -0.34494513, 0.30004, -0.073245734, -0.028659137, 0.0032105136, -0.05009555, -0.048971225, 0.04814533, 0.002843805, -0.046224426) * go_0(-1.0, -1.0);
    result += mat4(-0.07495975, 0.018714864, 0.21229684, -0.13614887, 0.79988647, -0.0697328, 0.38232988, 0.24165109, 0.25947478, -0.0009418982, -0.17369923, 0.10007766, 0.024117598, 0.028611807, 0.15090801, -0.06344829) * go_0(-1.0, 0.0);
    result += mat4(-0.07982219, 0.0900347, 0.007609254, -0.0034791247, 0.013611781, -0.13560618, 0.09685799, 0.06276075, 0.134693, -0.14370437, -0.25175703, -0.0016138123, -0.0075672898, -0.13325731, -0.061100446, 0.0059743375) * go_0(-1.0, 1.0);
    result += mat4(-0.039018434, -0.19668463, -0.43018532, 0.31886247, 0.4965479, 0.114569925, 0.19110382, 0.27343535, 0.0707728, -0.11877004, -0.25827697, 0.37012872, 0.1474777, 0.07056952, -0.14965728, 0.061595406) * go_0(0.0, -1.0);
    result += mat4(0.506543, -0.16268773, 0.455319, -0.0702646, 0.70102173, -0.14041683, 0.70184857, 0.4817842, -0.3389246, -0.14463086, 0.13763213, -1.1259074, 0.47722015, 0.38352612, -0.04293366, -0.5604627) * go_0(0.0, 0.0);
    result += mat4(0.17606944, 0.15897374, 0.13499324, 0.29241478, -0.032824475, 0.11128662, -0.22204424, -0.051803727, 0.013195331, -0.42040786, -0.3950585, 0.70745844, 0.38646924, -0.19080774, -0.15171832, -0.10742828) * go_0(0.0, 1.0);
    result += mat4(-0.039278325, 0.18421806, -0.044948544, 0.07902063, -0.2149251, 0.09913459, -0.09743655, -0.26899317, -0.002695496, -0.07554527, -0.22373366, 0.17830558, -0.047994815, -0.06789183, -0.06755918, -0.104452066) * go_0(1.0, -1.0);
    result += mat4(-0.0493473, -0.30411786, -0.056439694, -0.06582185, -0.21309847, 0.100670904, -0.22966193, -0.045954112, 0.12728062, -0.25081897, -0.094699375, -0.4036555, 0.060854495, -0.64373237, -0.21522263, -0.6683476) * go_0(1.0, 0.0);
    result += mat4(0.063481025, 0.11744312, -0.043330096, 0.33817932, -0.06679828, -0.23207302, -0.10188898, -0.10590511, 0.058780864, 0.047292337, -0.11834696, 0.10076128, -0.036641665, 0.30200714, -0.0002892557, -0.10303763) * go_0(1.0, 1.0);
    result += mat4(-0.10842604, 0.042055763, 0.29702973, -0.07409644, -0.030164458, -0.012098744, -0.06396587, -0.08787527, 0.051854923, 0.12997511, 0.11468497, 0.15022379, 0.007814715, 0.014517445, 0.025484756, 0.01078619) * go_1(-1.0, -1.0);
    result += mat4(-0.29229385, 0.040265664, -0.15376821, 0.075579196, -0.05593569, -0.045405343, 0.12099204, 0.1571252, 0.17841713, 0.04673325, 0.14550509, 0.08603346, -0.049786013, 0.06121843, -0.16273825, -0.13857752) * go_1(-1.0, 0.0);
    result += mat4(0.06903744, 0.2628764, -0.13582836, -0.35678583, -0.13821034, -0.019381443, -0.19570538, -0.09298511, 0.08965436, 0.09745909, 0.20055099, 0.024967568, 0.08144204, 0.004633625, 0.12809834, -0.009431525) * go_1(-1.0, 1.0);
    result += mat4(0.09784006, 0.010729353, 0.046643205, -0.110926524, -0.21556224, 0.00016300633, 0.122175336, 0.15004392, 0.013864355, 0.24767809, 0.13865592, 0.0155424485, -0.1450483, -0.15688781, -0.06195043, -0.13745981) * go_1(0.0, -1.0);
    result += mat4(0.018991318, 0.55401963, 0.11709872, -0.028442185, -0.46035343, -0.10215539, -0.60193926, 0.47882316, -0.23346989, 0.037200127, 0.22814943, -0.08231696, -0.36430013, -0.011152757, 0.48752213, 0.29796222) * go_1(0.0, 0.0);
    result += mat4(-0.07258066, -0.023222538, 0.23230423, -0.30317304, 0.03942911, -0.06899803, 0.23778579, 0.07418621, -0.17443737, 0.33387753, 0.007354842, -0.123447575, -0.1745315, 0.11071779, -0.11949625, -0.22832453) * go_1(0.0, 1.0);
    result += mat4(-0.024909232, -0.0308135, 0.12170621, -0.13298757, 0.045828197, -0.1532345, -0.06633672, 0.23591088, 0.04964077, 0.14091493, 0.038343724, -0.029780807, 0.05762822, -0.048930667, -0.02434709, 0.07109019) * go_1(1.0, -1.0);
    result += mat4(-0.16039175, 0.3004474, -0.17278233, 0.13677922, 0.18838613, 0.15054552, 0.32901475, -0.1288333, 0.26378244, -0.05119892, 0.34533516, 0.25180495, 0.19452183, 0.0843233, -0.08029368, 0.39877903) * go_1(1.0, 0.0);
    result += mat4(-0.07097129, -0.26492423, -0.055032317, -0.093516104, -0.11795062, 0.04086253, -0.07989471, 0.059686553, 0.09378249, 0.45851848, 0.2510942, 0.19599153, 0.019765077, -0.02920918, -0.04125142, -0.13859107) * go_1(1.0, 1.0);
    result += vec4(0.04400571, -0.04015565, 0.0140529545, 0.05474095);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_5_tf
//!SAVE conv2d_6_tf
//!WIDTH conv2d_5_tf.w
//!HEIGHT conv2d_5_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_5_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_5_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.014236042, -0.0031431736, -0.1551387, 0.12515116, -0.28528872, 0.36161992, 0.15750743, -0.17111474, 0.13792591, -0.0657419, -0.17471549, 0.14650472, 0.034169197, -0.019157575, 0.23520657, -0.20358163) * go_0(-1.0, -1.0);
    result += mat4(0.02015035, 0.12993371, 0.11199667, -0.09854378, 0.5001741, 0.03462961, 0.24919736, 0.08505297, -0.20902094, -0.24141377, -0.15360375, 0.049974803, -0.037157424, -0.048510186, 0.20106035, -0.118480384) * go_0(-1.0, 0.0);
    result += mat4(0.086798504, -0.009607818, 0.034812123, -0.005187592, 0.0351509, 0.021755, -0.04996161, -0.041231696, 0.0020545553, 0.015730752, -0.07507172, 0.018597523, -0.02393343, 0.07624775, 0.03892451, -0.0025574185) * go_0(-1.0, 1.0);
    result += mat4(0.035725456, 0.06809103, 0.51926994, -0.39983147, -0.16402833, -0.1243394, -0.25922915, 0.28285915, 0.15959994, -0.2351732, 0.2650535, -0.30193794, -0.11468332, 0.050777763, -0.51894253, 0.4408367) * go_0(0.0, -1.0);
    result += mat4(-0.27042082, 0.22243942, 0.14902467, 0.38428563, 0.46612173, 0.5169912, -0.22330502, -0.11300288, -0.36141354, 0.0668681, 0.2984152, 0.1275798, -0.24121419, 0.2952039, -0.45109174, -0.3822957) * go_0(0.0, 0.0);
    result += mat4(0.26543504, -0.05742226, -0.052103903, -0.013124308, -0.14358385, -0.04024543, 0.07665455, -0.012301872, -0.18752757, -0.03913891, 0.038205814, -0.006583095, -0.25550908, -0.25725332, -0.12454206, -0.0058936924) * go_0(0.0, 1.0);
    result += mat4(-0.0018946569, 0.019746022, -0.13080788, 0.11450627, -0.013743845, -0.027179785, -0.14425103, 0.07109661, 0.023703793, 0.086905524, 0.03151253, 0.0132474145, 0.041018624, 0.04548913, 0.2718715, -0.20008296) * go_0(1.0, -1.0);
    result += mat4(-0.076830454, 0.11652955, 0.5068201, -0.3082819, 0.058615055, -0.006765798, -0.057522714, 0.049981344, -0.006897243, -0.21763432, 0.16896053, -0.21176189, -0.061227098, 0.03566485, 0.08901554, -0.050980624) * go_0(1.0, 0.0);
    result += mat4(0.02327798, 0.07662976, 0.034811985, -0.03238033, -0.0021881019, -0.030997375, -0.069672935, 0.04040273, -0.1217442, 0.104173124, 0.09862539, 0.020557549, -0.022286594, 0.10287763, -0.021694934, 0.07542515) * go_0(1.0, 1.0);
    result += mat4(0.124069154, -0.08579466, -0.07816314, 0.11332851, -0.034682628, -0.11038275, 0.04750615, -0.096100725, 0.039588403, -0.15149672, -0.05529172, 0.034304325, -0.022520235, -0.05023852, -0.2674731, 0.21886522) * go_1(-1.0, -1.0);
    result += mat4(-0.1948599, -0.14946899, -0.39548838, 0.18042913, -0.007919619, 0.19826505, 0.23789087, 0.009140256, 0.11857748, 0.18215668, 0.13606293, -0.09209675, -0.080678545, -0.020431137, -0.07728839, -0.051353537) * go_1(-1.0, 0.0);
    result += mat4(-0.07616472, -0.0032800382, -0.045657665, -0.039144326, -0.37786487, -0.08877774, 0.053579114, -0.070886396, 0.011311804, 0.107276045, 0.013236154, 0.009832061, 0.08292063, 0.12258811, 0.0005569043, -0.009806432) * go_1(-1.0, 1.0);
    result += mat4(-0.28062925, 0.15946878, -0.1021801, -0.06471589, -0.26999477, 0.21230288, -0.14243907, 0.2555922, -0.09608517, 0.26339412, 0.20891234, -0.23538485, 0.33958244, -0.12569186, 0.43289876, -0.33462036) * go_1(0.0, -1.0);
    result += mat4(0.16265294, 0.2625464, -0.34452894, 0.2233622, 0.13850005, -0.42999864, -0.5385177, -0.11035979, 0.51662, -0.78238726, -0.09422375, 0.83759475, 0.44468537, 0.14301361, 0.108906105, 1.1596143) * go_1(0.0, 0.0);
    result += mat4(-0.73757625, -0.12369605, 0.23523071, 0.006587637, -0.15445381, 0.22757277, 0.052819528, 0.10183905, -0.07912228, -0.16998893, -0.13360223, 0.014348178, -0.17778571, -0.41047302, 0.10241381, -0.08526306) * go_1(0.0, 1.0);
    result += mat4(0.14712952, 0.048995696, 0.05299946, -0.06817572, 0.1498064, -0.079825334, 0.40354064, -0.31789717, -0.1998377, 0.00955295, -0.32318407, 0.30898204, -0.039571725, -0.026203401, -0.16292085, 0.08574385) * go_1(1.0, -1.0);
    result += mat4(-0.6353329, -0.56000775, -0.17279743, 0.18198174, -0.19555812, 0.056538377, 0.34365895, -0.07799055, 0.19011354, -0.13952748, 0.029196098, -0.19596763, -0.069196045, -0.17402656, 0.07948411, -0.016226962) * go_1(1.0, 0.0);
    result += mat4(0.25592864, 0.083498634, -0.28515807, 0.10789751, 0.0043962947, 0.07085363, 0.048724182, -0.025131436, -0.0049440865, -0.033094388, -0.032935806, 0.04266025, 0.20026933, 0.0927841, -0.006839351, -0.013012285) * go_1(1.0, 1.0);
    result += vec4(0.02021373, 0.0014037411, 0.0012718709, 0.017278494);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(M)-Conv-4x1x1x56
//!HOOK MAIN
//!BIND conv2d_tf
//!BIND conv2d_1_tf
//!BIND conv2d_2_tf
//!BIND conv2d_3_tf
//!BIND conv2d_4_tf
//!BIND conv2d_5_tf
//!BIND conv2d_6_tf
//!SAVE conv2d_last_tf
//!WIDTH conv2d_tf.w
//!HEIGHT conv2d_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define g_0 (max((conv2d_tf_tex(conv2d_tf_pos)), 0.0))
#define g_1 (max(-(conv2d_tf_tex(conv2d_tf_pos)), 0.0))
#define g_2 (max((conv2d_1_tf_tex(conv2d_1_tf_pos)), 0.0))
#define g_3 (max(-(conv2d_1_tf_tex(conv2d_1_tf_pos)), 0.0))
#define g_4 (max((conv2d_2_tf_tex(conv2d_2_tf_pos)), 0.0))
#define g_5 (max(-(conv2d_2_tf_tex(conv2d_2_tf_pos)), 0.0))
#define g_6 (max((conv2d_3_tf_tex(conv2d_3_tf_pos)), 0.0))
#define g_7 (max(-(conv2d_3_tf_tex(conv2d_3_tf_pos)), 0.0))
#define g_8 (max((conv2d_4_tf_tex(conv2d_4_tf_pos)), 0.0))
#define g_9 (max(-(conv2d_4_tf_tex(conv2d_4_tf_pos)), 0.0))
#define g_10 (max((conv2d_5_tf_tex(conv2d_5_tf_pos)), 0.0))
#define g_11 (max(-(conv2d_5_tf_tex(conv2d_5_tf_pos)), 0.0))
#define g_12 (max((conv2d_6_tf_tex(conv2d_6_tf_pos)), 0.0))
#define g_13 (max(-(conv2d_6_tf_tex(conv2d_6_tf_pos)), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.0067711817, 0.08160003, 0.0247279, 0.03084815, -0.026977416, -0.02120602, -0.025078611, -0.029852165, -0.011627478, -0.012742972, 0.022736797, -0.0028815821, -0.007515677, 0.0172887, -0.023259213, 0.009608947) * g_0;
    result += mat4(-0.028660107, -0.014015208, -0.027838672, -0.013171922, 0.0029435428, 0.027047642, -0.017478354, 0.022834882, -0.037572853, -0.0034044068, -0.0149029335, -0.013362301, 0.009827443, -0.015742151, -0.0074795415, -0.0022266617) * g_1;
    result += mat4(-0.07579662, -0.039754186, -0.066026606, -0.046816852, 0.1099032, 0.043956704, 0.073109835, 0.04680284, -0.06896613, -0.008838632, -0.044584926, -0.01319039, -0.0021152915, -0.04503326, 0.027061926, -0.028334105) * g_2;
    result += mat4(0.15458213, 0.059769996, 0.09327123, -0.028782733, 0.023459995, -0.15390377, -0.13432898, -0.1127775, 0.072764635, -0.0020463336, 0.034736466, -0.0012086042, -0.05847183, -0.029952323, 0.052969377, 0.09590908) * g_3;
    result += mat4(-0.07476772, -0.016574614, 0.04131183, 0.017335678, 0.009654406, 0.072183535, -0.002266456, 0.086873695, 9.310129e-05, 0.0056416965, -0.004188391, 0.023132093, -0.05183336, -0.025825873, -0.03684392, -0.0075729224) * g_4;
    result += mat4(0.00878842, 0.03869637, -0.035759524, 0.003345386, -0.064184256, -0.034568302, -0.06672922, -0.0686381, -0.06794392, -0.10685906, 0.04679947, -0.012535639, 0.006932529, -0.007783515, 0.109123886, 0.13804391) * g_5;
    result += mat4(-0.03160699, 0.050473, -0.09030729, 0.0649397, 0.11466501, 0.17912874, -0.0081851315, 0.052244574, 0.051632743, 0.061941486, 0.06546816, 0.12174249, -0.05104755, -0.018193979, -0.032196652, -0.035292786) * g_6;
    result += mat4(0.013612735, -0.0024100312, -0.068611205, -0.07369285, -0.019647537, -0.066944756, -0.010012875, -0.06785739, -0.062246565, -0.087313406, -0.044278186, -0.09368995, 0.052555013, 0.13604961, 0.05645059, 0.08763303) * g_7;
    result += mat4(0.04218486, -0.05028401, 0.059086576, -0.03545452, 0.027737848, 0.0043074046, 0.0011001764, -0.073026665, -0.04094988, 0.044061556, -0.009812515, 0.06841999, -0.06612581, 0.037223976, -0.07759491, -0.04356598) * g_8;
    result += mat4(-0.027558247, 0.014248466, -0.019813016, -0.058107473, -0.016717663, -0.020424338, 0.0053625097, -0.009917319, 0.013678771, 0.0113340765, 0.0061787106, -0.036083996, -0.020179711, -0.011310535, 0.054827053, -0.0008278952) * g_9;
    result += mat4(0.028690035, -0.012079616, 0.11931408, -0.048533775, 0.069336995, 0.0049852817, 0.013774468, 0.035233382, -0.07384821, 0.0003354423, -0.0059171803, -0.04503906, 0.08727279, 0.005138857, -0.17724465, 0.055782065) * g_10;
    result += mat4(-0.20744391, 0.24348328, -0.3145766, 0.17026486, -0.022870807, -0.01648648, -0.05912279, -0.012555373, -0.066004686, 0.03182394, 0.16285324, -0.1221846, -0.31816196, 0.007928748, 0.43180224, -0.015949022) * g_11;
    result += mat4(0.16363169, 0.14781676, -0.2377973, -0.1571377, -0.09038187, 0.0046504294, 0.033955004, -0.051421452, 0.046735536, 0.006827522, -0.121338, 0.12671822, 0.15833299, -0.1858712, -0.1942371, 0.17336044) * g_12;
    result += mat4(-0.018145572, -0.015550516, 0.044410378, 0.046016492, 0.084021375, 0.05327457, -0.008270992, -0.045435544, 0.07185879, -0.131923, 0.26721445, -0.26745328, -0.07093472, 0.042701527, 0.13793674, -0.095621444) * g_13;
    result += vec4(0.016836504, 0.010161949, 0.021351453, 0.01278978);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-CNN-x2-(M)-Depth-to-Space
//!HOOK MAIN
//!BIND MAIN
//!BIND conv2d_last_tf
//!SAVE MAIN
//!WIDTH conv2d_last_tf.w 2 *
//!HEIGHT conv2d_last_tf.h 2 *
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
vec4 hook() {
    vec2 f0 = fract(conv2d_last_tf_pos * conv2d_last_tf_size);
    ivec2 i0 = ivec2(f0 * vec2(2.0));
    float c0 = conv2d_last_tf_tex((vec2(0.5) - f0) * conv2d_last_tf_pt + conv2d_last_tf_pos)[i0.y * 2 + i0.x];
    float c1 = c0;
    float c2 = c1;
    float c3 = c2;
    return vec4(c0, c1, c2, c3) + MAIN_tex(MAIN_pos);
}
\`;

  // https://github.com/bloc97/Anime4K/blob/v4.0.1/glsl/Upscale%2BDenoise/Anime4K_Upscale_Denoise_CNN_x2_M.glsl
  const ANIME4K_DENOISE_M = String.raw\`
// MIT License

// Copyright (c) 2019-2021 bloc97
// All rights reserved.

// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:

// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(M)-Conv-4x3x3x3
//!HOOK MAIN
//!BIND MAIN
//!SAVE conv2d_tf
//!WIDTH MAIN.w
//!HEIGHT MAIN.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (MAIN_texOff(vec2(x_off, y_off)))
vec4 hook() {
    vec4 result = mat4(-0.029052526, 0.059789784, -0.024398074, 0.06907132, 0.18920785, -0.12923062, 0.0766382, -0.12048348, -0.017786544, 0.06251133, -0.068393864, 0.056690093, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, -1.0);
    result += mat4(0.14032267, -0.077691495, -0.009036259, -0.13049065, 0.20954624, 0.023231741, -0.2759354, 0.49927905, 0.039609738, -0.092625424, 0.09426452, -0.2246486, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 0.0);
    result += mat4(-0.023119625, 0.046549924, 0.073033765, 0.03727065, 0.04498207, 0.024455868, 0.17602317, -0.3150503, 0.019985953, 0.03670126, 0.0071220254, 0.107966185, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 1.0);
    result += mat4(0.111121014, -0.084099665, 0.12595509, -0.048271902, -0.007799661, 0.04831373, 0.11868961, 0.11607051, 0.05169621, -0.050569464, 0.120362274, 0.034607537, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, -1.0);
    result += mat4(-0.41167754, -0.44940078, 0.35485214, 0.58048695, -1.0151424, -0.70137614, 0.38405335, 0.37337455, -0.096364655, -0.14538667, 0.17917591, 0.32259464, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 0.0);
    result += mat4(0.06378494, -0.040756933, -0.4773648, -0.47702238, 0.1803328, -0.21388084, -0.5509359, -0.6491179, -0.048081584, -0.0025129975, -0.28561604, -0.22229671, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 1.0);
    result += mat4(-0.037024107, 0.016497454, -0.05315267, -0.023392007, 0.1840294, 0.12675077, 0.037417043, -0.022394283, -0.028192522, -0.016344562, -0.07269005, -0.04747136, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, -1.0);
    result += mat4(0.039480202, 0.5577544, -0.117326505, 0.06622856, -0.038784727, 0.65673745, -0.109742545, 0.22294083, 0.00038519394, 0.24552485, -0.07008514, 0.00029412706, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 0.0);
    result += mat4(-0.009279719, -0.031882852, 0.14124188, -0.0759899, -0.024016602, 0.15252088, 0.13614258, -0.09961189, 0.05446014, -0.03827061, 0.11210173, -0.028823104, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 1.0);
    result += vec4(0.012836382, -0.0062823873, -0.03165346, -0.0017501811);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_tf
//!SAVE conv2d_1_tf
//!WIDTH conv2d_tf.w
//!HEIGHT conv2d_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.06215308, -0.054471835, 0.1285146, 0.037585296, -0.14467795, 0.0057610427, 0.006528968, 0.18607244, 0.03762581, -0.121003255, 0.0827445, 0.076479666, 0.07540097, 0.16371846, -0.18786757, -0.12048073) * go_0(-1.0, -1.0);
    result += mat4(-0.11520603, -0.22384967, 0.0970881, 0.045122143, -0.40358877, 0.12487416, -0.4489702, 0.04854906, -0.08240888, -0.0058777514, 0.19108902, 0.042189106, -0.07843178, 0.0012592699, -0.11303816, -0.1118517) * go_0(-1.0, 0.0);
    result += mat4(0.29387334, 0.08150406, -0.06009834, 0.07054583, -0.146034, 0.04053809, 0.23284695, -0.08233496, 0.0957811, 0.20221621, 0.13570721, -0.081069246, -0.031743366, -0.038912926, -0.059060514, 0.05190416) * go_0(-1.0, 1.0);
    result += mat4(0.18404631, -0.034244366, -0.13406059, 0.2242061, -0.23668705, -0.10359684, -0.09689738, -0.04932347, -0.0020525968, 0.15236467, -0.2634303, -0.029878438, 0.3283669, 0.09891668, -0.46656898, -0.03271751) * go_0(0.0, -1.0);
    result += mat4(-0.1824976, -1.0545974, 0.93027455, -0.13887188, 0.3128633, -0.2734884, -0.831517, -0.18065166, -0.2119423, 0.19241124, -0.13313763, -0.10523897, 0.2675327, -0.06853148, 0.007885104, 0.26000848) * go_0(0.0, 0.0);
    result += mat4(-0.18109167, -0.019768981, -0.14131357, -0.3181756, 0.22158594, 0.1431138, -0.12970252, -0.011459096, -0.03742945, 0.2316056, -0.054623842, -0.09360549, 0.10176328, -0.108150974, 0.122787155, 0.07614884) * go_0(0.0, 1.0);
    result += mat4(-0.02370754, -0.10264054, 0.030659392, 0.056694325, 0.034085, -0.0538203, 0.09111551, 0.0063995267, 0.0835243, -0.06623529, 0.20924146, 0.09457414, 0.27925664, 0.049511474, -0.22062886, 0.03312504) * go_0(1.0, -1.0);
    result += mat4(0.17009354, 0.34391564, -0.1680695, -0.051450633, -0.044037253, -0.1412577, 0.01097572, -0.049040757, 0.104024716, -0.34571946, 0.5213214, -0.17010914, -0.016452854, 0.3303069, -0.22249438, 0.23866816) * go_0(1.0, 0.0);
    result += mat4(0.20491506, 0.20098424, 0.015425732, -0.033999693, -0.0111842435, 0.09945295, -0.025766203, 0.17068656, 0.049262784, 0.0077788536, 0.068585835, 0.19229786, -0.013048818, 0.04877973, 0.024053875, -0.06846659) * go_0(1.0, 1.0);
    result += mat4(0.14208305, 0.09790381, -0.008420949, -0.016165754, 0.02445528, 0.08700781, 0.046639573, -0.22105917, -0.08529265, 0.06606378, 0.0947481, 0.08149193, -0.0959293, -0.037756894, -0.008136973, 0.046241503) * go_1(-1.0, -1.0);
    result += mat4(0.2577669, 0.13766493, 0.021107635, 0.018978242, 0.452542, 0.25566816, -0.68909633, 0.03804329, 0.06771752, 0.07894156, 0.22501312, -0.047511246, 0.00040517355, -0.0202232, -0.27541754, -0.040150844) * go_1(-1.0, 0.0);
    result += mat4(-0.30176973, -0.15739526, -0.038548045, -0.07003333, 0.32053417, 0.025467036, -0.044913124, 0.20454903, 0.12475206, -0.03966162, 0.07139637, 0.12101497, -0.10777517, -0.062379625, 0.06598757, -0.14795317) * go_1(-1.0, 1.0);
    result += mat4(0.12068516, 0.0026514034, -0.055378057, -0.0976728, 0.15887645, 0.15590422, 0.076294206, -0.15417404, -0.16548084, -0.18422292, -0.1670212, 0.041155312, -0.11765263, 0.16991171, -0.21535093, 0.01542368) * go_1(0.0, -1.0);
    result += mat4(-0.37845853, 0.5732961, 0.114283465, 0.14638355, -0.109194644, 0.087304994, -0.15938401, 0.58242995, -0.025850652, 0.02730721, -0.48582682, -0.2547883, 0.1899583, 0.24296008, -0.8162976, 0.018036429) * go_1(0.0, 0.0);
    result += mat4(0.1633212, -0.117295206, 0.021892091, 0.07762347, -0.09726402, -0.1364192, 0.10752197, 0.42020246, 0.06665656, -0.10822656, 0.1337331, 0.0552859, 0.04700212, 0.108017646, -0.2009353, -0.0435288) * go_1(0.0, 1.0);
    result += mat4(-0.045603696, 0.05774526, -0.0071174325, 0.24119262, -0.06899063, 0.016012343, 0.009982042, -0.19038968, -0.17796072, -0.12510185, 0.22739507, -0.1805478, -0.100294635, 0.017557602, 0.039842658, 0.13116726) * go_1(1.0, -1.0);
    result += mat4(0.0131523665, -0.20472725, 0.121814765, -0.17769355, 0.097669855, 0.09648846, -0.072887406, 0.22992326, -0.019087939, 0.35375193, -0.057155706, 0.17699116, 0.030690158, -0.423475, 0.03703492, -0.03429164) * go_1(1.0, 0.0);
    result += mat4(-0.12143413, -0.018402342, 0.04536776, -0.12743106, 0.03355068, -0.09694192, 0.09913357, -0.036602203, 0.11038047, 0.13236065, 0.12966877, -0.10163848, 0.0030612876, -0.116145626, 0.045318183, 0.11492169) * go_1(1.0, 1.0);
    result += vec4(0.05657016, -0.04848861, 0.10297782, -0.0076417355);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_1_tf
//!SAVE conv2d_2_tf
//!WIDTH conv2d_1_tf.w
//!HEIGHT conv2d_1_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.088122115, -0.009916053, -0.124469265, -0.032139737, -0.13709281, 0.09177288, -0.06794775, -0.03962873, 0.17613642, -0.11064388, 0.2531882, -0.3817648, -0.1172188, -0.042132895, -0.098772734, -0.114560865) * go_0(-1.0, -1.0);
    result += mat4(0.18876404, -0.14613804, 0.23869626, 0.06580185, -0.13533239, 0.25754455, -0.29734856, 0.028218834, -0.39304733, -0.14716247, 0.19408274, -0.18518063, -0.31482637, -0.1508887, -0.3841371, 0.021975968) * go_0(-1.0, 0.0);
    result += mat4(-0.22316615, -0.0923483, 0.16932568, -0.13138154, 0.139829, 0.010975908, -0.0587337, -0.054484393, -0.13758336, -0.030077504, -0.050642505, -0.14933856, -0.040563874, -0.030220931, 0.2867556, 0.17022403) * go_0(-1.0, 1.0);
    result += mat4(0.12611523, -0.07087836, 0.08281469, 0.024588918, -0.023549056, -0.13102995, 0.17571726, 0.0740372, -0.3167631, 0.17491543, 0.4459055, -0.4687942, -0.19755729, 0.03723031, -0.06757113, 0.03502462) * go_0(0.0, -1.0);
    result += mat4(0.12098187, 0.12341856, -0.061940372, 0.7251308, 0.055730965, -0.5169302, 0.37959704, -0.08753306, -0.45700142, -0.4960699, 0.1690022, -0.40233734, 0.0262836, -0.13345262, 0.11002605, -0.16773209) * go_0(0.0, 0.0);
    result += mat4(-0.20428565, 0.117523015, -0.044863444, -0.1770644, 0.22925, 0.029694336, -0.23891294, 0.039587863, -0.11235541, -0.23890465, 0.037618574, -0.039127905, 0.14058869, 0.020599412, -0.074353516, 0.12343045) * go_0(0.0, 1.0);
    result += mat4(-0.04680316, -0.049870726, 0.06975308, -0.21486782, -0.08177838, 0.09760846, -0.031408366, 0.13881667, -0.14650045, 0.29182404, -0.080848776, -0.25525567, 0.018876432, -0.015662232, -0.016014043, -0.08435915) * go_0(1.0, -1.0);
    result += mat4(-0.100864016, -0.24647528, -0.007994345, 0.13047779, 0.14746517, 0.25517163, 0.054900885, -0.07251866, -0.29500577, -0.03758923, 0.05514366, -0.058372885, -0.03055354, -0.062586576, 0.017739896, 0.08644674) * go_0(1.0, 0.0);
    result += mat4(-0.029502464, -0.08905223, 0.0047584837, -0.09646073, 0.044714086, 0.15522493, -0.070930906, -0.026954453, 0.057949875, -0.017211404, -0.00566463, -0.0050975676, 0.0050182147, -0.010722001, 0.011812942, -0.04698445) * go_0(1.0, 1.0);
    result += mat4(0.18863353, -0.11575336, 0.26541254, -0.15280409, 0.14376, -0.05783716, 0.08554402, 0.27605456, 0.004611954, 0.074173525, -0.07963756, 0.082979314, 0.099553905, -0.06539344, 0.4330784, 0.07996894) * go_1(-1.0, -1.0);
    result += mat4(-0.31001288, 0.035875235, 0.049856357, -0.09614268, 0.23397788, -0.12425775, 0.45108303, 0.27973723, 0.0753222, 0.11388394, -0.043821793, -0.05610102, -0.06536777, 0.009822641, 0.7956708, -0.05798737) * go_1(-1.0, 0.0);
    result += mat4(0.19827974, 0.010130333, -0.13153136, 0.11593003, -0.15762039, -0.0040722084, 0.20404483, 0.28999883, 0.08152756, 0.07773477, 0.019730574, 0.0123460535, -0.034676805, -0.19133334, 0.01860159, -0.12945038) * go_1(-1.0, 1.0);
    result += mat4(-0.1861255, 0.039945368, 0.28345293, -0.17425321, 0.36748698, 0.03729066, -0.35957313, 0.11234573, -0.07122196, 0.012845119, -0.09049443, 0.10106711, 0.07425845, -0.14626606, 0.46169114, -0.2652126) * go_1(0.0, -1.0);
    result += mat4(-0.6222811, -0.08538015, 0.023319554, -0.7206892, -0.33495513, 0.2960924, -0.033479776, -0.29255456, 0.29802337, 0.47570458, 0.012769826, 0.19874385, -0.25652033, -0.4018595, 0.3055839, 0.1881051) * go_1(0.0, 0.0);
    result += mat4(0.32152474, 0.0024920676, -0.113435976, 0.14440896, -0.287736, 0.0251382, 0.28160754, 0.02769615, 0.067614004, 0.0832741, -0.095353454, -0.19792004, -0.40394694, -0.24224225, 0.3224996, 0.030300485) * go_1(0.0, 1.0);
    result += mat4(0.0045148246, -0.04621849, -0.026470715, 0.0588576, 0.14559188, 0.037437905, -0.13778603, 0.08173416, 0.033548757, -0.015654223, 0.15016593, 0.07761835, -0.016546778, 0.02640291, 0.112717085, 0.020371364) * go_1(1.0, -1.0);
    result += mat4(0.114227325, -0.0405595, -0.11662477, 0.014747093, 0.11170598, 0.58740836, -0.27560827, -0.1848705, -0.02491223, -0.15605451, 0.0028677192, -0.11290364, -0.12331832, -0.3191161, 0.3505101, 0.15236251) * go_1(1.0, 0.0);
    result += mat4(0.21131381, 0.13965495, -0.103683874, 0.26049778, -0.010777816, 0.015093082, 0.13207617, 0.14064828, -0.007847294, 0.025702007, -0.082993574, -0.04923462, -0.052900862, -0.006775377, 0.1432969, 0.09598549) * go_1(1.0, 1.0);
    result += vec4(0.08015534, 0.10264796, -0.031173404, 0.21282151);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_2_tf
//!SAVE conv2d_3_tf
//!WIDTH conv2d_2_tf.w
//!HEIGHT conv2d_2_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.13262276, 0.18682314, -0.1433667, -0.0061677806, -0.15057871, -0.15389217, 0.40721065, -0.082456455, 0.028175479, -0.06136406, 0.13517159, -0.0066659097, -0.03311807, -0.056219388, 0.066265404, -0.017012158) * go_0(-1.0, -1.0);
    result += mat4(0.0652481, -0.02717338, -0.17586891, -0.1458622, 0.37166637, -0.13651049, -0.095090784, 0.1450258, -0.08856753, -0.029000161, -0.11024598, 0.14231622, 0.027118085, 0.060637098, -0.028174674, 0.020973917) * go_0(-1.0, 0.0);
    result += mat4(0.17137158, 0.015818363, -0.1761587, -0.07798954, -0.22039492, -0.08250406, 0.15350278, 0.05466543, 0.07231244, 0.124937475, -0.14530692, -0.036220204, -0.20202135, 0.16154502, -0.1472417, 0.045183204) * go_0(-1.0, 1.0);
    result += mat4(-0.06751513, 0.3630837, -0.23374555, -0.17641832, 0.23866339, -0.12625019, 0.14955078, 0.3757683, 0.25546572, -0.0009440543, -0.029705383, 0.12500505, 0.039303612, 0.02745342, 0.06280759, -0.027673393) * go_0(0.0, -1.0);
    result += mat4(-0.40253955, 0.5532656, 0.15580782, 0.23305601, 0.04307387, -0.37548792, 0.021682428, -0.14554474, -0.44655007, 0.12335231, 0.22693188, -0.19185324, -0.39905196, -0.36661598, 0.34626722, 0.3220371) * go_0(0.0, 0.0);
    result += mat4(0.13051705, -0.051269528, 0.027860573, 0.12866034, 0.095374286, 0.0072371624, 0.06641015, -0.040609945, 0.14411138, 0.03813084, 0.024812538, -0.069997884, -0.2398024, 0.16384888, 0.004522481, -0.2734798) * go_0(0.0, 1.0);
    result += mat4(-0.048976544, 0.36923414, -0.23769425, -0.02964149, 0.13426293, -0.070416726, -0.036279447, 0.21007125, -0.0062456504, 0.12307804, -0.18920022, 0.016429992, 0.091225415, -0.00714184, -0.079064, 0.050525308) * go_0(1.0, -1.0);
    result += mat4(0.007005748, -0.1929285, -0.27960134, -0.014070343, -0.012031938, -0.21320626, 0.22591045, 0.06750757, 0.038049847, -0.08933499, 0.15640227, 0.36653376, 0.11274315, 0.0015512784, -0.14319079, -0.41117874) * go_0(1.0, 0.0);
    result += mat4(0.039254356, 0.04123307, -0.14476523, 0.19676228, -0.1746638, 0.068685316, 0.19318552, -0.007086376, -0.08810745, 0.041937724, 0.1393943, 0.27539206, -0.08331265, 0.043064818, -0.02783017, -0.13006629) * go_0(1.0, 1.0);
    result += mat4(0.18761271, -0.009960496, -0.18572417, 0.010640895, 0.10240658, 0.036137953, -0.109363064, 0.05820501, -0.04092678, 0.11809751, -0.11843415, 0.11893309, -0.06356792, 0.1509876, -0.12252014, -0.0070098704) * go_1(-1.0, -1.0);
    result += mat4(-0.0012312894, 0.038436964, -0.046054237, 0.04859312, -0.4190657, 0.2529927, 0.23133701, -0.00065297337, -0.039581586, 0.00905735, 0.16532114, -0.12568031, 0.17818217, -0.28053075, 0.38509414, -0.03763847) * go_1(-1.0, 0.0);
    result += mat4(-0.0897875, 0.063593514, 0.07660054, 0.12268424, 0.21554653, -0.1025501, 0.2557211, 0.04492533, 0.10992355, -0.035215836, -0.009733763, -0.02165148, 0.08618596, -0.19276536, 0.18174514, -0.18021213) * go_1(-1.0, 1.0);
    result += mat4(-0.002999377, -0.12630916, -0.030010369, -0.2676409, -0.20229307, 0.15253967, -0.12200155, -0.1552754, -0.16193017, 0.10819683, 0.10696224, -0.1920264, -0.29354608, -0.32021165, 0.08644405, -0.16153689) * go_1(0.0, -1.0);
    result += mat4(0.49931613, -0.3669461, -0.49107462, -0.3654748, 0.32047966, 0.03246311, -0.06424334, 0.009108802, 0.2367612, -0.46587244, 0.16957493, 0.3237888, 0.93676794, 0.01834384, -0.9349752, -0.04654371) * go_1(0.0, 0.0);
    result += mat4(-0.112562165, 0.006074484, -0.12288025, -0.08560263, 0.25336134, 0.025205871, 0.25063732, 0.12370882, -0.40429187, 0.12992847, -0.2816234, 0.08179623, 0.27197668, 0.066299304, -0.12988937, 0.16257611) * go_1(0.0, 1.0);
    result += mat4(0.047864527, -0.05821779, -0.06311128, -0.0065775234, -0.065763995, 0.014864688, 0.09148591, -0.25059348, 0.008846306, -0.22123712, 0.4062609, -0.100248575, -0.50293785, -0.13373566, 0.21480446, -0.0841981) * go_1(1.0, -1.0);
    result += mat4(0.19313097, -0.061253734, -0.1801314, -0.20178059, -0.039574936, 0.08167749, 0.010974997, 0.069656976, -0.13193963, 0.35555324, 0.62686867, -0.28656846, -0.27831817, -0.0040086447, 0.4031064, 0.47767937) * go_1(1.0, 0.0);
    result += mat4(0.15396428, 0.069321476, -0.15190981, -0.24133344, 0.106151104, -0.11271092, 0.06878746, 0.14279713, -0.02006402, -0.36284852, -0.00926688, -0.39887694, -0.20926239, -0.021860912, 0.07588468, 0.2620174) * go_1(1.0, 1.0);
    result += vec4(-0.0073282495, -0.040352557, -0.063710704, 0.07255652);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_3_tf
//!SAVE conv2d_4_tf
//!WIDTH conv2d_3_tf.w
//!HEIGHT conv2d_3_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_3_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_3_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.17903937, -0.0014294779, 0.1824805, -0.19555633, -0.0052551827, -0.013796094, 0.06358042, 0.13301018, 0.008874768, 0.06605332, 0.06117636, 0.012946474, 0.048656575, 0.0060409275, -0.0671362, -0.06897735) * go_0(-1.0, -1.0);
    result += mat4(-0.16098012, 0.10772552, -0.13175552, -0.5299018, 0.068713695, -0.048258893, -0.49698257, 0.36581638, 0.21755004, -0.12125899, -0.27382872, -0.12268086, 0.014334542, 0.20573758, 0.45879167, -0.29648975) * go_0(-1.0, 0.0);
    result += mat4(0.06860283, -0.18047708, 0.024707617, 0.11900479, 0.09474589, -0.16559775, -0.054095846, -0.011377782, -0.008733984, 0.105020404, -0.040116277, -0.0022003972, 0.1453799, -0.032110006, -0.018741792, -0.12511599) * go_0(-1.0, 1.0);
    result += mat4(0.20024729, -0.01969923, -0.026999667, -0.39064395, -0.14559332, -0.11634086, -0.13226044, 0.11779975, -0.08838282, -0.0882447, -0.23166943, -0.15760234, 0.030928904, -0.032423917, 0.20324136, -0.19692755) * go_0(0.0, -1.0);
    result += mat4(0.49499384, 0.7327846, -0.6173799, -0.53821295, -0.15000962, 0.11169762, 0.6942423, 0.07956513, 0.06913002, -0.19037646, -0.19826908, 0.68080276, -0.2747096, -0.15832238, 0.47366706, 0.090432756) * go_0(0.0, 0.0);
    result += mat4(-0.18274948, 0.09204629, 0.16644076, 0.05641037, 0.03328184, -0.6218293, 0.26432592, -0.093742386, 0.33038342, -0.24853565, -0.23683667, -0.37430722, -0.20684583, -0.32283148, -0.07633969, -0.08765815) * go_0(0.0, 1.0);
    result += mat4(0.06821987, 0.06395764, -0.14685121, -0.15894371, -0.093540885, 0.057568345, -0.048376244, -0.009256543, -0.26325077, -0.03193119, -0.16857445, -0.02404981, 0.110593356, 0.042911418, 0.06626762, -0.0312436) * go_0(1.0, -1.0);
    result += mat4(0.3108626, 0.37123847, -0.082249805, -0.21339422, -0.3756041, -0.08518717, -0.16853802, 0.011641729, -0.30096757, 0.26942274, -0.08990497, -0.19451031, 0.21974437, -0.04231723, 0.26160353, -0.040834647) * go_0(1.0, 0.0);
    result += mat4(0.11795158, 0.24436565, 0.043223023, -0.0159957, -0.19689156, 0.13223267, -0.013983249, 0.09437164, -0.47648698, -0.00082660443, -0.085406005, 0.10885898, 0.104696035, -0.053257108, 0.024389362, 0.0282572) * go_0(1.0, 1.0);
    result += mat4(0.032890156, 0.0115719065, -0.01898909, -0.03034875, -0.041037276, -0.1026382, 0.03337663, 0.20108728, -0.00023235095, -0.018033072, -0.028535927, 0.07359915, 0.075182244, 0.02959868, 0.15107772, -0.09815672) * go_1(-1.0, -1.0);
    result += mat4(-0.004040557, 0.06707476, 0.039022792, 0.52437925, -0.08027356, 0.040488366, 0.035332825, 0.07683081, -0.03521227, -0.081861034, 0.090804815, 0.10580108, 0.20452882, -0.58755285, 0.04303056, 0.41562977) * go_1(-1.0, 0.0);
    result += mat4(0.09290062, 0.03495193, 0.02347216, -0.012873525, -0.076936446, 0.1453216, -0.03742271, -0.14174925, -0.058219753, 0.19095406, 0.055627216, 0.09437343, -0.010424211, -0.314692, 0.3314579, -0.053285643) * go_1(-1.0, 1.0);
    result += mat4(-0.053961687, 0.1483992, 0.042458896, -0.1966439, 0.13864957, 0.07587672, -0.06519269, 0.09530391, 0.04215073, 0.039545458, 0.21056756, 0.09972659, 0.02987125, -0.08102741, 0.07075036, 0.21867757) * go_1(0.0, -1.0);
    result += mat4(-0.5512795, 0.03104814, 0.27901977, 0.122875504, -0.2656715, 0.007895486, -0.6735937, 0.20810314, -0.31432617, 0.07420857, 0.2573659, -0.35361463, 0.19826569, -0.47774056, 0.15816487, -0.29203883) * go_1(0.0, 0.0);
    result += mat4(0.35078493, -0.07371588, -0.026663188, -0.20976657, -0.009644347, 0.037428845, -0.33933878, -0.010807704, 0.088060796, 0.16753472, -0.12296045, 0.17563403, 0.1501952, 0.07353703, 0.32531765, 0.11667607) * go_1(0.0, 1.0);
    result += mat4(0.096126616, -0.058021486, -0.03439203, 0.06868024, 0.047914367, 0.026945053, 0.04207778, 0.046023168, 0.16024022, 0.07846185, 0.004195093, 0.07272046, -0.10458233, -0.0904536, 0.16049337, 0.015941419) * go_1(1.0, -1.0);
    result += mat4(0.032256138, -0.055398785, 0.079738356, 0.113359064, 0.11975066, -0.074372105, 0.102006756, -0.011490042, 0.15155345, 0.0025528704, 0.23328577, -0.059241068, -0.067783386, -0.18220833, 0.0057692174, 0.039900843) * go_1(1.0, 0.0);
    result += mat4(-0.06173998, -0.07121991, -0.01118306, -0.063749574, -0.032665797, 0.0014987896, 0.03113169, 0.06916617, 0.0066490914, -0.052818965, -0.050131317, 0.10337558, -0.030870482, -0.14671221, 0.12152145, -0.05003445) * go_1(1.0, 1.0);
    result += vec4(-0.010524109, -0.008519857, -0.08958723, -0.07917139);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_4_tf
//!SAVE conv2d_5_tf
//!WIDTH conv2d_4_tf.w
//!HEIGHT conv2d_4_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_4_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_4_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(0.11029161, 0.027180295, -0.115622066, 0.16493714, 0.29633296, -0.11739625, -0.36390316, 0.15221693, -0.009233659, -0.062213745, -0.07184558, 0.07418268, -0.05182182, 0.0066014086, -0.006811494, -0.010030367) * go_0(-1.0, -1.0);
    result += mat4(-0.18361749, 0.08565693, 0.24127418, -0.20478591, 0.6198113, -0.17994536, -0.011840256, 0.120292775, 0.2873902, -0.019704796, -0.062267166, 0.0104749305, -0.048370067, -0.028105626, 0.11494511, -0.15941763) * go_0(-1.0, 0.0);
    result += mat4(-0.08084502, 0.10195475, -0.03200553, 0.032734055, 0.030348243, -0.028927604, 0.045914374, 0.029237835, 0.07756032, -0.06346545, -0.290196, 0.057043966, 0.13982558, -0.12195619, -0.15895663, -0.10097537) * go_0(-1.0, 1.0);
    result += mat4(-0.12018707, -0.320156, -0.4089669, 0.26015735, 0.59622765, -0.05654362, 0.28581724, 0.32069868, -0.0013007161, -0.060870633, -0.2732852, 0.2357145, 0.2137239, 0.0110256495, -0.069258444, 0.113870576) * go_0(0.0, -1.0);
    result += mat4(0.54700065, -0.072552234, 0.27267826, -0.26660076, 0.7043544, 0.18192886, 0.80024594, 0.2447395, -0.3289639, -0.2681839, 0.063631415, -1.0118654, 0.45691678, 0.42904988, -0.2301862, -0.6652257) * go_0(0.0, 0.0);
    result += mat4(0.19215634, 0.030154131, 0.07679603, 0.50318545, 0.056434657, 0.028623195, -0.14471184, -0.13905096, -0.03254216, -0.1191584, -0.18907212, 0.49208716, 0.5069476, -0.1490824, -0.104480386, -0.06595394) * go_0(0.0, 1.0);
    result += mat4(-0.08893682, 0.13113782, 0.023672188, 0.013086517, -0.25986442, 0.038162243, -0.10951209, -0.2027832, -0.013547809, -0.029482972, -0.17670235, 0.13529542, -0.0621569, -0.0979757, -0.10714689, -0.08474307) * go_0(1.0, -1.0);
    result += mat4(-0.032828752, 0.00037559783, 0.023968933, -0.047482926, -0.20302027, 0.08830911, -0.20885307, -0.11137413, 0.16585048, -0.076796696, -0.030462325, -0.2020944, 0.048723634, -0.45607433, -0.29950324, -0.5867916) * go_0(1.0, 0.0);
    result += mat4(0.008863689, 0.061761267, -0.039097138, 0.24465923, -0.05917457, -0.21383028, -0.085846715, -0.14150433, 0.0988731, -0.0160538, -0.045119412, 0.095252946, -0.057551738, 0.21348421, -0.03480491, -0.26071647) * go_0(1.0, 1.0);
    result += mat4(-0.21351442, 0.10038809, 0.34001955, -0.100911774, 0.0208522, -0.028755441, 0.025793588, 0.013080005, 0.03849989, 0.13662058, 0.04311886, 0.17398632, -0.01397261, -0.016415505, -0.0070752064, 0.007656161) * go_1(-1.0, -1.0);
    result += mat4(-0.280189, 0.09252764, -0.077729605, 0.12662902, -0.10433321, 0.03644144, -0.06625324, 0.05696802, 0.15468478, 0.08328583, 0.069849946, 0.061947342, -0.05560477, -0.0074776993, -0.15365681, -0.03526299) * go_1(-1.0, 0.0);
    result += mat4(0.05886785, 0.15303846, 0.0066637015, -0.19983207, -0.07803175, -0.10772685, -0.12690999, -0.08275092, 0.033436153, 0.08424011, 0.17092863, 0.0043526487, 0.014620474, 0.044702258, 0.1686881, -0.016890949) * go_1(-1.0, 1.0);
    result += mat4(0.1833738, 0.14381635, -0.025888365, -0.14182197, -0.25804865, 0.07216123, 0.025790794, 0.14096753, 0.023591481, 0.15610993, 0.026975863, 0.008755717, -0.13039349, -0.063048325, -0.121329494, -0.12331732) * go_1(0.0, -1.0);
    result += mat4(0.0005065098, 0.44017914, 0.18493074, 0.13099027, -0.36087477, -0.37567857, -0.48981526, 0.5590752, -0.23918836, 0.19170256, 0.16816153, -0.29986876, -0.44738817, 0.018545123, 0.66217834, 0.31810755) * go_1(0.0, 0.0);
    result += mat4(-0.16725904, 0.05753713, 0.058880586, -0.336765, 0.013667228, 0.056172702, 0.13465533, -0.07573556, -0.06313958, 0.06746643, 0.18878669, 0.09404202, -0.21780397, 0.12862128, -0.09476746, -0.34096682) * go_1(0.0, 1.0);
    result += mat4(-0.07169524, 0.072302215, 0.052789338, -0.14035568, 0.078670934, -0.22246763, -0.0098074945, 0.024950746, 0.10949147, 0.06182366, 0.021721192, 0.12129548, 0.094007075, 0.06076156, 0.016474832, 0.08092115) * go_1(1.0, -1.0);
    result += mat4(-0.10960447, 0.1878152, -0.029822018, 0.10598909, 0.1582181, 0.086522795, 0.093725055, 0.12908185, 0.23202112, -0.28859115, 0.26614165, 0.124523655, 0.19427507, 0.059677128, 0.003624697, 0.44220912) * go_1(1.0, 0.0);
    result += mat4(-0.03620583, -0.102766834, 0.025527107, -0.11316131, -0.1507822, 0.0543862, -0.08225627, -0.06438472, 0.04580623, 0.6329729, 0.23854075, 0.35752076, 0.04363613, -0.12580468, -0.0006126687, -0.04995386) * go_1(1.0, 1.0);
    result += vec4(0.060475674, -0.042036578, 0.06406282, 0.05569301);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(M)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_5_tf
//!SAVE conv2d_6_tf
//!WIDTH conv2d_5_tf.w
//!HEIGHT conv2d_5_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define go_0(x_off, y_off) (max((conv2d_5_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_5_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(0.008187961, -0.08433309, -0.17281345, 0.1306418, -0.2925821, 0.20668334, 0.14854355, -0.15960559, 0.08599311, -0.096088655, -0.10121403, 0.067429096, 0.049158614, 0.036637552, 0.22137405, -0.17016457) * go_0(-1.0, -1.0);
    result += mat4(0.024813082, 0.028489944, 0.06814137, -0.1245949, 0.54239255, 0.08648708, 0.28979865, 0.110916786, -0.1927179, -0.17756873, -0.1878214, 0.05795718, -0.080397904, 0.22125137, 0.1907366, -0.016493658) * go_0(-1.0, 0.0);
    result += mat4(0.027259264, 0.01494357, 0.04852894, 0.037580628, 0.031005561, 0.003570554, -0.072993, -0.053475574, 0.031119492, -0.14140029, -0.10386501, -0.015266508, 0.01153506, 0.16006693, 0.088294305, 0.04201491) * go_0(-1.0, 1.0);
    result += mat4(0.13026185, 0.097255, 0.49145448, -0.33619553, -0.21144676, 0.019042643, -0.27274492, 0.3033865, 0.14040698, -0.13656893, 0.28211337, -0.26930946, -0.1626638, 0.105105706, -0.50837296, 0.39536825) * go_0(0.0, -1.0);
    result += mat4(-0.42495522, 0.14972518, 0.0007564128, 0.37367433, 0.44553527, 0.3338494, -0.26058698, 0.087256804, -0.4324135, 0.20706014, 0.33552194, -0.13375738, -0.13469471, 0.22374928, -0.36969653, -0.34171587) * go_0(0.0, 0.0);
    result += mat4(0.26543954, -0.004381978, 0.10609993, -0.09718426, -0.15620759, -0.03287476, 0.093032375, 0.00028344034, -0.11699793, -0.016492033, 0.023340177, 0.0062737763, -0.14305823, -0.2721832, -0.160177, -0.06915171) * go_0(0.0, 1.0);
    result += mat4(0.03334679, 0.12436332, -0.13226178, 0.13868971, 0.017779246, -0.012697869, -0.11553709, 0.08638636, 0.0955215, -0.0309646, 0.040856246, -0.03978358, 0.023490254, -0.07178907, 0.23794931, -0.1714287) * go_0(1.0, -1.0);
    result += mat4(-0.11820261, 0.116130814, 0.58924234, -0.37785482, 0.016644944, -0.071019046, 0.0076222476, -0.024118654, -0.076183304, -0.14971451, 0.06356606, -0.07225465, -0.17400762, 0.030856986, 0.03957665, -0.0070553776) * go_0(1.0, 0.0);
    result += mat4(0.10954708, 0.063694, -0.058218896, 0.0010372304, 0.032423936, 0.006164447, -0.031383317, 0.012955956, -0.17115591, 0.16328962, 0.07279567, 0.06571465, 0.005532307, 0.13575353, 0.04082173, 0.041579492) * go_0(1.0, 1.0);
    result += mat4(0.03146011, -0.08227295, -0.03498218, 0.04772092, 0.12055223, -0.12383867, 0.05448358, -0.07948453, -0.019064998, -0.0964146, -0.024651276, 0.041473705, -0.06493721, -0.054806646, -0.21607941, 0.20078054) * go_1(-1.0, -1.0);
    result += mat4(-0.25740683, -0.33160943, -0.37422308, 0.12679969, -0.032204475, 0.41485202, 0.4538808, -0.082535125, 0.11784846, 0.10195789, 0.064491615, -0.10170162, -0.09500746, -0.15640756, -0.079364255, -0.12576963) * go_1(-1.0, 0.0);
    result += mat4(-0.02532797, -0.014487023, -0.09441118, -0.060885422, -0.41196415, -0.1359501, 0.07101173, -0.053279232, 0.010979353, 0.1914526, 0.054606825, 0.015926225, 0.10410896, 0.010272597, -0.048138764, -0.02698072) * go_1(-1.0, 1.0);
    result += mat4(-0.35856235, 0.099759184, -0.11972965, -0.03850837, -0.5143867, 0.3721666, -0.100802526, 0.21814734, -0.11864143, 0.15086797, 0.047075786, -0.14188164, 0.48882273, -0.12767795, 0.4937544, -0.41288656) * go_1(0.0, -1.0);
    result += mat4(0.21679138, 0.023770422, -0.5454043, 0.18567741, 0.15965948, -0.84900963, -0.4684333, -0.21884751, 0.5876668, -0.9346244, -0.30144307, 0.97177315, 0.24103107, 0.35953388, 0.2032729, 1.2934744) * go_1(0.0, 0.0);
    result += mat4(-0.5121466, -0.123357795, 0.1833694, 0.048652876, -0.20895603, 0.0619325, 0.064119816, 0.072841786, -0.21813762, -0.126957, -0.23441431, -0.009071302, -0.09766064, -0.12546945, 0.086008705, -0.0072638122) * go_1(0.0, 1.0);
    result += mat4(0.15312338, -0.051029235, 0.07638347, -0.14028431, 0.10694411, -0.14639509, 0.3193828, -0.22767228, -0.19987194, 0.18207504, -0.19648756, 0.24752761, -0.03402804, -0.04186147, -0.20177092, 0.09467012) * go_1(1.0, -1.0);
    result += mat4(-0.3587345, -0.20358992, -0.11016057, 0.21079709, -0.26201126, 0.040362626, 0.3186598, -0.059521858, 0.27564716, -0.041431133, 0.19315968, -0.30228892, 0.01191173, -0.10380854, 0.03030344, 0.026699625) * go_1(1.0, 0.0);
    result += mat4(0.13373446, -0.011457521, -0.24851708, 0.06563771, -0.051668253, 0.09096929, -0.013976447, 0.041433394, -0.046981215, -0.00015144625, 0.05696515, 0.024501698, 0.2714476, -0.017434085, 0.025333954, -0.054034695) * go_1(1.0, 1.0);
    result += vec4(0.06757453, -0.021112159, -0.015639946, 0.05520713);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(M)-Conv-4x1x1x56
//!HOOK MAIN
//!BIND conv2d_tf
//!BIND conv2d_1_tf
//!BIND conv2d_2_tf
//!BIND conv2d_3_tf
//!BIND conv2d_4_tf
//!BIND conv2d_5_tf
//!BIND conv2d_6_tf
//!SAVE conv2d_last_tf
//!WIDTH conv2d_tf.w
//!HEIGHT conv2d_tf.h
//!COMPONENTS 4
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
#define g_0 (max((conv2d_tf_tex(conv2d_tf_pos)), 0.0))
#define g_1 (max(-(conv2d_tf_tex(conv2d_tf_pos)), 0.0))
#define g_2 (max((conv2d_1_tf_tex(conv2d_1_tf_pos)), 0.0))
#define g_3 (max(-(conv2d_1_tf_tex(conv2d_1_tf_pos)), 0.0))
#define g_4 (max((conv2d_2_tf_tex(conv2d_2_tf_pos)), 0.0))
#define g_5 (max(-(conv2d_2_tf_tex(conv2d_2_tf_pos)), 0.0))
#define g_6 (max((conv2d_3_tf_tex(conv2d_3_tf_pos)), 0.0))
#define g_7 (max(-(conv2d_3_tf_tex(conv2d_3_tf_pos)), 0.0))
#define g_8 (max((conv2d_4_tf_tex(conv2d_4_tf_pos)), 0.0))
#define g_9 (max(-(conv2d_4_tf_tex(conv2d_4_tf_pos)), 0.0))
#define g_10 (max((conv2d_5_tf_tex(conv2d_5_tf_pos)), 0.0))
#define g_11 (max(-(conv2d_5_tf_tex(conv2d_5_tf_pos)), 0.0))
#define g_12 (max((conv2d_6_tf_tex(conv2d_6_tf_pos)), 0.0))
#define g_13 (max(-(conv2d_6_tf_tex(conv2d_6_tf_pos)), 0.0))
vec4 hook() {
    vec4 result = mat4(0.03795613, 0.09572901, 0.019826923, 0.10568741, -0.0030050736, -0.018890928, 0.0095737, 0.00807826, -0.022741016, 0.0046556294, -0.017018225, -0.010523109, -0.017621946, -0.0006488902, -0.009405731, -0.0027796263) * g_0;
    result += mat4(-0.046617493, -0.018167915, -0.039274286, -0.027566826, -0.015821747, 0.003789104, -0.0020801623, 0.004032968, -0.05708595, -0.018440764, -0.032891296, 0.004184342, 0.047413353, 0.0034510887, 0.019148773, -0.0035636695) * g_1;
    result += mat4(-0.046619494, -0.017274255, -0.03372405, -0.011152855, 0.10981248, 0.036214054, 0.07969624, 0.05590572, -0.031791378, -0.00307391, -0.0032425344, 0.0025762853, 0.0053703627, -0.02076939, -0.00058634114, -0.012593452) * g_2;
    result += mat4(0.110471316, 0.031102506, 0.07860556, -0.018570926, -0.05038586, -0.07667239, -0.0819002, -0.08958284, 0.03846167, -0.007570915, 0.008598097, -0.0082979705, -0.03610172, -0.022735123, 0.02343143, 0.030037913) * g_3;
    result += mat4(-0.075562544, -0.020187575, -0.020969959, 0.0062222136, 0.019780673, 0.059694994, 0.019240001, 0.05951303, 0.004168261, 0.00041100322, -0.0013793377, 0.002048099, -0.040564027, -0.031818517, -0.015498987, -0.02695407) * g_4;
    result += mat4(-0.0016428401, 0.018965026, -0.013192817, -0.008289604, -0.044686675, -0.009061507, -0.049217258, -0.043777503, -0.07308355, -0.063734084, 0.019393511, -0.028853234, 0.057311818, 0.04126226, 0.086301416, 0.11784249) * g_5;
    result += mat4(-0.06087458, 0.046508487, -0.10723279, 0.017619802, 0.13637137, 0.2054238, 0.013641375, 0.091581754, 0.03556439, 0.0500333, 0.0696777, 0.0922045, -0.020914901, -0.025425691, -0.050319638, -0.049094327) * g_6;
    result += mat4(0.0030941095, -0.008679898, -0.05815756, -0.038728733, -0.062450465, -0.073838525, -0.030359933, -0.08355475, -0.039032117, -0.0689333, -0.04834296, -0.079471886, 0.09694701, 0.17491414, 0.093450785, 0.16742545) * g_7;
    result += mat4(0.035618782, -0.027659958, 0.055540156, 0.013073733, 0.12144545, 0.05981087, -0.015131131, -0.0476281, -0.090847984, 0.005347584, 0.015588529, 0.024184622, -0.10743599, -0.01785147, -0.08566232, -0.14611128) * g_8;
    result += mat4(-0.03812077, 0.018126076, -0.016625525, -0.06906415, -0.06267368, -0.058914356, 0.0009385371, -0.026746314, 0.048242237, 0.028906677, -0.028120263, -0.004209134, 0.009636235, 0.013206963, 0.07449269, 0.038961377) * g_9;
    result += mat4(-0.014510558, -0.021065345, 0.09356215, -0.005815953, 0.08807958, 0.067895725, 0.08723713, 0.057831496, -0.10227873, -0.07699344, -0.06321843, -0.07448854, 0.09820774, 0.007563063, -0.14045772, -0.014161681) * g_10;
    result += mat4(-0.18385889, 0.2255883, -0.29741547, 0.14618248, -0.08100661, -0.06860545, -0.112705804, -0.122642964, -0.06736901, 0.06971933, 0.12909706, -0.0418256, -0.32786265, 0.032497127, 0.4390302, 0.032726523) * g_11;
    result += mat4(0.10560793, 0.083280005, -0.20369564, -0.14290833, -0.119196005, -0.028741803, 0.020456403, -0.06509816, 0.073811695, 0.02724128, -0.08691891, 0.10240907, 0.16827166, -0.17502932, -0.18295282, 0.15154512) * g_12;
    result += mat4(0.0036247042, -0.002368346, 0.049646147, 0.058079436, 0.14403848, 0.07125248, 0.040327612, -0.013934329, 0.03871744, -0.1717596, 0.20666012, -0.24093682, -0.09846371, 0.011563227, 0.11973811, -0.0574434) * g_13;
    result += vec4(0.022095086, 0.021079032, 0.030224537, 0.02154015);
    return result;
}
//!DESC Anime4K-v3.2-Upscale-Denoise-CNN-x2-(M)-Depth-to-Space
//!HOOK MAIN
//!BIND MAIN
//!BIND conv2d_last_tf
//!SAVE MAIN
//!WIDTH conv2d_last_tf.w 2 *
//!HEIGHT conv2d_last_tf.h 2 *
//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *
vec4 hook() {
    vec2 f0 = fract(conv2d_last_tf_pos * conv2d_last_tf_size);
    ivec2 i0 = ivec2(f0 * vec2(2.0));
    float c0 = conv2d_last_tf_tex((vec2(0.5) - f0) * conv2d_last_tf_pt + conv2d_last_tf_pos)[i0.y * 2 + i0.x];
    float c1 = c0;
    float c2 = c1;
    float c3 = c2;
    return vec4(c0, c1, c2, c3) + MAIN_tex(MAIN_pos);
}
\`;

  // https://github.com/bloc97/Anime4K/blob/v4.0.1/glsl/Restore/Anime4K_Restore_CNN_Soft_S.glsl
  const ANIME4K_RESTORE_SOFT = String.raw\`
// MIT License

// Copyright (c) 2019-2021 bloc97
// All rights reserved.

// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:

// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

//!DESC Anime4K-v4.0-Restore-CNN-Soft-(S)-Conv-4x3x3x3
//!HOOK MAIN
//!BIND MAIN
//!SAVE conv2d_tf
//!WIDTH MAIN.w
//!HEIGHT MAIN.h
//!COMPONENTS 4
#define go_0(x_off, y_off) (MAIN_texOff(vec2(x_off, y_off)))
vec4 hook() {
    vec4 result = mat4(0.10922428, -0.16249932, 0.15452726, -0.15669551, 0.053448875, -0.16528402, 0.01697721, -0.049275912, 0.20947173, -0.10576949, 0.19738325, -0.025417482, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, -1.0);
    result += mat4(-0.3285196, 0.15909512, -0.5273671, 0.23778777, -0.40508887, -0.0609677, -0.4188177, 0.11137456, -0.24131267, 0.10453423, -0.36216277, 0.053446792, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 0.0);
    result += mat4(0.23072472, -0.082083695, -0.0041477727, -0.09136237, 0.11958912, -0.312698, -0.15842685, -0.013882424, 0.10933724, 0.017880991, -0.022167003, 0.014662608, 0.0, 0.0, 0.0, 0.0) * go_0(-1.0, 1.0);
    result += mat4(-0.2789985, 0.054727737, 0.22577816, -0.49625716, -0.48472273, -0.011525487, 0.5354349, -0.08814955, -0.27021924, -0.044563178, 0.008232271, -0.13480483, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, -1.0);
    result += mat4(-0.18203105, 0.09277001, 0.27071548, -0.17773713, -0.4335171, 1.2275106, -0.07663438, -0.29020032, 0.011992759, 0.060106967, 0.11002492, -0.046098012, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 0.0);
    result += mat4(0.08363418, 0.063420765, -0.10278259, 0.09357691, 0.38670546, 0.13577081, 0.048631024, -0.024960777, 0.0846784, -0.057097007, 0.06049236, 0.042082917, 0.0, 0.0, 0.0, 0.0) * go_0(0.0, 1.0);
    result += mat4(0.12315548, -0.056513585, -0.09826642, -0.17079762, 0.06479095, -0.36984903, -0.12512982, 0.042867575, 0.08360464, 0.12835538, -0.005067881, 0.02542005, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, -1.0);
    result += mat4(0.18997705, 0.086363226, -0.0007131526, 0.19858918, 0.39745626, -0.0090341605, 0.27864447, 0.20052041, 0.010576528, -0.089242525, -0.025109483, -0.030768145, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 0.0);
    result += mat4(0.05427315, -0.060894873, 0.06548642, 0.095537595, 0.29116166, -0.16159569, -0.13293959, -0.112566955, 0.0059667625, 0.016041303, 0.03831561, 0.09869594, 0.0, 0.0, 0.0, 0.0) * go_0(1.0, 1.0);
    result += vec4(0.0113532655, -0.06449327, 0.035503868, 0.5683031);
    return result;
}
//!DESC Anime4K-v4.0-Restore-CNN-Soft-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_tf
//!SAVE conv2d_1_tf
//!WIDTH conv2d_tf.w
//!HEIGHT conv2d_tf.h
//!COMPONENTS 4
#define go_0(x_off, y_off) (max((conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(-0.027102098, 0.2640691, 0.1169015, 0.030902913, 0.15404584, 0.1361459, -0.38066056, 0.096569136, -0.111836195, -0.0051853824, -0.0996669, -0.23538585, -0.07060754, -0.18889332, -0.10793357, -0.15154232) * go_0(-1.0, -1.0);
    result += mat4(0.1378689, 0.21024452, 0.010976513, 0.0179521, -0.05993059, -0.28364083, 0.24486947, 0.21347582, -0.12522404, -0.16091396, 0.15499291, 0.08353191, -0.03342411, -0.08964405, 0.25111282, -0.07550899) * go_0(-1.0, 0.0);
    result += mat4(-0.06398718, 0.05763278, 0.021394925, 0.14780094, -0.033050716, 0.03346528, -0.0846797, 0.0125302235, 0.18018652, 0.24586707, 0.050538495, 0.09879243, -0.100035876, 0.043505374, 0.042692907, -0.08768257) * go_0(-1.0, 1.0);
    result += mat4(-0.11572878, 0.0545887, 0.16437739, 0.2775331, 0.10323911, -0.18938646, -0.17097469, -0.188723, 0.085762165, 0.14605838, -0.15568069, -0.16947642, 0.09042493, -0.087587915, -0.041969277, 0.27252352) * go_0(0.0, -1.0);
    result += mat4(0.21475963, -0.018211678, -0.5711054, -0.09235345, -0.20367791, -0.23041399, 0.16346097, 0.007901888, 0.12542121, 0.16807431, 0.09862575, 0.16968751, 0.28490388, 0.40945014, -0.22364445, 0.14460565) * go_0(0.0, 0.0);
    result += mat4(0.27512726, 0.14046481, -0.17684339, 0.102218024, -0.10503195, 0.3080809, 0.03681373, 0.2668656, -0.093752496, -0.07476867, 0.19900662, 0.06028286, -0.19815882, -0.0584525, 0.027984729, -0.02143819) * go_0(0.0, 1.0);
    result += mat4(-0.16829525, -0.06818115, 0.0006509334, 0.01163159, 0.18918815, -0.10731989, -0.008126929, -0.47991323, -0.11022971, 0.19150843, 0.05272113, -0.34417602, 0.022882428, 0.1774031, 0.062597334, -0.09915319) * go_0(1.0, -1.0);
    result += mat4(0.32131585, 0.05668815, -0.34203658, 0.05542482, -0.008077225, 0.009148517, 0.10953332, -0.050969962, 0.09904077, 0.46938205, -0.5148919, -0.22275375, -0.10536104, -0.23662373, 0.002147416, -0.14256701) * go_0(1.0, 0.0);
    result += mat4(-0.19335353, -0.103732094, 0.17156832, 0.0059756916, -0.118641876, 0.14529023, -0.18662338, 0.0447326, 0.026719248, 0.042491894, 0.026437795, 0.05601309, 0.08645617, 0.08365193, -0.039582565, 0.16612953) * go_0(1.0, 1.0);
    result += mat4(-0.014315469, 0.012588422, 0.037587024, 0.08707526, -0.08064868, -0.28149533, 0.27326405, 0.21468583, -0.04278333, 0.29369017, 0.18653142, 0.035729136, 0.079363555, 0.30725953, 0.0147137, 0.08527481) * go_1(-1.0, -1.0);
    result += mat4(0.06659263, 0.03452449, -0.33752796, 0.0066543026, 0.48697233, 0.019602561, -0.32033685, -0.20538871, 0.3089118, 0.4315903, -0.13524854, -0.10791581, 0.3315688, 0.13135147, -0.26904663, 0.142365) * go_1(-1.0, 0.0);
    result += mat4(0.13619833, 0.045271892, -0.029841429, 0.010704955, -0.29257727, -0.10563375, 0.35345638, -0.06734038, -0.043791633, -0.0056891907, -0.078411415, 0.075443126, -0.05746597, -0.19959894, -0.12797245, 0.18837726) * go_1(-1.0, 1.0);
    result += mat4(0.25673476, 0.120482095, -0.23827696, -0.13557845, 0.300447, -0.3008584, -0.13834439, 0.5459493, -0.26155484, 0.06905137, 0.16247983, 0.039960653, -0.023218757, 0.07977591, -0.11354706, -0.25831422) * go_1(0.0, -1.0);
    result += mat4(0.0842605, 0.282916, 0.14062001, 0.06356874, 0.55912817, 0.1743876, -0.30324093, 0.052068707, -0.20756413, 0.27321506, -0.26560605, -0.27695876, -0.3927334, -0.5439608, 0.39293098, -0.001130203) * go_1(0.0, 0.0);
    result += mat4(-0.021890296, -0.12703396, 0.06660714, -0.03164527, 0.0018722567, -0.26552317, 0.06978973, -0.24030049, 0.46008193, 0.5595346, 0.081981994, -0.038414747, -0.010446991, -0.56102365, -0.079274766, -0.01851302) * go_1(0.0, 1.0);
    result += mat4(0.052988984, 0.030581746, -0.06868741, 0.21545182, -0.5706256, -0.0034910638, 0.48361364, 0.9020033, -0.02242781, -0.13256042, 0.08997955, 0.21001706, -0.059571438, -0.040119104, -0.05029196, -0.127414) * go_1(1.0, -1.0);
    result += mat4(-0.08275339, -0.05999088, 0.11068767, 0.014646892, -0.041986465, 0.1028236, -0.17218924, 0.026559748, -0.17412743, -0.38364175, 0.17410514, 0.13038695, 0.23155633, 0.2655843, 0.045085523, 0.13005458) * go_1(1.0, 0.0);
    result += mat4(-0.013383197, -0.064526096, 0.049046878, 0.015992291, 0.123987064, 0.0104690585, 0.07065378, -0.009824511, -0.036109775, 0.13384768, 0.29676288, -0.39475223, -0.009368096, -0.05666906, -0.09132696, -0.082638375) * go_1(1.0, 1.0);
    result += vec4(-0.106538564, -0.065693766, -0.03790106, 0.04776706);
    return result;
}
//!DESC Anime4K-v4.0-Restore-CNN-Soft-(S)-Conv-4x3x3x8
//!HOOK MAIN
//!BIND conv2d_1_tf
//!SAVE conv2d_2_tf
//!WIDTH conv2d_1_tf.w
//!HEIGHT conv2d_1_tf.h
//!COMPONENTS 4
#define go_0(x_off, y_off) (max((conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_1_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(0.024004154, -0.26474997, -0.5256586, 0.051624652, -0.16621786, 0.2964122, 0.6044247, -0.14335106, 0.17002718, -0.2679876, -0.30162668, 0.1273794, -0.17601459, -0.1782376, 0.104725115, -0.16351137) * go_0(-1.0, -1.0);
    result += mat4(-0.121676154, 0.047741555, -0.06738679, -0.056402843, 0.004424971, -0.35099635, -0.073440626, 0.039784692, 0.15204315, -0.1165704, 0.11231046, -0.27369732, 0.33737272, -0.11880767, 0.09637475, -0.14709689) * go_0(-1.0, 0.0);
    result += mat4(-0.017987821, -0.08798823, -0.062515825, -0.046803873, -0.05871703, 0.27013004, 0.19397618, -0.052147817, 0.003271283, -0.0029015478, -0.07390092, -0.09348337, -0.1574738, 0.06750957, -0.07661155, 0.054327156) * go_0(-1.0, 1.0);
    result += mat4(-0.15215784, -0.72508365, -0.3202069, 0.20295432, -0.19125701, 0.021401431, -0.051837035, -0.025939213, 0.25565025, -0.12872623, 0.13169816, 0.27377388, -0.008718429, -0.05864064, 0.028844763, 0.1144993) * go_0(0.0, -1.0);
    result += mat4(-0.30012092, -0.1322455, -0.11868545, 0.09857058, 0.082795605, -0.075334676, -0.3752773, -0.02918163, -0.67764, -0.38598236, -0.21023573, 0.38274166, -0.07398165, -0.07213789, -0.28427607, 0.1266569) * go_0(0.0, 0.0);
    result += mat4(-0.37507388, 0.18809201, -0.21982779, 0.27208912, 0.022066567, -0.27627763, 0.12345216, -0.30041683, 0.017002959, -0.091398515, -0.25207692, -0.29253414, -0.08231422, -0.14665812, -0.07868529, -0.24562219) * go_0(0.0, 1.0);
    result += mat4(0.08686712, 0.080837384, 0.20736577, 0.008233064, 0.14957365, 0.21801959, -0.04870689, 0.42149112, 0.27255878, 0.33320278, -0.08467146, 0.10381615, 0.055278245, 0.085710146, 0.009097151, 0.29092705) * go_0(1.0, -1.0);
    result += mat4(0.0012207404, -0.023874281, -0.027035477, 0.005157451, 0.19330226, 0.33711615, -0.16495204, 0.549021, 0.44879642, 0.1978837, -0.20492741, 0.28099406, 0.2631811, 0.40786585, -0.055340275, 0.2575511) * go_0(1.0, 0.0);
    result += mat4(0.29127392, -0.06287165, 0.12715077, 0.14784902, -0.3183704, 0.42057636, -0.11483724, -0.3019506, 0.010730576, 0.29091576, -0.046116166, -0.23528357, -0.0037143505, 0.1191774, -0.06084074, 0.011641706) * go_0(1.0, 1.0);
    result += mat4(-0.2579205, 0.036545023, 0.11691888, 0.04996418, 0.21318026, 0.21370813, -0.14114271, 0.031217605, -0.06979331, -0.0690704, 0.04618086, 0.025164584, -0.10994228, 0.109930746, 0.103678934, 0.12193115) * go_1(-1.0, -1.0);
    result += mat4(-0.19843774, -0.11237926, 0.007291354, 0.16480611, -0.15669724, 0.46283355, 0.077065215, 0.112273656, 0.17143534, -0.19934891, -0.25481275, 0.034591813, -0.27032652, -0.2702769, 0.04816228, -0.031614583) * go_1(-1.0, 0.0);
    result += mat4(-0.16307239, -0.11295217, 0.05861256, 0.14225823, -0.015648091, 0.11741865, 0.113366075, 0.023935538, 0.19560932, -0.10553561, -0.042583376, -0.048160724, -0.3116519, 0.13957061, -0.0044852323, -0.015472912) * go_1(-1.0, 1.0);
    result += mat4(-0.15629178, 0.06463271, -0.13176678, 0.025518289, -0.021733627, 0.22236359, 0.019508492, -0.11629477, 0.10801276, -0.021957984, -0.11272639, -0.03615053, -0.121420704, 0.2520835, 0.043395765, 0.1699031) * go_1(0.0, -1.0);
    result += mat4(0.2886654, 0.21755892, 0.21757497, 0.08442575, -0.109903164, -0.67295986, 0.22886126, -0.027185453, 0.3761606, 0.23199768, 0.05908783, -0.1496158, 0.10832971, -0.3530352, 0.20234483, -0.07615918) * go_1(0.0, 0.0);
    result += mat4(0.11043024, 0.18943349, 0.42394367, 0.029350199, -0.15085667, 0.020204183, -0.081609115, 0.07907012, 0.33805525, 0.0066280114, 0.0018284445, 0.022983696, 0.004984607, 0.0429299, -0.14568979, -0.29143327) * go_1(0.0, 1.0);
    result += mat4(-0.16376027, -0.20387048, 0.06522074, 0.17484841, -0.13885716, -0.04380927, -0.03535832, -0.16978237, -0.004799155, -0.25407305, -0.039976966, -0.011992087, -0.22535577, -0.09583549, 0.0334331, 0.016292758) * go_1(1.0, -1.0);
    result += mat4(-0.38688713, -0.20232083, 0.23887886, -0.10438324, -0.24170811, -0.074868314, 0.03977399, -0.22810821, -0.08257971, -0.11902456, 0.106009185, -0.078289054, -0.11932821, 0.024207884, 0.10070917, 0.79348284) * go_1(1.0, 0.0);
    result += mat4(-0.4018743, 0.050456528, 0.035341598, -0.03788609, 0.12964934, -0.44461823, 0.029031694, 0.29604837, -0.102386944, -0.13805065, 0.0055692918, 0.14659804, -0.22499937, 0.14680648, -0.3443954, -0.06994176) * go_1(1.0, 1.0);
    result += vec4(-0.0063428865, 0.0057986965, -0.12526293, -0.059240736);
    return result;
}
//!DESC Anime4K-v4.0-Restore-CNN-Soft-(S)-Conv-3x3x3x8
//!HOOK MAIN
//!BIND MAIN
//!BIND conv2d_2_tf
//!SAVE MAIN
//!WIDTH conv2d_2_tf.w
//!HEIGHT conv2d_2_tf.h
#define go_0(x_off, y_off) (max((conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
#define go_1(x_off, y_off) (max(-(conv2d_2_tf_texOff(vec2(x_off, y_off))), 0.0))
vec4 hook() {
    vec4 result = mat4(0.08631539, 0.09499331, 0.065609254, 0.0, -0.023760278, -0.027293118, -0.022839671, 0.0, -0.012447854, -0.008565141, -0.012041815, 0.0, -0.033292875, -0.031266093, -0.02874347, 0.0) * go_0(-1.0, -1.0);
    result += mat4(0.08709062, 0.09760889, 0.08988583, 0.0, -0.09099671, -0.102120616, -0.098076016, 0.0, 0.057814583, 0.06999608, 0.05961344, 0.0, 0.12246188, 0.1319784, 0.12254915, 0.0) * go_0(-1.0, 0.0);
    result += mat4(0.07694916, 0.0822054, 0.07549296, 0.0, -0.046808865, -0.051509347, -0.035890795, 0.0, 0.01599848, 0.014677793, 0.0086143715, 0.0, 0.033142705, 0.0426565, 0.035911378, 0.0) * go_0(-1.0, 1.0);
    result += mat4(-0.0008269902, 0.0009082343, 0.014101725, 0.0, 0.0006387551, 0.005079344, -0.013034868, 0.0, 0.013909732, 0.011026747, 0.012485332, 0.0, 0.027028518, 0.022164145, 0.03183532, 0.0) * go_0(0.0, -1.0);
    result += mat4(-0.33575395, -0.36700967, -0.34140685, 0.0, 0.35850254, 0.37535715, 0.34613726, 0.0, -0.12680013, -0.1256115, -0.112494245, 0.0, -0.061541136, -0.059120018, -0.06552594, 0.0) * go_0(0.0, 0.0);
    result += mat4(-0.047570463, -0.050335366, -0.04665491, 0.0, -0.110970475, -0.12363716, -0.11072252, 0.0, 0.041563414, 0.059771337, 0.045290247, 0.0, -0.17999935, -0.19700716, -0.17459513, 0.0) * go_0(0.0, 1.0);
    result += mat4(0.078488424, 0.07483357, 0.08347933, 0.0, -0.0063715233, 0.00035415235, -0.010886946, 0.0, 0.031237155, 0.02512343, 0.034399323, 0.0, -0.023146842, -0.026732154, -0.027644241, 0.0) * go_0(1.0, -1.0);
    result += mat4(-0.05906883, -0.06784104, -0.04506148, 0.0, -0.003939601, -0.0011749315, -0.006256036, 0.0, -0.1662408, -0.16871658, -0.16598499, 0.0, 0.051277652, 0.04837499, 0.05120855, 0.0) * go_0(1.0, 0.0);
    result += mat4(0.08158806, 0.08674548, 0.07437206, 0.0, -0.05765347, -0.06196418, -0.057311118, 0.0, 0.26747537, 0.2668808, 0.2389857, 0.0, -0.010376844, -0.01690028, -0.008414153, 0.0) * go_0(1.0, 1.0);
    result += mat4(0.030539425, 0.02415435, 0.039969034, 0.0, 0.006491679, 0.014436586, 0.005435709, 0.0, -0.0058292216, -0.013982021, -0.011243379, 0.0, 0.025942149, 0.015361476, 0.019134998, 0.0) * go_1(-1.0, -1.0);
    result += mat4(-0.06322247, -0.07146787, -0.06673042, 0.0, 0.028702464, 0.039047733, 0.039646607, 0.0, -0.072553575, -0.08046175, -0.07027197, 0.0, -0.1447189, -0.1539398, -0.1466465, 0.0) * go_1(-1.0, 0.0);
    result += mat4(-0.046430312, -0.054549117, -0.048076343, 0.0, 0.032971155, 0.02980819, 0.029172963, 0.0, -0.017612953, -0.015100736, -0.01202649, 0.0, -0.026717246, -0.028401854, -0.034548033, 0.0) * go_1(-1.0, 1.0);
    result += mat4(-0.0020459262, -0.0008748501, -0.012601956, 0.0, 0.0054226154, 0.008867029, 0.018921215, 0.0, -0.0021330053, -0.0036601655, -0.0022091097, 0.0, -0.08636891, -0.10203159, -0.09741449, 0.0) * go_1(0.0, -1.0);
    result += mat4(0.07306159, 0.08245483, 0.06548199, 0.0, -0.1933229, -0.20326294, -0.19189309, 0.0, 0.107496604, 0.11584994, 0.10907522, 0.0, 0.30877885, 0.31297725, 0.30890995, 0.0) * go_1(0.0, 0.0);
    result += mat4(0.03192904, 0.035112645, 0.033732817, 0.0, 0.074100636, 0.08349646, 0.06659352, 0.0, -0.1136165, -0.12470947, -0.11192198, 0.0, 0.14465587, 0.16328491, 0.13984151, 0.0) * go_1(0.0, 1.0);
    result += mat4(-0.05098033, -0.053096622, -0.05533725, 0.0, 0.0045651463, -0.007682458, 0.0026934785, 0.0, -0.021199327, -0.016210148, -0.030939564, 0.0, -0.031621892, -0.046702545, -0.02647333, 0.0) * go_1(1.0, -1.0);
    result += mat4(0.055801813, 0.06430485, 0.05052402, 0.0, 0.0241233, 0.013879883, 0.017344628, 0.0, 0.08707151, 0.10031039, 0.095042154, 0.0, -0.109053336, -0.11414017, -0.111838564, 0.0) * go_1(1.0, 0.0);
    result += mat4(0.030582374, 0.03604719, 0.040417343, 0.0, 0.038665913, 0.036998056, 0.030004544, 0.0, 0.09209076, 0.10010001, 0.08389406, 0.0, -0.014655714, -0.0074866647, -0.012227013, 0.0) * go_1(1.0, 1.0);
    result += vec4(-0.008303841, -0.008251826, -0.0069884053, 0.0);
    return result + MAIN_tex(MAIN_pos);
}
\`;

  const ANIME4K_VERTEX = \`#version 300 es
out vec2 uv;
void main() {
  uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}\`;
  const ANIME4K_FRAGMENT = \`#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 color;
uniform bool flipY;
vec2 position() { return flipY ? vec2(uv.x, 1.0 - uv.y) : uv; }
\`;

  export class Anime4KRenderer {
    constructor(video, { canRender, onWaiting, onFrame, onError }) {
      this.video = video;
      this.canRender = canRender;
      this.onWaiting = onWaiting;
      this.onFrame = onFrame;
      this.onError = onError;
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'anime4k-canvas';
      this.canvas.hidden = true;
      this.canvas.setAttribute('aria-hidden', 'true');
      this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;';
      video.after(this.canvas);
      this.events = new AbortController();
      this.programs = [];
      this.textures = [];
      this.frame = null;
      this.videoFrames = typeof video.requestVideoFrameCallback === 'function';
      this.lastTime = -1;
    }

    start() {
      const signal = this.events.signal;
      const refresh = () => this.update(true);
      for (const event of ['loadeddata', 'resize', 'seeked', 'play', 'pause']) {
        this.video.addEventListener(event, refresh, { signal });
      }
      for (const event of ['emptied', 'loadstart']) {
        this.video.addEventListener(event, () => {
          this.cancelFrame();
          this.canvas.hidden = true;
          this.lastTime = -1;
          this.onWaiting();
        }, { signal });
      }
      document.addEventListener('visibilitychange', refresh, { signal });
      this.canvas.addEventListener('webglcontextlost', () => {
        this.onError(new Error('图形上下文已丢失'));
      }, { signal });
      refresh();
    }

    update(force) {
      this.cancelFrame();
      if (this.events.signal.aborted || document.hidden) return;
      const v = this.video;
      if (!this.canRender()) {
        this.canvas.hidden = true;
        this.onWaiting();
        return;
      }
      try {
        if (v.readyState >= 2 && v.videoWidth && !v.seeking &&
            (force || this.videoFrames || this.lastTime !== v.currentTime)) {
          this.draw();
          this.lastTime = v.currentTime;
        }
      } catch (error) {
        this.onError(error);
        return;
      }
      if (v.paused || v.ended) return;
      const next = () => {
        this.frame = null;
        this.update(false);
      };
      this.frame = this.videoFrames ? v.requestVideoFrameCallback(next) : requestAnimationFrame(next);
    }

    cancelFrame() {
      if (this.frame === null) return;
      if (this.videoFrames) this.video.cancelVideoFrameCallback(this.frame);
      else cancelAnimationFrame(this.frame);
      this.frame = null;
    }

    initGL() {
      const gl = this.gl = this.canvas.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true,
      });
      if (!gl || !(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))) {
        throw new Error('需要支持浮点颜色缓冲的 WebGL2');
      }
      this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      this.framebuffer = gl.createFramebuffer();
      this.models = new Map();
      this.vertex = this.compileShader(gl.VERTEX_SHADER, ANIME4K_VERTEX);
      this.present = this.compilePass(['MAIN'], 'vec4 hook() { return MAIN_tex(MAIN_pos); }');
    }

    compileShader(type, source) {
      const gl = this.gl;
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
      const message = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error('Anime4K 着色器编译失败：' + message);
    }

    compilePass(binds, body, final = false) {
      const gl = this.gl;
      const bindings = binds.map(name => \`
uniform sampler2D \${name};
#define \${name}_pos position()
#define \${name}_size vec2(textureSize(\${name}, 0))
#define \${name}_pt (1.0 / \${name}_size)
#define \${name}_tex(p) texture(\${name}, p)
#define \${name}_texOff(o) texture(\${name}, \${name}_pos + (o) * \${name}_pt)
\`).join('');
      // 将修复后的亮暗值限制在输入邻域附近，降低多次放大产生的光晕。
      const main = final ? \`
uniform float strength;
void main() {
  vec4 base = MAIN_tex(MAIN_pos);
  vec3 a = MAIN_texOff(vec2(-1.0, -1.0)).rgb;
  vec3 b = MAIN_texOff(vec2(1.0, -1.0)).rgb;
  vec3 c = MAIN_texOff(vec2(-1.0, 1.0)).rgb;
  vec3 d = MAIN_texOff(vec2(1.0, 1.0)).rgb;
  vec3 low = min(base.rgb, min(min(a, b), min(c, d)));
  vec3 high = max(base.rgb, max(max(a, b), max(c, d)));
  vec3 restored = clamp(hook().rgb, low - 0.012, high + 0.012);
  color = vec4(mix(base.rgb, restored, strength), base.a);
}\` : '\\nvoid main() { color = hook(); }';
      const fragment = this.compileShader(gl.FRAGMENT_SHADER, ANIME4K_FRAGMENT + bindings + body + '\\n' + main);
      const program = gl.createProgram();
      this.programs.push(program);
      gl.attachShader(program, this.vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      gl.deleteShader(fragment);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error('Anime4K 着色器链接失败：' + gl.getProgramInfoLog(program));
      }
      gl.useProgram(program);
      binds.forEach((name, index) => gl.uniform1i(gl.getUniformLocation(program, name), index));
      return { program, flip: gl.getUniformLocation(program, 'flipY'), strength: gl.getUniformLocation(program, 'strength') };
    }

    getModel(model) {
      if (!this.models.has(model)) {
        const passes = model.split(/^\\/\\/!DESC .*$/m).slice(1).map(source => {
          const binds = Array.from(source.matchAll(/^\\/\\/!BIND (\\w+)/gm), match => match[1]);
          const save = /^\\/\\/!SAVE (\\w+)/m.exec(source)[1];
          const shader = this.compilePass(binds, source.replace(/^\\/\\/!.*$/gm, ''), save === 'MAIN');
          return { binds, save, shader };
        });
        this.models.set(model, passes);
      }
      return this.models.get(model);
    }

    allocateTexture(width, height, format, filter) {
      const gl = this.gl;
      const texture = gl.createTexture();
      this.textures.push(texture);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return texture;
    }

    configure(width, height) {
      const gl = this.gl;
      this.width = width;
      this.height = height;
      const portrait = width < height;
      const scale = Math.min((portrait ? 2160 : 3840) / width, (portrait ? 3840 : 2160) / height);
      this.canvas.width = Math.max(1, Math.round(width * scale));
      this.canvas.height = Math.max(1, Math.round(height * scale));
      const longest = Math.max(width, height);
      if (longest > this.maxTextureSize ||
          gl.drawingBufferWidth !== this.canvas.width || gl.drawingBufferHeight !== this.canvas.height) {
        throw new Error('图形设备不支持当前 4K 渲染尺寸');
      }
      for (const texture of this.textures) gl.deleteTexture(texture);
      this.textures = [];
      gl.activeTexture(gl.TEXTURE0);
      this.input = this.allocateTexture(width, height, gl.RGBA8, gl.LINEAR);
      this.renderPasses = [];
      this.output = this.input;
      if (scale <= 1 || longest * 2 > this.maxTextureSize) return;

      const stages = [];
      const lowResolution = Math.min(width, height) <= 540;
      // 限制高分辨率源的多层特征纹理开销。
      const fitsMediumModel = width * height <= 1920 * 1080;
      if (!lowResolution && fitsMediumModel) {
        stages.push({ model: ANIME4K_RESTORE_SOFT, factor: 1, strength: 0.25 });
      }
      if (scale > 1.2) {
        const model = lowResolution ? ANIME4K_DENOISE_M : fitsMediumModel ? ANIME4K_UPSCALE_M : ANIME4K_CNN;
        stages.push({ model, factor: 2, strength: 1 });
      }
      if (scale >= 4 && longest * 4 <= this.maxTextureSize) {
        stages.push({ model: ANIME4K_CNN, factor: 2, strength: 0.25 });
      }

      const featurePools = new Map();
      for (const [index, stage] of stages.entries()) {
        const key = width + 'x' + height;
        if (!featurePools.has(key)) featurePools.set(key, []);
        const nextWidth = width * stage.factor;
        const nextHeight = height * stage.factor;
        const direct = index === stages.length - 1 &&
          nextWidth === this.canvas.width && nextHeight === this.canvas.height;
        const destination = direct ? null : this.allocateTexture(nextWidth, nextHeight, gl.RGBA8, gl.LINEAR);
        this.planModel(this.getModel(stage.model), featurePools.get(key), stage, width, height, destination);
        this.output = destination;
        width = nextWidth;
        height = nextHeight;
      }
    }

    planModel(passes, pool, stage, width, height, destination) {
      const gl = this.gl;
      const live = new Map([['MAIN', this.output]]);
      const lastUse = new Map();
      passes.forEach(({ binds }, index) => binds.forEach(name => lastUse.set(name, index)));
      passes.forEach(({ binds, save, shader }, index) => {
        const final = save === 'MAIN';
        const output = final ? destination :
          pool.pop() || this.allocateTexture(width, height, gl.RGBA16F, gl.NEAREST);
        const factor = final ? stage.factor : 1;
        this.renderPasses.push({ shader, inputs: binds.map(name => live.get(name)),
          output, width: width * factor, height: height * factor, strength: stage.strength });
        live.set(save, output);
        for (const name of binds) {
          if (name !== 'MAIN' && lastUse.get(name) === index) {
            pool.push(live.get(name));
            live.delete(name);
          }
        }
      });
    }

    drawPass(pass, inputs, destination, width, height, strength = 1) {
      const gl = this.gl;
      // 纹理中的第 0 行对应视频顶部。只在最终显示时翻转 Y。
      gl.bindFramebuffer(gl.FRAMEBUFFER, destination ? this.framebuffer : null);
      if (destination) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, destination, 0);
      gl.viewport(0, 0, width, height);
      gl.useProgram(pass.program);
      gl.uniform1i(pass.flip, destination ? 0 : 1);
      if (pass.strength !== null) gl.uniform1f(pass.strength, strength);
      inputs.forEach((texture, index) => {
        gl.activeTexture(gl.TEXTURE0 + index);
        gl.bindTexture(gl.TEXTURE_2D, texture);
      });
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    draw() {
      if (!this.gl) this.initGL();
      const gl = this.gl;
      const { videoWidth: width, videoHeight: height } = this.video;
      const resized = width !== this.width || height !== this.height;
      const firstFrame = this.canvas.hidden;
      if (resized) this.configure(width, height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.input);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.video);

      for (const pass of this.renderPasses) {
        this.drawPass(pass.shader, pass.inputs, pass.output, pass.width, pass.height, pass.strength);
      }
      if (this.output) {
        this.drawPass(this.present, [this.output], null, this.canvas.width, this.canvas.height);
      }
      if (resized && gl.getError() !== gl.NO_ERROR) throw new Error('Anime4K 无法绘制当前视频');
      this.canvas.hidden = false;
      if (firstFrame || resized) {
        this.onFrame(width, height, this.canvas.width, this.canvas.height, this.renderPasses.length > 0);
      }
    }

    stop() {
      this.events.abort();
      this.cancelFrame();
      this.canvas.remove();
      const gl = this.gl;
      if (!gl) return;
      for (const texture of this.textures) gl.deleteTexture(texture);
      for (const program of this.programs) gl.deleteProgram(program);
      if (this.vertex) gl.deleteShader(this.vertex);
      if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      this.gl = null;
    }
  }

`;

let cachedRendererUrl;
async function anime4kUrl() {
  if (!cachedRendererUrl) {
    const bytes = new TextEncoder().encode(ANIME4K_CLIENT);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hash = Array.from(new Uint8Array(digest, 0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
    cachedRendererUrl = ANIME4K_PATH + '?v=' + hash;
  }
  return cachedRendererUrl;
}

// 只注入播放器控件。渲染器和模型由同源模块按需加载。
function anime4kTag(rendererUrl) {
  return `<style data-iwara-anime4k>
.video-js .vjs-control-bar .iwara-4k-button{display:flex;align-items:center;justify-content:center;flex:0 0 3.7em;width:3.7em;padding:0;color:inherit}
.video-js .iwara-4k-button span{padding:2px 4px;border:1px solid currentColor;border-radius:4px;font:700 11px/1.15 system-ui,sans-serif}
.video-js .iwara-4k-button[data-state=active] span{color:#afffd9;background:#164e3a}
.video-js .iwara-4k-button[data-state=pending] span{color:#fbd38d;border-style:dashed}
.video-js .iwara-4k-button[data-state=unavailable] span{color:#fbd38d}
.video-js .iwara-4k-status{position:absolute;top:10px;right:12px;z-index:5;max-width:calc(100% - 24px);padding:5px 10px;border-radius:6px;background:rgba(20,20,28,.82);color:white;font:12px/1.5 system-ui,sans-serif;pointer-events:none}
.video-js .iwara-4k-status[hidden],.video-js .anime4k-canvas[hidden]{display:none}
</style><script data-iwara-anime4k>
(() => {
  'use strict';
  const moduleUrl = '${rendererUrl}';
  const storageKey = 'iwara_proxy_anime4k_enabled';
  let enabled = true;
  try { enabled = localStorage.getItem(storageKey) !== '0'; } catch {}
  let active = null;
  let failures = 0;

  function attach(root, video) {
    const events = new AbortController();
    const { signal } = events;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'vjs-control vjs-button iwara-4k-button';
    button.setAttribute('aria-label', '4K 实时渲染');
    button.innerHTML = '<span aria-hidden="true">4K</span>';
    const status = document.createElement('div');
    status.className = 'iwara-4k-status';
    status.setAttribute('role', 'status');
    status.hidden = true;
    root.append(status);
    let renderer = null;
    let generation = 0;
    let timer;

    function update(state, title) {
      button.dataset.state = state;
      button.setAttribute('aria-pressed', String(enabled));
      button.setAttribute('aria-busy', String(state === 'pending'));
      button.title = title + (enabled ? ' · 点击关闭' : ' · 点击开启');
    }

    function notify(text) {
      clearTimeout(timer);
      status.textContent = text;
      status.hidden = false;
      timer = setTimeout(() => { status.hidden = true; }, 4000);
    }

    function stop() {
      generation++;
      renderer?.stop();
      renderer = null;
      clearTimeout(timer);
      status.hidden = true;
    }

    function fail(reason) {
      stop();
      update('unavailable', '4K 暂不可用');
      notify('4K 渲染失败 · ' + reason + '，继续播放原画');
    }

    async function start() {
      if (!enabled || signal.aborted || renderer || video.readyState < 2 ||
          button.dataset.state !== 'waiting') return;
      const current = ++generation;
      update('pending', '4K 正在准备');
      notify('4K 正在准备…');
      let module;
      try {
        const retry = failures ? (moduleUrl.includes('?') ? '&' : '?') + 'retry=' + failures : '';
        module = await import(moduleUrl + retry);
      } catch {
        if (current !== generation) return;
        failures++;
        fail('模块加载失败，可重新开启重试');
        return;
      }
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (current !== generation || !video.isConnected) return;
      try {
        renderer = new module.Anime4KRenderer(video, {
          canRender: () => document.fullscreenElement !== video && document.webkitFullscreenElement !== video &&
            !video.webkitDisplayingFullscreen && document.pictureInPictureElement !== video,
          onWaiting: () => update('pending', '4K 等待视频帧'),
          onFrame(width, height, outputWidth, outputHeight, enhanced) {
            const input = width + '×' + height;
            const summary = enhanced ? '4K 已开启 · ' + input + ' → ' + outputWidth + '×' + outputHeight : '4K 原画 · ' + input;
            update('active', summary);
            notify(summary);
          },
          onError(error) {
            fail(error.name === 'SecurityError' ? '视频不允许跨域读取' : error.message);
          },
        });
        renderer.start();
      } catch (error) { fail(error.message); }
    }

    function applyPreference() {
      if (enabled) {
        update('waiting', '4K 等待视频帧');
        start();
      } else {
        stop();
        update('off', '4K 实时渲染');
      }
    }

    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      enabled = !enabled;
      applyPreference();
      if (!enabled) notify('4K 已关闭');
      try { localStorage.setItem(storageKey, enabled ? '1' : '0'); }
      catch { notify('4K 设置仅在本页生效'); }
    }, { signal });
    for (const name of ['loadeddata', 'canplay', 'playing']) video.addEventListener(name, start, { signal });
    video.addEventListener('loadstart', () => {
      if (enabled && button.dataset.state === 'unavailable') update('waiting', '4K 等待视频帧');
    }, { signal });
    const refresh = () => renderer?.update(true);
    for (const name of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(name, refresh, { signal });
    for (const name of ['webkitbeginfullscreen', 'webkitendfullscreen', 'enterpictureinpicture', 'leavepictureinpicture']) {
      video.addEventListener(name, refresh, { signal });
    }
    applyPreference();

    return {
      video,
      place(bar) {
        const anchor = bar.querySelector('.vjs-resolution-button') || bar.querySelector('.vjs-settings-button') ||
          bar.querySelector('.vjs-fullscreen-control');
        if (anchor) {
          if (button.nextElementSibling !== anchor) anchor.before(button);
        } else if (button.parentNode !== bar) bar.append(button);
        if (renderer && renderer.canvas.parentNode !== video.parentNode) video.after(renderer.canvas);
      },
      destroy() {
        events.abort();
        stop();
        button.remove();
        status.remove();
      },
    };
  }

  // 原站通过 SPA 切页，播放器、视频元素和控制栏可能分别重建。
  let scheduled = false;
  function sync() {
    scheduled = false;
    const bar = location.pathname.startsWith('/video/') && document.querySelector('.video-js .vjs-control-bar');
    const root = bar && bar.closest('.video-js');
    const video = root && root.querySelector('video');
    if (active && active.video !== video) {
      active.destroy();
      active = null;
    }
    if (!video) return;
    if (!active) active = attach(root, video);
    active.place(bar);
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(sync);
  }
  const isElement = node => node.nodeType === 1;
  new MutationObserver(changes => {
    if (scheduled) return;
    for (const change of changes) {
      if (Array.prototype.some.call(change.addedNodes, isElement) ||
          Array.prototype.some.call(change.removedNodes, isElement)) {
        schedule();
        return;
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('loadeddata', schedule, true);
  window.addEventListener('popstate', schedule);
  window.addEventListener('pageshow', schedule);
  schedule();
})();
</script>`;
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

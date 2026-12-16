// Basic Auth和默认Token既可使用下方常量，也可通过Cloudflare环境变量设置（优先级更高）。
// Iwara登录账号与密码仅支持IWARA_USERNAME、IWARA_PASSWORD环境变量，请务必保存为Secret！
// Basic Auth对应的环境变量名分别为BASIC_AUTH_USER和BASIC_AUTH_PASS！
// Iwara Token可设置IWARA_AUTHORIZATION；自动登录请使用Secret设置IWARA_USERNAME和IWARA_PASSWORD！
// 如果你设置了默认Iwara Token或自动登录凭据，强烈建议同时启用Basic Auth保护共享账号能力！
const DEFAULT_BASIC_AUTH_USER = ''; // 设置访问的用户名
const DEFAULT_BASIC_AUTH_PASS = ''; // 设置访问的密码
const DEFAULT_IWARA_AUTHORIZATION = ''; // 设置默认使用Iwara账号的Token
const DEFAULT_NOTICE_API_URL = ''; // 设置通知接口URL
const DEFAULT_NEW_SITE_URL = ''; // 设置请求数接近免费计划上限时引导访问的新网站
const BACKEND_TOKEN_STATUS_RETRY_AFTER_SECONDS = 86400; // 前端请求检测后端Token有效期间隔(单位秒，默认1天，后端未设置token生效)
const WORKERS_FREE_DAILY_REQUEST_LIMIT = 100000; // Cloudflare Workers Free 每日请求数限制
const DIRECT_MODE_REMAINING_REQUESTS_THRESHOLD = 10000; // 当日剩余请求数低于等于该值时切换到直连模式
const PLAYBACK_MODE_CACHE_TTL_SECONDS = 90; // 代理模式下的请求量检查间隔（秒）
const NOTICE_API_CACHE_TTL_SECONDS = 300; // 通知接口缓存时长（秒）
const IWARA_LOGIN_URL = 'https://api.iwara.tv/user/login';
const IWARA_LOGIN_RETRY_COOLDOWN_MS = 60000;
const IWARA_TOKEN_REFRESH_SKEW_SECONDS = 60;

let cachedAutoIwaraAuthorization = '';
let iwaraLoginPromise = null;
let iwaraLoginRetryAfter = 0;
let lastIwaraLoginError = null;
let lastIwaraLoginAttemptAt = '';
let lastIwaraLoginResponseStatus = null;
let lastIwaraLoginResponseContentType = '';
let lastIwaraLoginSucceededAt = '';
let lastIwaraLoginFailureReason = '';

function pickEnvOrDefault(envValue, defaultValue = '') {
	const v = typeof envValue === 'string' ? envValue.trim() : '';
	if (v) return v;
	return (defaultValue || '').trim();
}

function normalizeHttpUrl(value) {
	const raw = String(value || '').trim();
	if (!raw) return '';
	try {
		const url = new URL(raw);
		if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
		return url.toString();
	} catch (_) {
		return '';
	}
}

function getUrlDisplayName(url) {
	if (!url) return '';
	try {
		return new URL(url).host;
	} catch (_) {
		return String(url || '').trim();
	}
}

function workerConfig(env) {
	return {
		basicUser: pickEnvOrDefault(env?.BASIC_AUTH_USER, DEFAULT_BASIC_AUTH_USER),
		basicPass: pickEnvOrDefault(env?.BASIC_AUTH_PASS, DEFAULT_BASIC_AUTH_PASS),
		iwaraAuthorization: pickEnvOrDefault(env?.IWARA_AUTHORIZATION, DEFAULT_IWARA_AUTHORIZATION),
		iwaraUsername: pickEnvOrDefault(env?.IWARA_USERNAME),
		iwaraPassword: typeof env?.IWARA_PASSWORD === 'string' ? env.IWARA_PASSWORD : ''
	};
}

function sanitizePlaybackMode(value) {
	return String(value || '').trim().toLowerCase() === 'direct' ? 'direct' : 'proxy';
}

function getPlaybackModeConfig(env) {
	const dailyLimitValue = Number.parseInt(pickEnvOrDefault(env?.WORKERS_DAILY_REQUEST_LIMIT, String(WORKERS_FREE_DAILY_REQUEST_LIMIT)), 10);
	const thresholdValue = Number.parseInt(pickEnvOrDefault(env?.DIRECT_MODE_REMAINING_REQUESTS_THRESHOLD, String(DIRECT_MODE_REMAINING_REQUESTS_THRESHOLD)), 10);
	const ttlValue = Number.parseInt(pickEnvOrDefault(env?.PLAYBACK_MODE_CACHE_TTL_SECONDS, String(PLAYBACK_MODE_CACHE_TTL_SECONDS)), 10);
	return {
		manualMode: sanitizePlaybackMode(pickEnvOrDefault(env?.FORCE_PLAYBACK_MODE, 'proxy')),
		manualModeRaw: pickEnvOrDefault(env?.FORCE_PLAYBACK_MODE, ''),
		accountTag: pickEnvOrDefault(env?.CF_ACCOUNT_TAG, ''),
		apiToken: pickEnvOrDefault(env?.CF_ANALYTICS_API_TOKEN, ''),
		scriptName: pickEnvOrDefault(env?.CF_WORKER_SCRIPT_NAME, ''),
		newSiteUrl: normalizeHttpUrl(pickEnvOrDefault(env?.NEW_SITE_URL, DEFAULT_NEW_SITE_URL)),
		dailyLimit: Number.isFinite(dailyLimitValue) && dailyLimitValue > 0 ? dailyLimitValue : WORKERS_FREE_DAILY_REQUEST_LIMIT,
		remainingThreshold: Number.isFinite(thresholdValue) && thresholdValue >= 0 ? thresholdValue : DIRECT_MODE_REMAINING_REQUESTS_THRESHOLD,
		cacheTtlSeconds: Number.isFinite(ttlValue) && ttlValue > 0 ? ttlValue : PLAYBACK_MODE_CACHE_TTL_SECONDS
	};
}

function getNoticeConfig(env) {
	const ttlValue = Number.parseInt(pickEnvOrDefault(env?.NOTICE_API_CACHE_TTL_SECONDS, String(NOTICE_API_CACHE_TTL_SECONDS)), 10);
	return {
		apiUrl: normalizeHttpUrl(pickEnvOrDefault(env?.NOTICE_API_URL, DEFAULT_NOTICE_API_URL)),
		cacheTtlSeconds: Number.isFinite(ttlValue) && ttlValue > 0 ? ttlValue : NOTICE_API_CACHE_TTL_SECONDS
	};
}

function unauthorizedResponse() {
	return new Response('Authentication required', {
		status: 401,
		headers: {
			'content-type': 'text/plain; charset=UTF-8',
			'WWW-Authenticate': 'Basic realm="IwaraProxy", charset="UTF-8"'
		}
	});
}

function verifyBasicAuth(request, env) {
	const cfg = workerConfig(env);
	const enabled = !!(cfg.basicUser || cfg.basicPass);
	if (!enabled) return null;

	const auth = request.headers.get('Authorization') || '';
	if (!auth.startsWith('Basic ')) return unauthorizedResponse();

	let decoded = '';
	try {
		decoded = atob(auth.slice(6));
	} catch {
		return unauthorizedResponse();
	}
	const idx = decoded.indexOf(':');
	const user = idx >= 0 ? decoded.slice(0, idx) : decoded;
	const pass = idx >= 0 ? decoded.slice(idx + 1) : '';
	if (user !== cfg.basicUser || pass !== cfg.basicPass) return unauthorizedResponse();
	return null;
}

function normalizeIwaraAuthorization(value) {
	const v = (value || '').trim();
	if (!v) return '';
	return /^Bearer\s+/i.test(v) ? v : ('Bearer ' + v);
}

function resolveUpstreamAuthorization(request, env) {
	const customizedToken = (request.headers.get('CustomizedToken') || '').trim();
	if (customizedToken) return normalizeIwaraAuthorization(customizedToken);
	const cfg = workerConfig(env);
	return normalizeIwaraAuthorization(cfg.iwaraAuthorization || '');
}

function buildProxyRequest(targetUrl, request, env, authorizationOverride) {
	const headers = new Headers(request.headers);

	headers.delete('Authorization');
	headers.delete('authorization');

	const customizedToken = (headers.get('CustomizedToken') || headers.get('customizedtoken') || '').trim();
	headers.delete('CustomizedToken');
	headers.delete('customizedtoken');

	const cfg = workerConfig(env);
	const backendAuthorization = authorizationOverride === undefined ? cfg.iwaraAuthorization : authorizationOverride;
	const upstreamAuthorization = normalizeIwaraAuthorization(customizedToken || backendAuthorization || '');
	if (upstreamAuthorization) {
		headers.set('Authorization', upstreamAuthorization);
	}

	return new Request(targetUrl, {
		method: request.method,
		headers,
		body: (request.method === 'GET' || request.method === 'HEAD') ? undefined : request.body,
		redirect: 'follow'
	});
}
function decodeJwtPayload(token) {
	try {
		const raw = (token || '').trim().replace(/^Bearer\s+/i, '');
		if (!raw) return null;
		const parts = raw.split('.');
		if (parts.length !== 3) return null;
		const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
		const padded = base64 + '='.repeat((4 - (base64.length % 4 || 4)) % 4);
		return JSON.parse(atob(padded));
	} catch {
		return null;
	}
}

function isIwaraAuthorizationFresh(authorization, skewSeconds = IWARA_TOKEN_REFRESH_SKEW_SECONDS) {
	const normalized = normalizeIwaraAuthorization(authorization);
	if (!normalized) return false;

	const payload = decodeJwtPayload(normalized);
	if (!payload || typeof payload.exp !== 'number') return true;
	return payload.exp > Math.floor(Date.now() / 1000) + Math.max(0, Number(skewSeconds) || 0);
}

function hasIwaraLoginCredentials(cfg) {
	return !!(cfg.iwaraUsername && cfg.iwaraPassword);
}

function hasPartialIwaraLoginCredentials(cfg) {
	return !!(cfg.iwaraUsername || cfg.iwaraPassword) && !hasIwaraLoginCredentials(cfg);
}

function invalidateAutoIwaraAuthorization() {
	cachedAutoIwaraAuthorization = '';
}

function safeIwaraLoginErrorMessage(error = lastIwaraLoginError) {
	return String(error?.message || error || '')
		.replace(/[\r\n\t]+/g, ' ')
		.trim()
		.slice(0, 300);
}

function classifyIwaraLoginFailure(responseStatus = lastIwaraLoginResponseStatus) {
	const status = Number(responseStatus);
	if (status === 429) return 'rate_limited';
	if (status === 400 || status === 401) return 'credentials_rejected';
	if (status === 403) return 'upstream_blocked';
	if (status >= 500 && status <= 599) return 'upstream_unavailable';
	if (status >= 200 && status <= 299) return 'invalid_response';
	if (!Number.isFinite(status) || status <= 0) return 'network_error';
	return 'unknown';
}

function getIwaraLoginRetryAfterSeconds() {
	return Math.max(0, Math.ceil((iwaraLoginRetryAfter - Date.now()) / 1000));
}

function getIwaraLoginFailurePublicInfo(reason = lastIwaraLoginFailureReason) {
	switch (reason) {
		case 'credentials_rejected':
			return {
				code: 'backend_login_credentials_rejected',
				message: 'Iwara登录凭据被拒绝，请站点管理员检查登录邮箱和密码。',
				shouldWarnUser: true
			};
		case 'invalid_response':
			return {
				code: 'backend_login_invalid_response',
				message: 'Iwara登录接口响应中没有可用Token，请站点管理员检查接口是否发生变化。',
				shouldWarnUser: true
			};
		case 'rate_limited':
			return {
				code: 'backend_login_rate_limited',
				message: 'Iwara登录接口暂时限流，Worker会在冷却结束后自动重试。',
				shouldWarnUser: false
			};
		case 'upstream_blocked':
			return {
				code: 'backend_login_upstream_blocked',
				message: 'Iwara登录接口暂时受到上游访问限制，Worker稍后会自动重试。',
				shouldWarnUser: false
			};
		case 'upstream_unavailable':
		case 'network_error':
		default:
			return {
				code: 'backend_login_temporarily_unavailable',
				message: 'Iwara登录接口暂时不可用，Worker稍后会自动重试。',
				shouldWarnUser: false
			};
	}
}

function logIwaraLoginEvent(level, event, details = {}) {
	const message = JSON.stringify({ event, ...details });
	if (level === 'warn') console.warn('[iwara-auto-login]', message);
	else console.info('[iwara-auto-login]', message);
}

function getAuthorizationExpiry(authorization) {
	const payload = decodeJwtPayload(authorization);
	if (!payload || typeof payload.exp !== 'number') return null;
	const date = new Date(payload.exp * 1000);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function getIwaraLoginDiagnostics(env, backendStatus) {
	const cfg = workerConfig(env);
	const configuredAuthorization = normalizeIwaraAuthorization(cfg.iwaraAuthorization);
	const configuredTokenIsFresh = isIwaraAuthorizationFresh(configuredAuthorization, 0);
	const cachedTokenIsFresh = isIwaraAuthorizationFresh(cachedAutoIwaraAuthorization, 0);
	const retryAfterSeconds = getIwaraLoginRetryAfterSeconds();

	return {
		status: backendStatus?.status || 'unknown',
		configured: {
			manualToken: !!configuredAuthorization,
			username: !!cfg.iwaraUsername,
			password: !!cfg.iwaraPassword
		},
		authorizationSource: configuredTokenIsFresh
			? 'configured_token'
			: (cachedTokenIsFresh ? 'auto_login_cache' : 'none'),
		autoLogin: {
			endpoint: IWARA_LOGIN_URL,
			attempted: !!lastIwaraLoginAttemptAt,
			lastAttemptAt: lastIwaraLoginAttemptAt || null,
			lastResponseStatus: lastIwaraLoginResponseStatus,
			lastResponseContentType: lastIwaraLoginResponseContentType || null,
			lastSucceededAt: lastIwaraLoginSucceededAt || null,
			cachedTokenAvailable: cachedTokenIsFresh,
			cachedTokenExpiresAt: getAuthorizationExpiry(cachedAutoIwaraAuthorization),
			loginInFlight: !!iwaraLoginPromise,
			retryAfterSeconds,
			failureReason: lastIwaraLoginFailureReason || null,
			lastError: safeIwaraLoginErrorMessage() || null
		}
	};
}

async function getAutoIwaraAuthorization(env, forceRefresh = false) {
	const cfg = workerConfig(env);
	if (!hasIwaraLoginCredentials(cfg)) {
		throw new Error('Iwara自动登录账号或密码未完整配置');
	}

	if (!forceRefresh && isIwaraAuthorizationFresh(cachedAutoIwaraAuthorization)) {
		return cachedAutoIwaraAuthorization;
	}
	if (iwaraLoginPromise) return iwaraLoginPromise;
	if (Date.now() < iwaraLoginRetryAfter) {
		throw lastIwaraLoginError || new Error('Iwara自动登录暂时处于重试冷却中');
	}

	if (forceRefresh) invalidateAutoIwaraAuthorization();
	const currentPromise = (async () => {
		try {
			lastIwaraLoginAttemptAt = new Date().toISOString();
			lastIwaraLoginResponseStatus = null;
			lastIwaraLoginResponseContentType = '';
			logIwaraLoginEvent('info', 'request_started', {
				endpoint: IWARA_LOGIN_URL,
				forceRefresh: !!forceRefresh,
				hasUsername: !!cfg.iwaraUsername,
				hasPassword: !!cfg.iwaraPassword
			});
			const response = await fetch(IWARA_LOGIN_URL, {
				method: 'POST',
				headers: {
					'Accept': 'application/json',
					'Accept-Language': 'zh-CN,zh;q=0.9',
					'Content-Type': 'application/json',
					'Origin': 'https://www.iwara.tv',
					'Priority': 'u=1, i',
					'Referer': 'https://www.iwara.tv/',
					'Sec-CH-UA': '"Not(A:Brand";v="8", "Chromium";v="144", "Google Chrome";v="144"',
					'Sec-CH-UA-Mobile': '?0',
					'Sec-CH-UA-Platform': '"Windows"',
					'Sec-Fetch-Dest': 'empty',
					'Sec-Fetch-Mode': 'cors',
					'Sec-Fetch-Site': 'same-site',
					'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36',
					'X-Site': 'www.iwara.tv'
				},
				body: JSON.stringify({
					email: cfg.iwaraUsername,
					password: cfg.iwaraPassword
				})
			});
			lastIwaraLoginResponseStatus = response.status;
			lastIwaraLoginResponseContentType = (response.headers.get('content-type') || '').slice(0, 200);
			logIwaraLoginEvent('info', 'response_received', {
				status: response.status,
				ok: response.ok,
				contentType: lastIwaraLoginResponseContentType || null
			});

			if (!response.ok) {
				const contentType = lastIwaraLoginResponseContentType
					? '（' + lastIwaraLoginResponseContentType + '）'
					: '';
				throw new Error('Iwara登录接口返回HTTP ' + response.status + contentType);
			}
			const data = await response.json().catch(() => null);
			const authorization = normalizeIwaraAuthorization(data && data.token);
			if (!authorization) {
				throw new Error('Iwara登录响应中缺少Token');
			}

			cachedAutoIwaraAuthorization = authorization;
			iwaraLoginRetryAfter = 0;
			lastIwaraLoginError = null;
			lastIwaraLoginFailureReason = '';
			lastIwaraLoginSucceededAt = new Date().toISOString();
			logIwaraLoginEvent('info', 'login_succeeded', {
				tokenType: decodeJwtPayload(authorization) ? 'jwt' : 'opaque',
				tokenExpiresAt: getAuthorizationExpiry(authorization)
			});
			return authorization;
		} catch (error) {
			invalidateAutoIwaraAuthorization();
			iwaraLoginRetryAfter = Date.now() + IWARA_LOGIN_RETRY_COOLDOWN_MS;
			lastIwaraLoginError = error instanceof Error ? error : new Error(String(error));
			lastIwaraLoginFailureReason = classifyIwaraLoginFailure();
			logIwaraLoginEvent('warn', 'login_failed', {
				error: safeIwaraLoginErrorMessage(lastIwaraLoginError),
				reason: lastIwaraLoginFailureReason,
				retryAfterSeconds: Math.ceil(IWARA_LOGIN_RETRY_COOLDOWN_MS / 1000)
			});
			throw lastIwaraLoginError;
		}
	})();

	iwaraLoginPromise = currentPromise;
	try {
		return await currentPromise;
	} finally {
		if (iwaraLoginPromise === currentPromise) iwaraLoginPromise = null;
	}
}

async function resolveBackendIwaraAuthorization(env) {
	const cfg = workerConfig(env);
	const configuredAuthorization = normalizeIwaraAuthorization(cfg.iwaraAuthorization);
	if (isIwaraAuthorizationFresh(configuredAuthorization)) return configuredAuthorization;

	if (hasIwaraLoginCredentials(cfg)) {
		try {
			return await getAutoIwaraAuthorization(env);
		} catch (_) {
			// 自动登录失败时仍保留原请求行为，让公开内容可以在无Token状态下继续访问。
		}
	}
	return configuredAuthorization;
}

async function fetchIwaraProxy(targetUrl, request, env) {
	const customizedToken = (request.headers.get('CustomizedToken') || '').trim();
	if (customizedToken) {
		return fetch(buildProxyRequest(targetUrl, request, env));
	}

	const authorization = await resolveBackendIwaraAuthorization(env);
	const response = await fetch(buildProxyRequest(targetUrl, request, env, authorization));
	if (response.status !== 401 || !hasIwaraLoginCredentials(workerConfig(env))) {
		return response;
	}

	try {
		const refreshedAuthorization = await getAutoIwaraAuthorization(env, true);
		return fetch(buildProxyRequest(targetUrl, request, env, refreshedAuthorization));
	} catch (_) {
		return response;
	}
}

async function fetchSignedVideo(target, request) {
	const headers = new Headers();
	for (const name of ['Range', 'If-Range', 'Accept', 'Accept-Encoding', 'User-Agent']) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	try {
		return await fetch(target, { method: 'GET', headers, redirect: 'follow' });
	} catch (_) {
		return jsonResponse({ error: '无法连接视频服务器' }, 502);
	}
}

async function getBackendTokenStatus(env, { allowLogin = true } = {}) {
	const cfg = workerConfig(env);
	const token = normalizeIwaraAuthorization(cfg.iwaraAuthorization || '');
	if (isIwaraAuthorizationFresh(token, 0)) return { status: 'valid' };
	if (hasPartialIwaraLoginCredentials(cfg)) return { status: 'login_misconfigured' };

	if (hasIwaraLoginCredentials(cfg)) {
		// 首页只读当前实例的状态。视频请求和显式 /token-status 检查才发起登录。
		if (allowLogin) {
			try {
				await getAutoIwaraAuthorization(env);
				return { status: 'valid' };
			} catch (_) {
				// 登录失败与冷却期共用相同的状态提示。
			}
		} else {
			if (isIwaraAuthorizationFresh(cachedAutoIwaraAuthorization, 0)) return { status: 'valid' };
			if (!getIwaraLoginRetryAfterSeconds()) return { status: 'pending' };
		}
		return {
			status: 'login_failed',
			failureReason: lastIwaraLoginFailureReason || classifyIwaraLoginFailure(),
			retryAfterSeconds: getIwaraLoginRetryAfterSeconds() || Math.ceil(IWARA_LOGIN_RETRY_COOLDOWN_MS / 1000)
		};
	}
	if (!token) return { status: 'not_configured' };

	const payload = decodeJwtPayload(token);
	if (!payload || typeof payload.exp !== 'number') {
		return { status: 'expired' };
	}
	const now = Math.floor(Date.now() / 1000);
	return payload.exp > now ? { status: 'valid' } : { status: 'expired' };
}

function buildDirectModeNotice(newSiteUrl) {
	const baseNotice = '当前为视频直连模式，播放和下载会直接访问 Iwara 视频源。若当前网络无法直连，请稍后重试。免费额度将在北京时间早上 8 点（UTC 0 点）重置。';
	if (!newSiteUrl) return baseNotice;
	const siteName = getUrlDisplayName(newSiteUrl);
	return baseNotice + (siteName ? ` 也可以前往备用站点 ${siteName} 继续观看。` : ' 也可以前往备用站点继续观看。');
}

function getUtcDayRange(now = new Date()) {
	const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
	return {
		dayKey: start.toISOString().slice(0, 10),
		startIso: start.toISOString(),
		nowIso: now.toISOString(),
		secondsUntilReset: Math.ceil((start.getTime() + 86400000 - now.getTime()) / 1000)
	};
}

function buildPlaybackModeCacheKey(config, dayKey) {
	const key = new URL('https://playback-mode-cache.internal/v2/' + encodeURIComponent(config.scriptName));
	key.searchParams.set('account', config.accountTag);
	key.searchParams.set('day', dayKey);
	key.searchParams.set('limit', config.dailyLimit);
	key.searchParams.set('threshold', config.remainingThreshold);
	return new Request(key);
}

async function readCachedPlaybackMode(cacheKey) {
	try {
		const response = await caches.default.match(cacheKey);
		const data = response && await response.json();
		if (data?.mode === 'proxy' || data?.mode === 'direct') return data;
	} catch (_) { }
	return null;
}

async function shouldRedirectVideo(env) {
	const config = getPlaybackModeConfig(env);
	if (config.manualModeRaw) return config.manualMode === 'direct';
	if (!config.accountTag || !config.apiToken || !config.scriptName) return false;
	const cached = await readCachedPlaybackMode(buildPlaybackModeCacheKey(config, getUtcDayRange().dayKey));
	return cached?.mode === 'direct';
}

function buildNoticeCacheKey(apiUrl) {
	return new Request(`https://notice-cache.internal/?url=${encodeURIComponent(apiUrl || '')}`);
}

function normalizeNoticeBootstrap(data) {
	return {
		hasNotice: !!(data && data.hasNotice),
		title: String(data && data.title || '通知').slice(0, 200),
		content: String(data && data.content || '').slice(0, 20000),
		showOnce: !!(data && data.showOnce),
		noticeId: String(data && data.noticeId || '').slice(0, 200),
		checkedAt: new Date().toISOString()
	};
}

async function queryWorkerRequestsToday(config, signal) {
	const range = getUtcDayRange();
	const query = `query GetWorkersAnalytics($accountTag: string, $datetimeStart: string, $datetimeEnd: string, $scriptName: string) {
		viewer {
			accounts(filter: { accountTag: $accountTag }) {
				workersInvocationsAdaptive(limit: 100, filter: {
					scriptName: $scriptName,
					datetime_geq: $datetimeStart,
					datetime_leq: $datetimeEnd
				}) {
					sum { requests }
				}
			}
		}
	}`;
	const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
		method: 'POST',
		signal,
		headers: {
			'Authorization': `Bearer ${config.apiToken}`,
			'Content-Type': 'application/json',
			'Accept': 'application/json'
		},
		body: JSON.stringify({
			query,
			variables: {
				accountTag: config.accountTag,
				datetimeStart: range.startIso,
				datetimeEnd: range.nowIso,
				scriptName: config.scriptName
			}
		})
	});
	if (!response.ok) {
		throw new Error(`Cloudflare Analytics API 返回状态异常：${response.status}`);
	}
	const result = await response.json().catch(() => null);
	const apiErrors = Array.isArray(result?.errors) ? result.errors : [];
	if (apiErrors.length > 0) {
		throw new Error(apiErrors[0]?.message || 'Cloudflare Analytics API 返回错误');
	}
	const rows = result?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
	if (!Array.isArray(rows)) {
		throw new Error('Cloudflare Analytics API 未返回有效的请求数据');
	}
	const requests = rows.reduce((total, row) => total + Number(row?.sum?.requests || 0), 0);
	if (!Number.isFinite(requests) || requests < 0) {
		throw new Error('Cloudflare Analytics API 未返回有效的请求数');
	}
	return { requests, checkedAt: range.nowIso, dayKey: range.dayKey };
}

async function getPlaybackModeBootstrap(env, options = {}) {
	const config = getPlaybackModeConfig(env);
	const checkedAt = new Date().toISOString();
	const bypassCache = !!options.bypassCache;
	if (config.manualModeRaw) {
		return {
			mode: config.manualMode,
			source: 'manual_override',
			requestLimit: config.dailyLimit,
			remainingThreshold: config.remainingThreshold,
			estimatedUsedRequests: null,
			estimatedRemainingRequests: null,
			checkedAt,
			notice: config.manualMode === 'direct' ? buildDirectModeNotice(config.newSiteUrl) : '',
			newSiteUrl: config.manualMode === 'direct' ? config.newSiteUrl : ''
		};
	}
	if (!config.accountTag || !config.apiToken || !config.scriptName) {
		return {
			mode: 'proxy',
			source: 'analytics_not_configured',
			requestLimit: config.dailyLimit,
			remainingThreshold: config.remainingThreshold,
			estimatedUsedRequests: null,
			estimatedRemainingRequests: null,
			checkedAt,
			notice: '',
			newSiteUrl: ''
		};
	}

	const range = getUtcDayRange();
	const cacheKey = buildPlaybackModeCacheKey(config, range.dayKey);
	if (!bypassCache) {
		const cached = await readCachedPlaybackMode(cacheKey);
		if (cached) {
			return {
				...cached,
				cacheHit: true,
				notice: cached.mode === 'direct' ? buildDirectModeNotice(config.newSiteUrl) : '',
				newSiteUrl: cached.mode === 'direct' ? config.newSiteUrl : ''
			};
		}
	}

	try {
		const usage = await queryWorkerRequestsToday(config, options.signal);
		const estimatedRemainingRequests = Math.max(0, config.dailyLimit - usage.requests);
		const mode = estimatedRemainingRequests <= config.remainingThreshold ? 'direct' : 'proxy';
		const payload = {
			mode,
			source: 'cloudflare_graphql_analytics',
			requestLimit: config.dailyLimit,
			remainingThreshold: config.remainingThreshold,
			estimatedUsedRequests: usage.requests,
			estimatedRemainingRequests,
			checkedAt: usage.checkedAt,
			notice: mode === 'direct' ? buildDirectModeNotice(config.newSiteUrl) : '',
			newSiteUrl: mode === 'direct' ? config.newSiteUrl : '',
			cacheHit: false
		};
		try {
			// 当日已进入直连时保留决定，旧页面的 /view 请求无需重新查 Analytics。
			const ttl = mode === 'direct'
				? range.secondsUntilReset
				: Math.min(config.cacheTtlSeconds, range.secondsUntilReset);
			await caches.default.put(cacheKey, new Response(JSON.stringify(payload), {
				headers: {
					'content-type': 'application/json;charset=UTF-8',
					'cache-control': `public, max-age=${ttl}`
				}
			}));
		} catch (_) { }
		return payload;
	} catch (error) {
		return {
			mode: 'proxy',
			source: 'analytics_error',
			requestLimit: config.dailyLimit,
			remainingThreshold: config.remainingThreshold,
			estimatedUsedRequests: null,
			estimatedRemainingRequests: null,
			checkedAt,
			notice: '',
			newSiteUrl: '',
			cacheHit: false,
			error: error instanceof Error ? error.message : String(error || 'unknown_error')
		};
	}
}

async function getPlaybackModeDebugInfo(env, options = {}) {
	const config = getPlaybackModeConfig(env);
	const modeState = await getPlaybackModeBootstrap(env, options);
	const missingConfig = [];
	if (!config.accountTag) missingConfig.push('CF_ACCOUNT_TAG');
	if (!config.apiToken) missingConfig.push('CF_ANALYTICS_API_TOKEN');
	if (!config.scriptName) missingConfig.push('CF_WORKER_SCRIPT_NAME');
	return {
		mode: modeState.mode,
		source: modeState.source,
		cacheHit: !!modeState.cacheHit,
		bypassCache: !!options.bypassCache,
		requestLimit: modeState.requestLimit,
		remainingThreshold: modeState.remainingThreshold,
		estimatedUsedRequests: modeState.estimatedUsedRequests,
		estimatedRemainingRequests: modeState.estimatedRemainingRequests,
		checkedAt: modeState.checkedAt,
		notice: modeState.notice || '',
		error: modeState.error || '',
		config: {
			manualModeRaw: config.manualModeRaw,
			manualMode: config.manualMode,
			hasAccountTag: !!config.accountTag,
			scriptName: config.scriptName,
			newSiteUrl: config.newSiteUrl,
			hasApiToken: !!config.apiToken,
			dailyLimit: config.dailyLimit,
			remainingThreshold: config.remainingThreshold,
			cacheTtlSeconds: config.cacheTtlSeconds,
			missingConfig
		},
		utcDayRange: getUtcDayRange()
	};
}

async function getNoticeBootstrap(env) {
	const config = getNoticeConfig(env);
	if (!config.apiUrl) return normalizeNoticeBootstrap({ hasNotice: false });

	const cacheKey = buildNoticeCacheKey(config.apiUrl);
	try {
		const cached = await caches.default.match(cacheKey);
		if (cached) {
			const data = await cached.json().catch(() => null);
			if (data && typeof data === 'object') return normalizeNoticeBootstrap(data);
		}
	} catch (_) { }

	try {
		const response = await fetch(config.apiUrl, {
			headers: { 'Accept': 'application/json' },
			signal: AbortSignal.timeout(2500)
		});
		if (!response.ok) throw new Error(`通知接口返回状态异常：${response.status}`);
		const data = normalizeNoticeBootstrap(await response.json().catch(() => null));
		try {
			await caches.default.put(cacheKey, new Response(JSON.stringify(data), {
				headers: {
					'content-type': 'application/json;charset=UTF-8',
					'cache-control': `public, max-age=${config.cacheTtlSeconds}`
				}
			}));
		} catch (_) { }
		return data;
	} catch (_) {
		return normalizeNoticeBootstrap({ hasNotice: false });
	}
}

// 按实际响应字节计算 SHA-256，每个实例只保留计算完成的路径。
let cachedAssetPaths;
async function getAssetPaths() {
	if (cachedAssetPaths) return cachedAssetPaths;
	const encoder = new TextEncoder();
	const entries = await Promise.all(Object.entries(PAGE_ASSETS).map(async ([name, asset]) => {
		const bytes = typeof asset.body === 'string' ? encoder.encode(asset.body) : asset.body;
		const digest = await crypto.subtle.digest('SHA-256', bytes);
		const hash = Array.from(new Uint8Array(digest, 0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
		return [name, `/assets/${name}.${hash}.${asset.extension}`];
	}));
	cachedAssetPaths = Object.fromEntries(entries);
	return cachedAssetPaths;
}

async function getPageBootstrap(env) {
	const [backendTokenStatus, playbackMode, notice] = await Promise.all([
		getBackendTokenStatus(env, { allowLogin: false }),
		getPlaybackModeBootstrap(env, { signal: AbortSignal.timeout(3500) }),
		getNoticeBootstrap(env)
	]);
	const retryAfterSeconds = backendTokenStatus.status === 'not_configured'
		? BACKEND_TOKEN_STATUS_RETRY_AFTER_SECONDS
		: (backendTokenStatus.status === 'login_failed'
			? (backendTokenStatus.retryAfterSeconds || Math.ceil(IWARA_LOGIN_RETRY_COOLDOWN_MS / 1000))
			: (backendTokenStatus.status === 'login_misconfigured' ? 60 : 0));
	const loginFailureInfo = backendTokenStatus.status === 'login_failed'
		? getIwaraLoginFailurePublicInfo(backendTokenStatus.failureReason)
		: null;
	return {
		token: {
			status: backendTokenStatus.status,
			retryAfterSeconds,
			failureReason: backendTokenStatus.failureReason || '',
			message: loginFailureInfo?.message || ''
		},
		playback: {
			mode: playbackMode.mode,
			checkedAt: playbackMode.checkedAt,
			notice: playbackMode.notice,
			newSiteUrl: playbackMode.newSiteUrl
		},
		notice
	};
}

function isAllowedIwaraViewTarget(target) {
	return (target.protocol === 'http:' || target.protocol === 'https:')
		&& /^[a-z0-9-]+\.iwara\.tv$/i.test(target.hostname)
		&& target.pathname === '/view'
		&& !target.username && !target.password && !target.port && !target.hash;
}

async function handleVideoProxy(url, request, env) {
	const values = url.searchParams.getAll('url');
	if (values.length !== 1 || !values[0] || [...url.searchParams].length !== 1) {
		return jsonResponse({ error: '请仅通过 url 参数传入完整编码的播放链接' }, 400);
	}

	let target;
	try {
		// 兼容浏览器脚本的双重编码。已解开的 URL 则保留签名内的转义。
		const raw = values[0];
		target = new URL(/^https?%3a%2f%2f/i.test(raw) ? decodeURIComponent(raw) : raw);
	} catch (_) {
		return jsonResponse({ error: 'url 参数格式错误' }, 400);
	}
	if (!isAllowedIwaraViewTarget(target)) {
		return jsonResponse({ error: '播放链接不符合代理规则' }, 403);
	}

	const expires = target.searchParams.getAll('expires');
	const timestamp = Number(expires[0]);
	if (expires.length !== 1 || !/^\d+$/.test(expires[0]) ||
		!Number.isSafeInteger(timestamp) || timestamp <= Math.floor(Date.now() / 1000)) {
		return jsonResponse({ error: '播放链接已过期或缺少有效的 expires，请重新获取播放链接' }, 410);
	}

	if (await shouldRedirectVideo(env)) {
		return new Response(null, { status: 302, headers: { 'Location': target.href, 'Cache-Control': 'no-store' } });
	}
	return fetchSignedVideo(target, request);
}

function isAllowedProxyMethod(method) {
	const mth = String(method || '').toUpperCase();
	return mth === 'GET' || mth === 'OPTIONS';
}

function isProxyPath(pathname) {
	return pathname.startsWith('/video/') || pathname.startsWith('/videos') || pathname.startsWith('/file/') || pathname === '/view';
}

function normalizePresenceSessionId(value) {
	const v = String(value || '').trim();
	return /^[a-zA-Z0-9_-]{12,120}$/.test(v) ? v : '';
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
	return new Response(JSON.stringify(data), {
		status,
		headers: Object.assign({
			'content-type': 'application/json;charset=UTF-8',
			'cache-control': 'no-store'
		}, extraHeaders)
	});
}

function getOnlineCounterStub(env) {
	const namespace = env && env.ONLINE_COUNTER;
	if (!namespace || typeof namespace.idFromName !== 'function' || typeof namespace.get !== 'function') {
		return null;
	}
	return namespace.get(namespace.idFromName('global-site-presence'));
}

function buildDurableObjectRequest(targetUrl, request) {
	return new Request(targetUrl, request);
}

function getSocketSessionId(socket) {
	try {
		const attachment = socket.deserializeAttachment();
		return normalizePresenceSessionId(attachment && attachment.sessionId);
	} catch {
		return '';
	}
}

function countUniquePresenceSessions(sockets) {
	const sessionIds = new Set();
	for (const socket of sockets || []) {
		const sessionId = getSocketSessionId(socket);
		if (sessionId) sessionIds.add(sessionId);
	}
	return sessionIds.size;
}

function createPresencePayload(online) {
	return JSON.stringify({
		type: 'site_online_count',
		online: Math.max(0, Number(online) || 0),
		ts: Date.now()
	});
}

export class OnlineCounterDurableObject {
	constructor(state, env) {
		this.state = state;
		this.env = env;
	}

	getOnlineCount() {
		return countUniquePresenceSessions(this.state.getWebSockets());
	}

	broadcastOnlineCount() {
		const payload = createPresencePayload(this.getOnlineCount());
		for (const socket of this.state.getWebSockets()) {
			try {
				socket.send(payload);
			} catch (_) { }
		}
	}

	closeDuplicateSessions(sessionId, keepSocket = null) {
		for (const socket of this.state.getWebSockets()) {
			if (socket === keepSocket) continue;
			if (getSocketSessionId(socket) !== sessionId) continue;
			try {
				socket.close(1000, 'session replaced');
			} catch (_) { }
		}
	}

	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === '/count') {
			return jsonResponse({ online: this.getOnlineCount() });
		}

		const upgradeHeader = request.headers.get('Upgrade') || '';
		if (upgradeHeader.toLowerCase() !== 'websocket') {
			return jsonResponse({ error: '预期 WebSocket 升级请求！' }, 426, { 'upgrade': 'websocket' });
		}

		const sessionId = normalizePresenceSessionId(url.searchParams.get('sid'));
		if (!sessionId) {
			return jsonResponse({ error: '缺少有效的会话标识！' }, 400);
		}

		const webSocketPair = new WebSocketPair();
		const clientSocket = webSocketPair[0];
		const serverSocket = webSocketPair[1];

		this.closeDuplicateSessions(sessionId);
		this.state.acceptWebSocket(serverSocket);
		serverSocket.serializeAttachment({ sessionId });

		this.broadcastOnlineCount();
		return new Response(null, {
			status: 101,
			webSocket: clientSocket
		});
	}

	webSocketMessage(ws, message) {
		if (String(message || '').trim().toLowerCase() === 'ping') {
			try {
				ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
			} catch (_) { }
		}
	}

	webSocketClose() {
		this.broadcastOnlineCount();
	}

	webSocketError(ws) {
		try {
			ws.close(1011, 'socket error');
		} catch (_) { }
		this.broadcastOnlineCount();
	}
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname === '/favicon.ico' && (request.method === 'GET' || request.method === 'HEAD')) {
			return new Response(null, { status: 204, headers: { 'Cache-Control': 'public, max-age=86400' } });
		}
		const authFailed = verifyBasicAuth(request, env);
		if (authFailed) return authFailed;

		if (url.pathname.startsWith('/assets/')) {
			const paths = await getAssetPaths();
			const name = Object.keys(paths).find(key => paths[key] === url.pathname);
			if (name) {
				if (request.method !== 'GET' && request.method !== 'HEAD') {
					return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
				}
				const asset = PAGE_ASSETS[name];
				return new Response(request.method === 'HEAD' ? null : asset.body, {
					headers: {
						'Content-Type': asset.type,
						'Cache-Control': 'public, max-age=31536000, immutable',
						'X-Content-Type-Options': 'nosniff'
					}
				});
			}
		}
		if (url.pathname === '/bootstrap') {
			if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
			return jsonResponse(await getPageBootstrap(env));
		}

		if (isProxyPath(url.pathname) && !isAllowedProxyMethod(request.method)) {
			return new Response(JSON.stringify({ error: '仅允许代理GET和OPTIONS请求！' }), {
				status: 403,
				headers: { 'content-type': 'application/json;charset=UTF-8', 'allow': 'GET, OPTIONS' }
			});
		}
		if (isProxyPath(url.pathname) && String(request.method || '').toUpperCase() === 'OPTIONS') {
			return new Response(null, {
				status: 204,
				headers: {
					'allow': 'GET, OPTIONS',
					'access-control-allow-methods': 'GET, OPTIONS',
					'access-control-allow-origin': '*',
					'access-control-allow-headers': 'Content-Type, CustomizedToken, X-Version, Range, If-Range'
				}
			});
		}

		if (url.pathname === '/token-status') {
			const status = await getBackendTokenStatus(env);
			if (url.searchParams.get('debug') === '1') {
				return jsonResponse(getIwaraLoginDiagnostics(env, status), 200, {
					'cache-control': 'no-store'
				});
			}
			if (status.status === 'not_configured') {
				return new Response(null, {
					status: 204,
					headers: { 'Retry-After': String(BACKEND_TOKEN_STATUS_RETRY_AFTER_SECONDS) }
				});
			}
			if (status.status === 'valid') {
				return new Response(null, { status: 204 });
			}
			if (status.status === 'login_misconfigured') {
				return jsonResponse({
					code: 'backend_login_misconfigured',
					message: 'Iwara自动登录配置不完整，请同时设置IWARA_USERNAME和IWARA_PASSWORD！'
				}, 200, { 'Retry-After': '60' });
			}
			if (status.status === 'login_failed') {
				const failureInfo = getIwaraLoginFailurePublicInfo(status.failureReason);
				return jsonResponse({
					code: failureInfo.code,
					reason: status.failureReason || 'unknown',
					message: failureInfo.message,
					shouldWarnUser: failureInfo.shouldWarnUser
				}, 200, { 'Retry-After': String(status.retryAfterSeconds || 60) });
			}
			return new Response(JSON.stringify({ code: 'backend_token_expired', message: '后端设置的token已过期！' }), {
				status: 200,
				headers: { 'content-type': 'application/json;charset=UTF-8' }
			});
		} else if (url.pathname === '/online-count' || url.pathname === '/online-presence') {
			const counterStub = getOnlineCounterStub(env);
			if (!counterStub) {
				return jsonResponse({ error: 'ONLINE_COUNTER Durable Object 未绑定！' }, 503);
			}

			const targetUrl = new URL(request.url);
			targetUrl.pathname = url.pathname === '/online-count' ? '/count' : '/ws';
			targetUrl.search = url.search;
			return counterStub.fetch(buildDurableObjectRequest(targetUrl.toString(), request));
		} else if (url.pathname === '/playback-mode-debug') {
			const cfg = workerConfig(env);
			const basicAuthEnabled = !!(cfg.basicUser || cfg.basicPass);
			const bypassCache = basicAuthEnabled && url.searchParams.get('refresh') === '1';
			return jsonResponse(await getPlaybackModeDebugInfo(env, { bypassCache }));
		} else if (url.pathname === '/') {
			return new Response(renderHtml(env, await getAssetPaths()), {
				headers: {
					"content-type": "text/html;charset=UTF-8",
					"cache-control": "no-store",
				},
			});
		} else if (url.pathname.startsWith('/video/') || url.pathname.startsWith('/videos')) {
			url.hostname = 'apiq.iwara.tv';
			return fetchIwaraProxy(url.toString(), request, env);
		} else if (url.pathname === '/view') {
			return handleVideoProxy(url, request, env);
		} else if (url.pathname.startsWith('/file/')) {
			url.hostname = 'filesq.iwara.tv';
			return fetchIwaraProxy(url.toString(), request, env);
		}
		if (typeof env?.ASSETS?.fetch === 'function') return env.ASSETS.fetch(request);
		return new Response('Not Found', { status: 404 });
	}

};



// 网站源码
// 内嵌仓库根目录的 sweetalert.min.js，支持在控制台粘贴单文件部署。
const SWEETALERT_CLIENT = `/*!
 * SweetAlert 2.1.2 | https://github.com/t4t5/sweetalert
 * The MIT License (MIT)
 * Copyright (c) 2014-present Tristan Edwards
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
` + "!function(t,e){\"object\"==typeof exports&&\"object\"==typeof module?module.exports=e():\"function\"==typeof define&&define.amd?define([],e):\"object\"==typeof exports?exports.swal=e():t.swal=e()}(this,function(){return function(t){function e(o){if(n[o])return n[o].exports;var r=n[o]={i:o,l:!1,exports:{}};return t[o].call(r.exports,r,r.exports,e),r.l=!0,r.exports}var n={};return e.m=t,e.c=n,e.d=function(t,n,o){e.o(t,n)||Object.defineProperty(t,n,{configurable:!1,enumerable:!0,get:o})},e.n=function(t){var n=t&&t.__esModule?function(){return t.default}:function(){return t};return e.d(n,\"a\",n),n},e.o=function(t,e){return Object.prototype.hasOwnProperty.call(t,e)},e.p=\"\",e(e.s=8)}([function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=\"swal-button\";e.CLASS_NAMES={MODAL:\"swal-modal\",OVERLAY:\"swal-overlay\",SHOW_MODAL:\"swal-overlay--show-modal\",MODAL_TITLE:\"swal-title\",MODAL_TEXT:\"swal-text\",ICON:\"swal-icon\",ICON_CUSTOM:\"swal-icon--custom\",CONTENT:\"swal-content\",FOOTER:\"swal-footer\",BUTTON_CONTAINER:\"swal-button-container\",BUTTON:o,CONFIRM_BUTTON:o+\"--confirm\",CANCEL_BUTTON:o+\"--cancel\",DANGER_BUTTON:o+\"--danger\",BUTTON_LOADING:o+\"--loading\",BUTTON_LOADER:o+\"__loader\"},e.default=e.CLASS_NAMES},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0}),e.getNode=function(t){var e=\".\"+t;return document.querySelector(e)},e.stringToNode=function(t){var e=document.createElement(\"div\");return e.innerHTML=t.trim(),e.firstChild},e.insertAfter=function(t,e){var n=e.nextSibling;e.parentNode.insertBefore(t,n)},e.removeNode=function(t){t.parentElement.removeChild(t)},e.throwErr=function(t){throw t=t.replace(/ +(?= )/g,\"\"),\"SweetAlert: \"+(t=t.trim())},e.isPlainObject=function(t){if(\"[object Object]\"!==Object.prototype.toString.call(t))return!1;var e=Object.getPrototypeOf(t);return null===e||e===Object.prototype},e.ordinalSuffixOf=function(t){var e=t%10,n=t%100;return 1===e&&11!==n?t+\"st\":2===e&&12!==n?t+\"nd\":3===e&&13!==n?t+\"rd\":t+\"th\"}},function(t,e,n){\"use strict\";function o(t){for(var n in t)e.hasOwnProperty(n)||(e[n]=t[n])}Object.defineProperty(e,\"__esModule\",{value:!0}),o(n(25));var r=n(26);e.overlayMarkup=r.default,o(n(27)),o(n(28)),o(n(29));var i=n(0),a=i.default.MODAL_TITLE,s=i.default.MODAL_TEXT,c=i.default.ICON,l=i.default.FOOTER;e.iconMarkup='\\n  <div class=\"'+c+'\"></div>',e.titleMarkup='\\n  <div class=\"'+a+'\"></div>\\n',e.textMarkup='\\n  <div class=\"'+s+'\"></div>',e.footerMarkup='\\n  <div class=\"'+l+'\"></div>\\n'},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(1);e.CONFIRM_KEY=\"confirm\",e.CANCEL_KEY=\"cancel\";var r={visible:!0,text:null,value:null,className:\"\",closeModal:!0},i=Object.assign({},r,{visible:!1,text:\"Cancel\",value:null}),a=Object.assign({},r,{text:\"OK\",value:!0});e.defaultButtonList={cancel:i,confirm:a};var s=function(t){switch(t){case e.CONFIRM_KEY:return a;case e.CANCEL_KEY:return i;default:var n=t.charAt(0).toUpperCase()+t.slice(1);return Object.assign({},r,{text:n,value:t})}},c=function(t,e){var n=s(t);return!0===e?Object.assign({},n,{visible:!0}):\"string\"==typeof e?Object.assign({},n,{visible:!0,text:e}):o.isPlainObject(e)?Object.assign({visible:!0},n,e):Object.assign({},n,{visible:!1})},l=function(t){for(var e={},n=0,o=Object.keys(t);n<o.length;n++){var r=o[n],a=t[r],s=c(r,a);e[r]=s}return e.cancel||(e.cancel=i),e},u=function(t){var n={};switch(t.length){case 1:n[e.CANCEL_KEY]=Object.assign({},i,{visible:!1});break;case 2:n[e.CANCEL_KEY]=c(e.CANCEL_KEY,t[0]),n[e.CONFIRM_KEY]=c(e.CONFIRM_KEY,t[1]);break;default:o.throwErr(\"Invalid number of 'buttons' in array (\"+t.length+\").\\n      If you want more than 2 buttons, you need to use an object!\")}return n};e.getButtonListOpts=function(t){var n=e.defaultButtonList;return\"string\"==typeof t?n[e.CONFIRM_KEY]=c(e.CONFIRM_KEY,t):Array.isArray(t)?n=u(t):o.isPlainObject(t)?n=l(t):!0===t?n=u([!0,!0]):!1===t?n=u([!1,!1]):void 0===t&&(n=e.defaultButtonList),n}},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(1),r=n(2),i=n(0),a=i.default.MODAL,s=i.default.OVERLAY,c=n(30),l=n(31),u=n(32),f=n(33);e.injectElIntoModal=function(t){var e=o.getNode(a),n=o.stringToNode(t);return e.appendChild(n),n};var d=function(t){t.className=a,t.textContent=\"\"},p=function(t,e){d(t);var n=e.className;n&&t.classList.add(n)};e.initModalContent=function(t){var e=o.getNode(a);p(e,t),c.default(t.icon),l.initTitle(t.title),l.initText(t.text),f.default(t.content),u.default(t.buttons,t.dangerMode)};var m=function(){var t=o.getNode(s),e=o.stringToNode(r.modalMarkup);t.appendChild(e)};e.default=m},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(3),r={isOpen:!1,promise:null,actions:{},timer:null},i=Object.assign({},r);e.resetState=function(){i=Object.assign({},r)},e.setActionValue=function(t){if(\"string\"==typeof t)return a(o.CONFIRM_KEY,t);for(var e in t)a(e,t[e])};var a=function(t,e){i.actions[t]||(i.actions[t]={}),Object.assign(i.actions[t],{value:e})};e.setActionOptionsFor=function(t,e){var n=(void 0===e?{}:e).closeModal,o=void 0===n||n;Object.assign(i.actions[t],{closeModal:o})},e.default=i},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(1),r=n(3),i=n(0),a=i.default.OVERLAY,s=i.default.SHOW_MODAL,c=i.default.BUTTON,l=i.default.BUTTON_LOADING,u=n(5);e.openModal=function(){o.getNode(a).classList.add(s),u.default.isOpen=!0};var f=function(){o.getNode(a).classList.remove(s),u.default.isOpen=!1};e.onAction=function(t){void 0===t&&(t=r.CANCEL_KEY);var e=u.default.actions[t],n=e.value;if(!1===e.closeModal){var i=c+\"--\"+t;o.getNode(i).classList.add(l)}else f();u.default.promise.resolve(n)},e.getState=function(){var t=Object.assign({},u.default);return delete t.promise,delete t.timer,t},e.stopLoading=function(){for(var t=document.querySelectorAll(\".\"+c),e=0;e<t.length;e++){t[e].classList.remove(l)}}},function(t,e){var n;n=function(){return this}();try{n=n||Function(\"return this\")()||(0,eval)(\"this\")}catch(t){\"object\"==typeof window&&(n=window)}t.exports=n},function(t,e,n){(function(e){t.exports=e.sweetAlert=n(9)}).call(e,n(7))},function(t,e,n){(function(e){t.exports=e.swal=n(10)}).call(e,n(7))},function(t,e,n){\"undefined\"!=typeof window&&n(11),n(16);var o=n(23).default;t.exports=o},function(t,e,n){var o=n(12);\"string\"==typeof o&&(o=[[t.i,o,\"\"]]);var r={insertAt:\"top\"};r.transform=void 0;n(14)(o,r);o.locals&&(t.exports=o.locals)},function(t,e,n){e=t.exports=n(13)(void 0),e.push([t.i,'.swal-icon--error{border-color:#f27474;-webkit-animation:animateErrorIcon .5s;animation:animateErrorIcon .5s}.swal-icon--error__x-mark{position:relative;display:block;-webkit-animation:animateXMark .5s;animation:animateXMark .5s}.swal-icon--error__line{position:absolute;height:5px;width:47px;background-color:#f27474;display:block;top:37px;border-radius:2px}.swal-icon--error__line--left{-webkit-transform:rotate(45deg);transform:rotate(45deg);left:17px}.swal-icon--error__line--right{-webkit-transform:rotate(-45deg);transform:rotate(-45deg);right:16px}@-webkit-keyframes animateErrorIcon{0%{-webkit-transform:rotateX(100deg);transform:rotateX(100deg);opacity:0}to{-webkit-transform:rotateX(0deg);transform:rotateX(0deg);opacity:1}}@keyframes animateErrorIcon{0%{-webkit-transform:rotateX(100deg);transform:rotateX(100deg);opacity:0}to{-webkit-transform:rotateX(0deg);transform:rotateX(0deg);opacity:1}}@-webkit-keyframes animateXMark{0%{-webkit-transform:scale(.4);transform:scale(.4);margin-top:26px;opacity:0}50%{-webkit-transform:scale(.4);transform:scale(.4);margin-top:26px;opacity:0}80%{-webkit-transform:scale(1.15);transform:scale(1.15);margin-top:-6px}to{-webkit-transform:scale(1);transform:scale(1);margin-top:0;opacity:1}}@keyframes animateXMark{0%{-webkit-transform:scale(.4);transform:scale(.4);margin-top:26px;opacity:0}50%{-webkit-transform:scale(.4);transform:scale(.4);margin-top:26px;opacity:0}80%{-webkit-transform:scale(1.15);transform:scale(1.15);margin-top:-6px}to{-webkit-transform:scale(1);transform:scale(1);margin-top:0;opacity:1}}.swal-icon--warning{border-color:#f8bb86;-webkit-animation:pulseWarning .75s infinite alternate;animation:pulseWarning .75s infinite alternate}.swal-icon--warning__body{width:5px;height:47px;top:10px;border-radius:2px;margin-left:-2px}.swal-icon--warning__body,.swal-icon--warning__dot{position:absolute;left:50%;background-color:#f8bb86}.swal-icon--warning__dot{width:7px;height:7px;border-radius:50%;margin-left:-4px;bottom:-11px}@-webkit-keyframes pulseWarning{0%{border-color:#f8d486}to{border-color:#f8bb86}}@keyframes pulseWarning{0%{border-color:#f8d486}to{border-color:#f8bb86}}.swal-icon--success{border-color:#a5dc86}.swal-icon--success:after,.swal-icon--success:before{content:\"\";border-radius:50%;position:absolute;width:60px;height:120px;background:#fff;-webkit-transform:rotate(45deg);transform:rotate(45deg)}.swal-icon--success:before{border-radius:120px 0 0 120px;top:-7px;left:-33px;-webkit-transform:rotate(-45deg);transform:rotate(-45deg);-webkit-transform-origin:60px 60px;transform-origin:60px 60px}.swal-icon--success:after{border-radius:0 120px 120px 0;top:-11px;left:30px;-webkit-transform:rotate(-45deg);transform:rotate(-45deg);-webkit-transform-origin:0 60px;transform-origin:0 60px;-webkit-animation:rotatePlaceholder 4.25s ease-in;animation:rotatePlaceholder 4.25s ease-in}.swal-icon--success__ring{width:80px;height:80px;border:4px solid hsla(98,55%,69%,.2);border-radius:50%;box-sizing:content-box;position:absolute;left:-4px;top:-4px;z-index:2}.swal-icon--success__hide-corners{width:5px;height:90px;background-color:#fff;padding:1px;position:absolute;left:28px;top:8px;z-index:1;-webkit-transform:rotate(-45deg);transform:rotate(-45deg)}.swal-icon--success__line{height:5px;background-color:#a5dc86;display:block;border-radius:2px;position:absolute;z-index:2}.swal-icon--success__line--tip{width:25px;left:14px;top:46px;-webkit-transform:rotate(45deg);transform:rotate(45deg);-webkit-animation:animateSuccessTip .75s;animation:animateSuccessTip .75s}.swal-icon--success__line--long{width:47px;right:8px;top:38px;-webkit-transform:rotate(-45deg);transform:rotate(-45deg);-webkit-animation:animateSuccessLong .75s;animation:animateSuccessLong .75s}@-webkit-keyframes rotatePlaceholder{0%{-webkit-transform:rotate(-45deg);transform:rotate(-45deg)}5%{-webkit-transform:rotate(-45deg);transform:rotate(-45deg)}12%{-webkit-transform:rotate(-405deg);transform:rotate(-405deg)}to{-webkit-transform:rotate(-405deg);transform:rotate(-405deg)}}@keyframes rotatePlaceholder{0%{-webkit-transform:rotate(-45deg);transform:rotate(-45deg)}5%{-webkit-transform:rotate(-45deg);transform:rotate(-45deg)}12%{-webkit-transform:rotate(-405deg);transform:rotate(-405deg)}to{-webkit-transform:rotate(-405deg);transform:rotate(-405deg)}}@-webkit-keyframes animateSuccessTip{0%{width:0;left:1px;top:19px}54%{width:0;left:1px;top:19px}70%{width:50px;left:-8px;top:37px}84%{width:17px;left:21px;top:48px}to{width:25px;left:14px;top:45px}}@keyframes animateSuccessTip{0%{width:0;left:1px;top:19px}54%{width:0;left:1px;top:19px}70%{width:50px;left:-8px;top:37px}84%{width:17px;left:21px;top:48px}to{width:25px;left:14px;top:45px}}@-webkit-keyframes animateSuccessLong{0%{width:0;right:46px;top:54px}65%{width:0;right:46px;top:54px}84%{width:55px;right:0;top:35px}to{width:47px;right:8px;top:38px}}@keyframes animateSuccessLong{0%{width:0;right:46px;top:54px}65%{width:0;right:46px;top:54px}84%{width:55px;right:0;top:35px}to{width:47px;right:8px;top:38px}}.swal-icon--info{border-color:#c9dae1}.swal-icon--info:before{width:5px;height:29px;bottom:17px;border-radius:2px;margin-left:-2px}.swal-icon--info:after,.swal-icon--info:before{content:\"\";position:absolute;left:50%;background-color:#c9dae1}.swal-icon--info:after{width:7px;height:7px;border-radius:50%;margin-left:-3px;top:19px}.swal-icon{width:80px;height:80px;border-width:4px;border-style:solid;border-radius:50%;padding:0;position:relative;box-sizing:content-box;margin:20px auto}.swal-icon:first-child{margin-top:32px}.swal-icon--custom{width:auto;height:auto;max-width:100%;border:none;border-radius:0}.swal-icon img{max-width:100%;max-height:100%}.swal-title{color:rgba(0,0,0,.65);font-weight:600;text-transform:none;position:relative;display:block;padding:13px 16px;font-size:27px;line-height:normal;text-align:center;margin-bottom:0}.swal-title:first-child{margin-top:26px}.swal-title:not(:first-child){padding-bottom:0}.swal-title:not(:last-child){margin-bottom:13px}.swal-text{font-size:16px;position:relative;float:none;line-height:normal;vertical-align:top;text-align:left;display:inline-block;margin:0;padding:0 10px;font-weight:400;color:rgba(0,0,0,.64);max-width:calc(100% - 20px);overflow-wrap:break-word;box-sizing:border-box}.swal-text:first-child{margin-top:45px}.swal-text:last-child{margin-bottom:45px}.swal-footer{text-align:right;padding-top:13px;margin-top:13px;padding:13px 16px;border-radius:inherit;border-top-left-radius:0;border-top-right-radius:0}.swal-button-container{margin:5px;display:inline-block;position:relative}.swal-button{background-color:#7cd1f9;color:#fff;border:none;box-shadow:none;border-radius:5px;font-weight:600;font-size:14px;padding:10px 24px;margin:0;cursor:pointer}.swal-button:not([disabled]):hover{background-color:#78cbf2}.swal-button:active{background-color:#70bce0}.swal-button:focus{outline:none;box-shadow:0 0 0 1px #fff,0 0 0 3px rgba(43,114,165,.29)}.swal-button[disabled]{opacity:.5;cursor:default}.swal-button::-moz-focus-inner{border:0}.swal-button--cancel{color:#555;background-color:#efefef}.swal-button--cancel:not([disabled]):hover{background-color:#e8e8e8}.swal-button--cancel:active{background-color:#d7d7d7}.swal-button--cancel:focus{box-shadow:0 0 0 1px #fff,0 0 0 3px rgba(116,136,150,.29)}.swal-button--danger{background-color:#e64942}.swal-button--danger:not([disabled]):hover{background-color:#df4740}.swal-button--danger:active{background-color:#cf423b}.swal-button--danger:focus{box-shadow:0 0 0 1px #fff,0 0 0 3px rgba(165,43,43,.29)}.swal-content{padding:0 20px;margin-top:20px;font-size:medium}.swal-content:last-child{margin-bottom:20px}.swal-content__input,.swal-content__textarea{-webkit-appearance:none;background-color:#fff;border:none;font-size:14px;display:block;box-sizing:border-box;width:100%;border:1px solid rgba(0,0,0,.14);padding:10px 13px;border-radius:2px;transition:border-color .2s}.swal-content__input:focus,.swal-content__textarea:focus{outline:none;border-color:#6db8ff}.swal-content__textarea{resize:vertical}.swal-button--loading{color:transparent}.swal-button--loading~.swal-button__loader{opacity:1}.swal-button__loader{position:absolute;height:auto;width:43px;z-index:2;left:50%;top:50%;-webkit-transform:translateX(-50%) translateY(-50%);transform:translateX(-50%) translateY(-50%);text-align:center;pointer-events:none;opacity:0}.swal-button__loader div{display:inline-block;float:none;vertical-align:baseline;width:9px;height:9px;padding:0;border:none;margin:2px;opacity:.4;border-radius:7px;background-color:hsla(0,0%,100%,.9);transition:background .2s;-webkit-animation:swal-loading-anim 1s infinite;animation:swal-loading-anim 1s infinite}.swal-button__loader div:nth-child(3n+2){-webkit-animation-delay:.15s;animation-delay:.15s}.swal-button__loader div:nth-child(3n+3){-webkit-animation-delay:.3s;animation-delay:.3s}@-webkit-keyframes swal-loading-anim{0%{opacity:.4}20%{opacity:.4}50%{opacity:1}to{opacity:.4}}@keyframes swal-loading-anim{0%{opacity:.4}20%{opacity:.4}50%{opacity:1}to{opacity:.4}}.swal-overlay{position:fixed;top:0;bottom:0;left:0;right:0;text-align:center;font-size:0;overflow-y:auto;background-color:rgba(0,0,0,.4);z-index:10000;pointer-events:none;opacity:0;transition:opacity .3s}.swal-overlay:before{content:\" \";display:inline-block;vertical-align:middle;height:100%}.swal-overlay--show-modal{opacity:1;pointer-events:auto}.swal-overlay--show-modal .swal-modal{opacity:1;pointer-events:auto;box-sizing:border-box;-webkit-animation:showSweetAlert .3s;animation:showSweetAlert .3s;will-change:transform}.swal-modal{width:478px;opacity:0;pointer-events:none;background-color:#fff;text-align:center;border-radius:5px;position:static;margin:20px auto;display:inline-block;vertical-align:middle;-webkit-transform:scale(1);transform:scale(1);-webkit-transform-origin:50% 50%;transform-origin:50% 50%;z-index:10001;transition:opacity .2s,-webkit-transform .3s;transition:transform .3s,opacity .2s;transition:transform .3s,opacity .2s,-webkit-transform .3s}@media (max-width:500px){.swal-modal{width:calc(100% - 20px)}}@-webkit-keyframes showSweetAlert{0%{-webkit-transform:scale(1);transform:scale(1)}1%{-webkit-transform:scale(.5);transform:scale(.5)}45%{-webkit-transform:scale(1.05);transform:scale(1.05)}80%{-webkit-transform:scale(.95);transform:scale(.95)}to{-webkit-transform:scale(1);transform:scale(1)}}@keyframes showSweetAlert{0%{-webkit-transform:scale(1);transform:scale(1)}1%{-webkit-transform:scale(.5);transform:scale(.5)}45%{-webkit-transform:scale(1.05);transform:scale(1.05)}80%{-webkit-transform:scale(.95);transform:scale(.95)}to{-webkit-transform:scale(1);transform:scale(1)}}',\"\"])},function(t,e){function n(t,e){var n=t[1]||\"\",r=t[3];if(!r)return n;if(e&&\"function\"==typeof btoa){var i=o(r);return[n].concat(r.sources.map(function(t){return\"/*# sourceURL=\"+r.sourceRoot+t+\" */\"})).concat([i]).join(\"\\n\")}return[n].join(\"\\n\")}function o(t){return\"/*# sourceMappingURL=data:application/json;charset=utf-8;base64,\"+btoa(unescape(encodeURIComponent(JSON.stringify(t))))+\" */\"}t.exports=function(t){var e=[];return e.toString=function(){return this.map(function(e){var o=n(e,t);return e[2]?\"@media \"+e[2]+\"{\"+o+\"}\":o}).join(\"\")},e.i=function(t,n){\"string\"==typeof t&&(t=[[null,t,\"\"]]);for(var o={},r=0;r<this.length;r++){var i=this[r][0];\"number\"==typeof i&&(o[i]=!0)}for(r=0;r<t.length;r++){var a=t[r];\"number\"==typeof a[0]&&o[a[0]]||(n&&!a[2]?a[2]=n:n&&(a[2]=\"(\"+a[2]+\") and (\"+n+\")\"),e.push(a))}},e}},function(t,e,n){function o(t,e){for(var n=0;n<t.length;n++){var o=t[n],r=m[o.id];if(r){r.refs++;for(var i=0;i<r.parts.length;i++)r.parts[i](o.parts[i]);for(;i<o.parts.length;i++)r.parts.push(u(o.parts[i],e))}else{for(var a=[],i=0;i<o.parts.length;i++)a.push(u(o.parts[i],e));m[o.id]={id:o.id,refs:1,parts:a}}}}function r(t,e){for(var n=[],o={},r=0;r<t.length;r++){var i=t[r],a=e.base?i[0]+e.base:i[0],s=i[1],c=i[2],l=i[3],u={css:s,media:c,sourceMap:l};o[a]?o[a].parts.push(u):n.push(o[a]={id:a,parts:[u]})}return n}function i(t,e){var n=v(t.insertInto);if(!n)throw new Error(\"Couldn't find a style target. This probably means that the value for the 'insertInto' parameter is invalid.\");var o=w[w.length-1];if(\"top\"===t.insertAt)o?o.nextSibling?n.insertBefore(e,o.nextSibling):n.appendChild(e):n.insertBefore(e,n.firstChild),w.push(e);else{if(\"bottom\"!==t.insertAt)throw new Error(\"Invalid value for parameter 'insertAt'. Must be 'top' or 'bottom'.\");n.appendChild(e)}}function a(t){if(null===t.parentNode)return!1;t.parentNode.removeChild(t);var e=w.indexOf(t);e>=0&&w.splice(e,1)}function s(t){var e=document.createElement(\"style\");return t.attrs.type=\"text/css\",l(e,t.attrs),i(t,e),e}function c(t){var e=document.createElement(\"link\");return t.attrs.type=\"text/css\",t.attrs.rel=\"stylesheet\",l(e,t.attrs),i(t,e),e}function l(t,e){Object.keys(e).forEach(function(n){t.setAttribute(n,e[n])})}function u(t,e){var n,o,r,i;if(e.transform&&t.css){if(!(i=e.transform(t.css)))return function(){};t.css=i}if(e.singleton){var l=h++;n=g||(g=s(e)),o=f.bind(null,n,l,!1),r=f.bind(null,n,l,!0)}else t.sourceMap&&\"function\"==typeof URL&&\"function\"==typeof URL.createObjectURL&&\"function\"==typeof URL.revokeObjectURL&&\"function\"==typeof Blob&&\"function\"==typeof btoa?(n=c(e),o=p.bind(null,n,e),r=function(){a(n),n.href&&URL.revokeObjectURL(n.href)}):(n=s(e),o=d.bind(null,n),r=function(){a(n)});return o(t),function(e){if(e){if(e.css===t.css&&e.media===t.media&&e.sourceMap===t.sourceMap)return;o(t=e)}else r()}}function f(t,e,n,o){var r=n?\"\":o.css;if(t.styleSheet)t.styleSheet.cssText=x(e,r);else{var i=document.createTextNode(r),a=t.childNodes;a[e]&&t.removeChild(a[e]),a.length?t.insertBefore(i,a[e]):t.appendChild(i)}}function d(t,e){var n=e.css,o=e.media;if(o&&t.setAttribute(\"media\",o),t.styleSheet)t.styleSheet.cssText=n;else{for(;t.firstChild;)t.removeChild(t.firstChild);t.appendChild(document.createTextNode(n))}}function p(t,e,n){var o=n.css,r=n.sourceMap,i=void 0===e.convertToAbsoluteUrls&&r;(e.convertToAbsoluteUrls||i)&&(o=y(o)),r&&(o+=\"\\n/*# sourceMappingURL=data:application/json;base64,\"+btoa(unescape(encodeURIComponent(JSON.stringify(r))))+\" */\");var a=new Blob([o],{type:\"text/css\"}),s=t.href;t.href=URL.createObjectURL(a),s&&URL.revokeObjectURL(s)}var m={},b=function(t){var e;return function(){return void 0===e&&(e=t.apply(this,arguments)),e}}(function(){return window&&document&&document.all&&!window.atob}),v=function(t){var e={};return function(n){return void 0===e[n]&&(e[n]=t.call(this,n)),e[n]}}(function(t){return document.querySelector(t)}),g=null,h=0,w=[],y=n(15);t.exports=function(t,e){if(\"undefined\"!=typeof DEBUG&&DEBUG&&\"object\"!=typeof document)throw new Error(\"The style-loader cannot be used in a non-browser environment\");e=e||{},e.attrs=\"object\"==typeof e.attrs?e.attrs:{},e.singleton||(e.singleton=b()),e.insertInto||(e.insertInto=\"head\"),e.insertAt||(e.insertAt=\"bottom\");var n=r(t,e);return o(n,e),function(t){for(var i=[],a=0;a<n.length;a++){var s=n[a],c=m[s.id];c.refs--,i.push(c)}if(t){o(r(t,e),e)}for(var a=0;a<i.length;a++){var c=i[a];if(0===c.refs){for(var l=0;l<c.parts.length;l++)c.parts[l]();delete m[c.id]}}}};var x=function(){var t=[];return function(e,n){return t[e]=n,t.filter(Boolean).join(\"\\n\")}}()},function(t,e){t.exports=function(t){var e=\"undefined\"!=typeof window&&window.location;if(!e)throw new Error(\"fixUrls requires window.location\");if(!t||\"string\"!=typeof t)return t;var n=e.protocol+\"//\"+e.host,o=n+e.pathname.replace(/\\/[^\\/]*$/,\"/\");return t.replace(/url\\s*\\(((?:[^)(]|\\((?:[^)(]+|\\([^)(]*\\))*\\))*)\\)/gi,function(t,e){var r=e.trim().replace(/^\"(.*)\"$/,function(t,e){return e}).replace(/^'(.*)'$/,function(t,e){return e});if(/^(#|data:|http:\\/\\/|https:\\/\\/|file:\\/\\/\\/)/i.test(r))return t;var i;return i=0===r.indexOf(\"//\")?r:0===r.indexOf(\"/\")?n+r:o+r.replace(/^\\.\\//,\"\"),\"url(\"+JSON.stringify(i)+\")\"})}},function(t,e,n){var o=n(17);\"undefined\"==typeof window||window.Promise||(window.Promise=o),n(21),String.prototype.includes||(String.prototype.includes=function(t,e){\"use strict\";return\"number\"!=typeof e&&(e=0),!(e+t.length>this.length)&&-1!==this.indexOf(t,e)}),Array.prototype.includes||Object.defineProperty(Array.prototype,\"includes\",{value:function(t,e){if(null==this)throw new TypeError('\"this\" is null or not defined');var n=Object(this),o=n.length>>>0;if(0===o)return!1;for(var r=0|e,i=Math.max(r>=0?r:o-Math.abs(r),0);i<o;){if(function(t,e){return t===e||\"number\"==typeof t&&\"number\"==typeof e&&isNaN(t)&&isNaN(e)}(n[i],t))return!0;i++}return!1}}),\"undefined\"!=typeof window&&function(t){t.forEach(function(t){t.hasOwnProperty(\"remove\")||Object.defineProperty(t,\"remove\",{configurable:!0,enumerable:!0,writable:!0,value:function(){this.parentNode.removeChild(this)}})})}([Element.prototype,CharacterData.prototype,DocumentType.prototype])},function(t,e,n){(function(e){!function(n){function o(){}function r(t,e){return function(){t.apply(e,arguments)}}function i(t){if(\"object\"!=typeof this)throw new TypeError(\"Promises must be constructed via new\");if(\"function\"!=typeof t)throw new TypeError(\"not a function\");this._state=0,this._handled=!1,this._value=void 0,this._deferreds=[],f(t,this)}function a(t,e){for(;3===t._state;)t=t._value;if(0===t._state)return void t._deferreds.push(e);t._handled=!0,i._immediateFn(function(){var n=1===t._state?e.onFulfilled:e.onRejected;if(null===n)return void(1===t._state?s:c)(e.promise,t._value);var o;try{o=n(t._value)}catch(t){return void c(e.promise,t)}s(e.promise,o)})}function s(t,e){try{if(e===t)throw new TypeError(\"A promise cannot be resolved with itself.\");if(e&&(\"object\"==typeof e||\"function\"==typeof e)){var n=e.then;if(e instanceof i)return t._state=3,t._value=e,void l(t);if(\"function\"==typeof n)return void f(r(n,e),t)}t._state=1,t._value=e,l(t)}catch(e){c(t,e)}}function c(t,e){t._state=2,t._value=e,l(t)}function l(t){2===t._state&&0===t._deferreds.length&&i._immediateFn(function(){t._handled||i._unhandledRejectionFn(t._value)});for(var e=0,n=t._deferreds.length;e<n;e++)a(t,t._deferreds[e]);t._deferreds=null}function u(t,e,n){this.onFulfilled=\"function\"==typeof t?t:null,this.onRejected=\"function\"==typeof e?e:null,this.promise=n}function f(t,e){var n=!1;try{t(function(t){n||(n=!0,s(e,t))},function(t){n||(n=!0,c(e,t))})}catch(t){if(n)return;n=!0,c(e,t)}}var d=setTimeout;i.prototype.catch=function(t){return this.then(null,t)},i.prototype.then=function(t,e){var n=new this.constructor(o);return a(this,new u(t,e,n)),n},i.all=function(t){var e=Array.prototype.slice.call(t);return new i(function(t,n){function o(i,a){try{if(a&&(\"object\"==typeof a||\"function\"==typeof a)){var s=a.then;if(\"function\"==typeof s)return void s.call(a,function(t){o(i,t)},n)}e[i]=a,0==--r&&t(e)}catch(t){n(t)}}if(0===e.length)return t([]);for(var r=e.length,i=0;i<e.length;i++)o(i,e[i])})},i.resolve=function(t){return t&&\"object\"==typeof t&&t.constructor===i?t:new i(function(e){e(t)})},i.reject=function(t){return new i(function(e,n){n(t)})},i.race=function(t){return new i(function(e,n){for(var o=0,r=t.length;o<r;o++)t[o].then(e,n)})},i._immediateFn=\"function\"==typeof e&&function(t){e(t)}||function(t){d(t,0)},i._unhandledRejectionFn=function(t){\"undefined\"!=typeof console&&console&&console.warn(\"Possible Unhandled Promise Rejection:\",t)},i._setImmediateFn=function(t){i._immediateFn=t},i._setUnhandledRejectionFn=function(t){i._unhandledRejectionFn=t},void 0!==t&&t.exports?t.exports=i:n.Promise||(n.Promise=i)}(this)}).call(e,n(18).setImmediate)},function(t,e,n){function o(t,e){this._id=t,this._clearFn=e}var r=Function.prototype.apply;e.setTimeout=function(){return new o(r.call(setTimeout,window,arguments),clearTimeout)},e.setInterval=function(){return new o(r.call(setInterval,window,arguments),clearInterval)},e.clearTimeout=e.clearInterval=function(t){t&&t.close()},o.prototype.unref=o.prototype.ref=function(){},o.prototype.close=function(){this._clearFn.call(window,this._id)},e.enroll=function(t,e){clearTimeout(t._idleTimeoutId),t._idleTimeout=e},e.unenroll=function(t){clearTimeout(t._idleTimeoutId),t._idleTimeout=-1},e._unrefActive=e.active=function(t){clearTimeout(t._idleTimeoutId);var e=t._idleTimeout;e>=0&&(t._idleTimeoutId=setTimeout(function(){t._onTimeout&&t._onTimeout()},e))},n(19),e.setImmediate=setImmediate,e.clearImmediate=clearImmediate},function(t,e,n){(function(t,e){!function(t,n){\"use strict\";function o(t){\"function\"!=typeof t&&(t=new Function(\"\"+t));for(var e=new Array(arguments.length-1),n=0;n<e.length;n++)e[n]=arguments[n+1];var o={callback:t,args:e};return l[c]=o,s(c),c++}function r(t){delete l[t]}function i(t){var e=t.callback,o=t.args;switch(o.length){case 0:e();break;case 1:e(o[0]);break;case 2:e(o[0],o[1]);break;case 3:e(o[0],o[1],o[2]);break;default:e.apply(n,o)}}function a(t){if(u)setTimeout(a,0,t);else{var e=l[t];if(e){u=!0;try{i(e)}finally{r(t),u=!1}}}}if(!t.setImmediate){var s,c=1,l={},u=!1,f=t.document,d=Object.getPrototypeOf&&Object.getPrototypeOf(t);d=d&&d.setTimeout?d:t,\"[object process]\"==={}.toString.call(t.process)?function(){s=function(t){e.nextTick(function(){a(t)})}}():function(){if(t.postMessage&&!t.importScripts){var e=!0,n=t.onmessage;return t.onmessage=function(){e=!1},t.postMessage(\"\",\"*\"),t.onmessage=n,e}}()?function(){var e=\"setImmediate$\"+Math.random()+\"$\",n=function(n){n.source===t&&\"string\"==typeof n.data&&0===n.data.indexOf(e)&&a(+n.data.slice(e.length))};t.addEventListener?t.addEventListener(\"message\",n,!1):t.attachEvent(\"onmessage\",n),s=function(n){t.postMessage(e+n,\"*\")}}():t.MessageChannel?function(){var t=new MessageChannel;t.port1.onmessage=function(t){a(t.data)},s=function(e){t.port2.postMessage(e)}}():f&&\"onreadystatechange\"in f.createElement(\"script\")?function(){var t=f.documentElement;s=function(e){var n=f.createElement(\"script\");n.onreadystatechange=function(){a(e),n.onreadystatechange=null,t.removeChild(n),n=null},t.appendChild(n)}}():function(){s=function(t){setTimeout(a,0,t)}}(),d.setImmediate=o,d.clearImmediate=r}}(\"undefined\"==typeof self?void 0===t?this:t:self)}).call(e,n(7),n(20))},function(t,e){function n(){throw new Error(\"setTimeout has not been defined\")}function o(){throw new Error(\"clearTimeout has not been defined\")}function r(t){if(u===setTimeout)return setTimeout(t,0);if((u===n||!u)&&setTimeout)return u=setTimeout,setTimeout(t,0);try{return u(t,0)}catch(e){try{return u.call(null,t,0)}catch(e){return u.call(this,t,0)}}}function i(t){if(f===clearTimeout)return clearTimeout(t);if((f===o||!f)&&clearTimeout)return f=clearTimeout,clearTimeout(t);try{return f(t)}catch(e){try{return f.call(null,t)}catch(e){return f.call(this,t)}}}function a(){b&&p&&(b=!1,p.length?m=p.concat(m):v=-1,m.length&&s())}function s(){if(!b){var t=r(a);b=!0;for(var e=m.length;e;){for(p=m,m=[];++v<e;)p&&p[v].run();v=-1,e=m.length}p=null,b=!1,i(t)}}function c(t,e){this.fun=t,this.array=e}function l(){}var u,f,d=t.exports={};!function(){try{u=\"function\"==typeof setTimeout?setTimeout:n}catch(t){u=n}try{f=\"function\"==typeof clearTimeout?clearTimeout:o}catch(t){f=o}}();var p,m=[],b=!1,v=-1;d.nextTick=function(t){var e=new Array(arguments.length-1);if(arguments.length>1)for(var n=1;n<arguments.length;n++)e[n-1]=arguments[n];m.push(new c(t,e)),1!==m.length||b||r(s)},c.prototype.run=function(){this.fun.apply(null,this.array)},d.title=\"browser\",d.browser=!0,d.env={},d.argv=[],d.version=\"\",d.versions={},d.on=l,d.addListener=l,d.once=l,d.off=l,d.removeListener=l,d.removeAllListeners=l,d.emit=l,d.prependListener=l,d.prependOnceListener=l,d.listeners=function(t){return[]},d.binding=function(t){throw new Error(\"process.binding is not supported\")},d.cwd=function(){return\"/\"},d.chdir=function(t){throw new Error(\"process.chdir is not supported\")},d.umask=function(){return 0}},function(t,e,n){\"use strict\";n(22).polyfill()},function(t,e,n){\"use strict\";function o(t,e){if(void 0===t||null===t)throw new TypeError(\"Cannot convert first argument to object\");for(var n=Object(t),o=1;o<arguments.length;o++){var r=arguments[o];if(void 0!==r&&null!==r)for(var i=Object.keys(Object(r)),a=0,s=i.length;a<s;a++){var c=i[a],l=Object.getOwnPropertyDescriptor(r,c);void 0!==l&&l.enumerable&&(n[c]=r[c])}}return n}function r(){Object.assign||Object.defineProperty(Object,\"assign\",{enumerable:!1,configurable:!0,writable:!0,value:o})}t.exports={assign:o,polyfill:r}},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(24),r=n(6),i=n(5),a=n(36),s=function(){for(var t=[],e=0;e<arguments.length;e++)t[e]=arguments[e];if(\"undefined\"!=typeof window){var n=a.getOpts.apply(void 0,t);return new Promise(function(t,e){i.default.promise={resolve:t,reject:e},o.default(n),setTimeout(function(){r.openModal()})})}};s.close=r.onAction,s.getState=r.getState,s.setActionValue=i.setActionValue,s.stopLoading=r.stopLoading,s.setDefaults=a.setDefaults,e.default=s},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(1),r=n(0),i=r.default.MODAL,a=n(4),s=n(34),c=n(35),l=n(1);e.init=function(t){o.getNode(i)||(document.body||l.throwErr(\"You can only use SweetAlert AFTER the DOM has loaded!\"),s.default(),a.default()),a.initModalContent(t),c.default(t)},e.default=e.init},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(0),r=o.default.MODAL;e.modalMarkup='\\n  <div class=\"'+r+'\" role=\"dialog\" aria-modal=\"true\"></div>',e.default=e.modalMarkup},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(0),r=o.default.OVERLAY,i='<div \\n    class=\"'+r+'\"\\n    tabIndex=\"-1\">\\n  </div>';e.default=i},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(0),r=o.default.ICON;e.errorIconMarkup=function(){var t=r+\"--error\",e=t+\"__line\";return'\\n    <div class=\"'+t+'__x-mark\">\\n      <span class=\"'+e+\" \"+e+'--left\"></span>\\n      <span class=\"'+e+\" \"+e+'--right\"></span>\\n    </div>\\n  '},e.warningIconMarkup=function(){var t=r+\"--warning\";return'\\n    <span class=\"'+t+'__body\">\\n      <span class=\"'+t+'__dot\"></span>\\n    </span>\\n  '},e.successIconMarkup=function(){var t=r+\"--success\";return'\\n    <span class=\"'+t+\"__line \"+t+'__line--long\"></span>\\n    <span class=\"'+t+\"__line \"+t+'__line--tip\"></span>\\n\\n    <div class=\"'+t+'__ring\"></div>\\n    <div class=\"'+t+'__hide-corners\"></div>\\n  '}},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(0),r=o.default.CONTENT;e.contentMarkup='\\n  <div class=\"'+r+'\">\\n\\n  </div>\\n'},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(0),r=o.default.BUTTON_CONTAINER,i=o.default.BUTTON,a=o.default.BUTTON_LOADER;e.buttonMarkup='\\n  <div class=\"'+r+'\">\\n\\n    <button\\n      class=\"'+i+'\"\\n    ></button>\\n\\n    <div class=\"'+a+'\">\\n      <div></div>\\n      <div></div>\\n      <div></div>\\n    </div>\\n\\n  </div>\\n'},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(4),r=n(2),i=n(0),a=i.default.ICON,s=i.default.ICON_CUSTOM,c=[\"error\",\"warning\",\"success\",\"info\"],l={error:r.errorIconMarkup(),warning:r.warningIconMarkup(),success:r.successIconMarkup()},u=function(t,e){var n=a+\"--\"+t;e.classList.add(n);var o=l[t];o&&(e.innerHTML=o)},f=function(t,e){e.classList.add(s);var n=document.createElement(\"img\");n.src=t,e.appendChild(n)},d=function(t){if(t){var e=o.injectElIntoModal(r.iconMarkup);c.includes(t)?u(t,e):f(t,e)}};e.default=d},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(2),r=n(4),i=function(t){navigator.userAgent.includes(\"AppleWebKit\")&&(t.style.display=\"none\",t.offsetHeight,t.style.display=\"\")};e.initTitle=function(t){if(t){var e=r.injectElIntoModal(o.titleMarkup);e.textContent=t,i(e)}},e.initText=function(t){if(t){var e=document.createDocumentFragment();t.split(\"\\n\").forEach(function(t,n,o){e.appendChild(document.createTextNode(t)),n<o.length-1&&e.appendChild(document.createElement(\"br\"))});var n=r.injectElIntoModal(o.textMarkup);n.appendChild(e),i(n)}}},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(1),r=n(4),i=n(0),a=i.default.BUTTON,s=i.default.DANGER_BUTTON,c=n(3),l=n(2),u=n(6),f=n(5),d=function(t,e,n){var r=e.text,i=e.value,d=e.className,p=e.closeModal,m=o.stringToNode(l.buttonMarkup),b=m.querySelector(\".\"+a),v=a+\"--\"+t;if(b.classList.add(v),d){(Array.isArray(d)?d:d.split(\" \")).filter(function(t){return t.length>0}).forEach(function(t){b.classList.add(t)})}n&&t===c.CONFIRM_KEY&&b.classList.add(s),b.textContent=r;var g={};return g[t]=i,f.setActionValue(g),f.setActionOptionsFor(t,{closeModal:p}),b.addEventListener(\"click\",function(){return u.onAction(t)}),m},p=function(t,e){var n=r.injectElIntoModal(l.footerMarkup);for(var o in t){var i=t[o],a=d(o,i,e);i.visible&&n.appendChild(a)}0===n.children.length&&n.remove()};e.default=p},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(3),r=n(4),i=n(2),a=n(5),s=n(6),c=n(0),l=c.default.CONTENT,u=function(t){t.addEventListener(\"input\",function(t){var e=t.target,n=e.value;a.setActionValue(n)}),t.addEventListener(\"keyup\",function(t){if(\"Enter\"===t.key)return s.onAction(o.CONFIRM_KEY)}),setTimeout(function(){t.focus(),a.setActionValue(\"\")},0)},f=function(t,e,n){var o=document.createElement(e),r=l+\"__\"+e;o.classList.add(r);for(var i in n){var a=n[i];o[i]=a}\"input\"===e&&u(o),t.appendChild(o)},d=function(t){if(t){var e=r.injectElIntoModal(i.contentMarkup),n=t.element,o=t.attributes;\"string\"==typeof n?f(e,n,o):e.appendChild(n)}};e.default=d},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(1),r=n(2),i=function(){var t=o.stringToNode(r.overlayMarkup);document.body.appendChild(t)};e.default=i},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(5),r=n(6),i=n(1),a=n(3),s=n(0),c=s.default.MODAL,l=s.default.BUTTON,u=s.default.OVERLAY,f=function(t){t.preventDefault(),v()},d=function(t){t.preventDefault(),g()},p=function(t){if(o.default.isOpen)switch(t.key){case\"Escape\":return r.onAction(a.CANCEL_KEY)}},m=function(t){if(o.default.isOpen)switch(t.key){case\"Tab\":return f(t)}},b=function(t){if(o.default.isOpen)return\"Tab\"===t.key&&t.shiftKey?d(t):void 0},v=function(){var t=i.getNode(l);t&&(t.tabIndex=0,t.focus())},g=function(){var t=i.getNode(c),e=t.querySelectorAll(\".\"+l),n=e.length-1,o=e[n];o&&o.focus()},h=function(t){t[t.length-1].addEventListener(\"keydown\",m)},w=function(t){t[0].addEventListener(\"keydown\",b)},y=function(){var t=i.getNode(c),e=t.querySelectorAll(\".\"+l);e.length&&(h(e),w(e))},x=function(t){if(i.getNode(u)===t.target)return r.onAction(a.CANCEL_KEY)},_=function(t){var e=i.getNode(u);e.removeEventListener(\"click\",x),t&&e.addEventListener(\"click\",x)},k=function(t){o.default.timer&&clearTimeout(o.default.timer),t&&(o.default.timer=window.setTimeout(function(){return r.onAction(a.CANCEL_KEY)},t))},O=function(t){t.closeOnEsc?document.addEventListener(\"keyup\",p):document.removeEventListener(\"keyup\",p),t.dangerMode?v():g(),y(),_(t.closeOnClickOutside),k(t.timer)};e.default=O},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(1),r=n(3),i=n(37),a=n(38),s={title:null,text:null,icon:null,buttons:r.defaultButtonList,content:null,className:null,closeOnClickOutside:!0,closeOnEsc:!0,dangerMode:!1,timer:null},c=Object.assign({},s);e.setDefaults=function(t){c=Object.assign({},s,t)};var l=function(t){var e=t&&t.button,n=t&&t.buttons;return void 0!==e&&void 0!==n&&o.throwErr(\"Cannot set both 'button' and 'buttons' options!\"),void 0!==e?{confirm:e}:n},u=function(t){return o.ordinalSuffixOf(t+1)},f=function(t,e){o.throwErr(u(e)+\" argument ('\"+t+\"') is invalid\")},d=function(t,e){var n=t+1,r=e[n];o.isPlainObject(r)||void 0===r||o.throwErr(\"Expected \"+u(n)+\" argument ('\"+r+\"') to be a plain object\")},p=function(t,e){var n=t+1,r=e[n];void 0!==r&&o.throwErr(\"Unexpected \"+u(n)+\" argument (\"+r+\")\")},m=function(t,e,n,r){var i=typeof e,a=\"string\"===i,s=e instanceof Element;if(a){if(0===n)return{text:e};if(1===n)return{text:e,title:r[0]};if(2===n)return d(n,r),{icon:e};f(e,n)}else{if(s&&0===n)return d(n,r),{content:e};if(o.isPlainObject(e))return p(n,r),e;f(e,n)}};e.getOpts=function(){for(var t=[],e=0;e<arguments.length;e++)t[e]=arguments[e];var n={};t.forEach(function(e,o){var r=m(0,e,o,t);Object.assign(n,r)});var o=l(n);n.buttons=r.getButtonListOpts(o),delete n.button,n.content=i.getContentOpts(n.content);var u=Object.assign({},s,c,n);return Object.keys(u).forEach(function(t){a.DEPRECATED_OPTS[t]&&a.logDeprecation(t)}),u}},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0});var o=n(1),r={element:\"input\",attributes:{placeholder:\"\"}};e.getContentOpts=function(t){var e={};return o.isPlainObject(t)?Object.assign(e,t):t instanceof Element?{element:t}:\"input\"===t?r:null}},function(t,e,n){\"use strict\";Object.defineProperty(e,\"__esModule\",{value:!0}),e.logDeprecation=function(t){var n=e.DEPRECATED_OPTS[t],o=n.onlyRename,r=n.replacement,i=n.subOption,a=n.link,s=o?\"renamed\":\"deprecated\",c='SweetAlert warning: \"'+t+'\" option has been '+s+\".\";if(r){c+=\" Please use\"+(i?' \"'+i+'\" in ':\" \")+'\"'+r+'\" instead.'}var l=\"https://sweetalert.js.org\";c+=a?\" More details: \"+l+a:\" More details: \"+l+\"/guides/#upgrading-from-1x\",console.warn(c)},e.DEPRECATED_OPTS={type:{replacement:\"icon\",link:\"/docs/#icon\"},imageUrl:{replacement:\"icon\",link:\"/docs/#icon\"},customClass:{replacement:\"className\",onlyRename:!0,link:\"/docs/#classname\"},imageSize:{},showCancelButton:{replacement:\"buttons\",link:\"/docs/#buttons\"},showConfirmButton:{replacement:\"button\",link:\"/docs/#button\"},confirmButtonText:{replacement:\"button\",link:\"/docs/#button\"},confirmButtonColor:{},cancelButtonText:{replacement:\"buttons\",link:\"/docs/#buttons\"},closeOnConfirm:{replacement:\"button\",subOption:\"closeModal\",link:\"/docs/#button\"},closeOnCancel:{replacement:\"buttons\",subOption:\"closeModal\",link:\"/docs/#buttons\"},showLoaderOnConfirm:{replacement:\"buttons\"},animation:{},inputType:{replacement:\"content\",link:\"/docs/#content\"},inputValue:{replacement:\"content\",link:\"/docs/#content\"},inputPlaceholder:{replacement:\"content\",link:\"/docs/#content\"},html:{replacement:\"content\",link:\"/docs/#content\"},allowEscapeKey:{replacement:\"closeOnEsc\",onlyRename:!0,link:\"/docs/#closeonesc\"},allowClickOutside:{replacement:\"closeOnClickOutside\",onlyRename:!0,link:\"/docs/#closeonclickoutside\"}}}])});";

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

// 控件常驻页面，渲染器和模型只在播放且启用 4K 时加载。
const ANIME4K_CONTROLS = `
function setupAnime4K(video, stage, button, status) {
  const storageKey = 'iwara_anime4k_enabled';
  let enabled = false;
  try { enabled = localStorage.getItem(storageKey) === '1'; } catch (_) {}
  let opened = false;
  let renderer = null;
  let generation = 0;
  let loadFailures = 0;
  let startFrame = null;
  let statusTimer = 0;
  let state = 'off';

  function notify(message) {
    clearTimeout(statusTimer);
    status.textContent = message;
    status.hidden = false;
    statusTimer = setTimeout(() => { status.hidden = true; }, 4000);
  }

  function updateState(next, title) {
    state = next;
    button.dataset.state = next;
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-busy', String(next === 'pending'));
    button.title = title;
  }

  function stop(next = 'off', title = '4K实时渲染') {
    generation++;
    if (startFrame !== null) cancelAnimationFrame(startFrame);
    startFrame = null;
    if (renderer) renderer.stop();
    renderer = null;
    stage.classList.remove('anime4k-rendering');
    clearTimeout(statusTimer);
    status.hidden = true;
    updateState(next, title);
  }

  function nativeFullscreen() {
    return document.fullscreenElement === video || document.webkitFullscreenElement === video || video.webkitDisplayingFullscreen;
  }

  async function start() {
    if (!opened || !enabled || renderer || startFrame !== null) return;
    const current = ++generation;
    updateState('pending', '4K 正在准备');
    notify('4K 正在准备…');
    let Anime4KRenderer;
    try {
      // 模块按 URL 复用。失败后换一个地址，允许本页重新加载。
      const retry = loadFailures ? '?retry=' + loadFailures : '';
      const module = await import(document.documentElement.dataset.anime4k + retry);
      Anime4KRenderer = module.Anime4KRenderer;
    } catch (_) {
      if (current !== generation) return;
      loadFailures++;
      stop('unavailable', '4K 模块加载失败 · 点击关闭');
      notify('4K 模块加载失败，已恢复原画，可重新开启 4K 重试');
      return;
    }
    // 加载期间可能已经关闭 4K、退出播放或切换视频。
    if (current !== generation) return;
    // 先绘制状态提示，再编译 GPU 着色器。
    startFrame = requestAnimationFrame(() => {
      startFrame = requestAnimationFrame(() => {
        startFrame = null;
        renderer = new Anime4KRenderer(video, {
          canRender: () => opened && !nativeFullscreen(),
          onWaiting: () => {
            stage.classList.remove('anime4k-rendering');
            if (state !== 'pending') updateState('pending', '4K 等待视频帧');
          },
          onFrame: (inputWidth, inputHeight, outputWidth, outputHeight, enhanced) => {
            const input = inputWidth + '×' + inputHeight;
            const output = outputWidth + '×' + outputHeight;
            const summary = enhanced ? '4K 已开启 · ' + input + ' → ' + output : '4K 原画 · ' + input;
            stage.classList.add('anime4k-rendering');
            updateState('active', summary + ' · 点击关闭');
            notify(summary);
          },
          onError: error => {
            stop('unavailable', '4K 暂不可用 · 点击关闭');
            const reason = error.name === 'SecurityError'
              ? '当前视频不允许跨域读取画面'
              : error.message;
            notify('4K 渲染失败 · ' + reason + '，已恢复原画');
          },
        });
        renderer.start();
      });
    });
  }

  button.addEventListener('click', () => {
    enabled = !enabled;
    let saved = true;
    try { localStorage.setItem(storageKey, enabled ? '1' : '0'); }
    catch (_) { saved = false; }
    if (enabled) start();
    else {
      stop();
      notify('4K 已关闭');
    }
    if (!saved) notify('4K 设置无法保存，本页仍可切换');
  });

  const refreshFullscreen = () => { if (renderer) renderer.update(true); };
  document.addEventListener('fullscreenchange', refreshFullscreen);
  document.addEventListener('webkitfullscreenchange', refreshFullscreen);
  video.addEventListener('webkitbeginfullscreen', refreshFullscreen);
  video.addEventListener('webkitendfullscreen', refreshFullscreen);
  updateState('off', '4K实时渲染');

  return {
    open() {
      stage.hidden = false;
      button.hidden = false;
      opened = true;
      start();
    },
    close() {
      opened = false;
      stop();
    },
  };
}
`;

const FAVICON_BASE64 = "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";

const PAGE_STYLE = `
		/* =========================================================
		   Argon 风格界面 · 仅样式层改动，不涉及任何业务脚本
		   设计令牌 -> 基础 -> 顶栏/横幅 -> 主卡片 -> 播放器 -> 弹窗
		   ========================================================= */
		:root {
			color-scheme: light;
			--font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", Roboto, "Helvetica Neue", Arial, sans-serif;
			--primary: #5e72e4;
			--primary-600: #4f63d8;
			--violet: #825ee4;
			--cyan: #11cdef;
			--green: #2dce89;
			--orange: #fb6340;
			--amber: #ffb020;
			--pink: #f3519c;
			--red: #f5365c;
			--bg: #f1f3f9;
			--surface: #ffffff;
			--surface-2: #f6f8fc;
			--field: #f6f8fc;
			--text: #32325d;
			--text-2: #525f7f;
			--muted: #8898aa;
			--line: #e6eaf2;
			--shadow-sm: 0 1px 3px rgba(50, 50, 93, .08), 0 1px 2px rgba(0, 0, 0, .05);
			--shadow: 0 24px 60px -24px rgba(50, 50, 93, .28), 0 4px 14px rgba(50, 50, 93, .06);
			--ring: 0 0 0 3px rgba(94, 114, 228, .26);
			--glass: rgba(255, 255, 255, .78);
			--mesh1: rgba(243, 81, 156, .17);
			--mesh2: rgba(130, 94, 228, .15);
			--mesh3: rgba(17, 205, 239, .15);
			--grid: rgba(50, 50, 93, .05);
			--sun: none;
			--moon: block;
		}

		:root[data-theme="dark"] {
			color-scheme: dark;
			--bg: #0e1220;
			--surface: #171c2e;
			--surface-2: #1d2338;
			--field: #1d2338;
			--text: #eef1fb;
			--text-2: #b4bcd6;
			--muted: #7f8aa8;
			--line: #2a3250;
			--shadow-sm: 0 1px 3px rgba(0, 0, 0, .4);
			--shadow: 0 24px 60px -24px rgba(0, 0, 0, .75), 0 4px 14px rgba(0, 0, 0, .35);
			--ring: 0 0 0 3px rgba(130, 150, 255, .32);
			--glass: rgba(23, 28, 46, .72);
			--mesh1: rgba(150, 80, 220, .26);
			--mesh2: rgba(94, 114, 228, .22);
			--mesh3: rgba(17, 150, 220, .14);
			--grid: rgba(255, 255, 255, .04);
			--sun: block;
			--moon: none;
		}

		@media (prefers-color-scheme: dark) {
			:root:not([data-theme="light"]) {
				color-scheme: dark;
				--bg: #0e1220;
				--surface: #171c2e;
				--surface-2: #1d2338;
				--field: #1d2338;
				--text: #eef1fb;
				--text-2: #b4bcd6;
				--muted: #7f8aa8;
				--line: #2a3250;
				--shadow-sm: 0 1px 3px rgba(0, 0, 0, .4);
				--shadow: 0 24px 60px -24px rgba(0, 0, 0, .75), 0 4px 14px rgba(0, 0, 0, .35);
				--ring: 0 0 0 3px rgba(130, 150, 255, .32);
				--glass: rgba(23, 28, 46, .72);
				--mesh1: rgba(150, 80, 220, .26);
				--mesh2: rgba(94, 114, 228, .22);
				--mesh3: rgba(17, 150, 220, .14);
				--grid: rgba(255, 255, 255, .04);
				--sun: block;
				--moon: none;
			}
		}

		/* ---------- 基础 ---------- */
		*,
		*::before,
		*::after {
			margin: 0;
			padding: 0;
			box-sizing: border-box;
		}

		html {
			-webkit-text-size-adjust: 100%;
			background: var(--bg);
		}

		html,
		body,
		input,
		select,
		button {
			font-family: var(--font);
			font-size: 14px;
		}

		body {
			min-height: 100vh;
			min-height: 100dvh;
			display: flex;
			flex-direction: column;
			background: transparent;
			color: var(--text);
			-webkit-font-smoothing: antialiased;
			-moz-osx-font-smoothing: grayscale;
			transition: background .3s ease, color .3s ease;
		}

		button {
			cursor: pointer;
			border: 0;
			background: none;
			color: inherit;
		}

		select option {
			background: var(--surface);
			color: var(--text);
		}

		:focus-visible {
			outline: 2px solid var(--primary);
			outline-offset: 2px;
		}

		.sr-only {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip: rect(0 0 0 0);
			white-space: nowrap;
		}

		svg.i {
			width: 20px;
			height: 20px;
			flex: none;
			fill: none;
			stroke: currentColor;
			stroke-width: 2;
			stroke-linecap: round;
			stroke-linejoin: round;
		}

		svg.i.fill {
			fill: currentColor;
			stroke: none;
		}

		/* ---------- 背景：渐变网格 ---------- */
		.bg-mesh {
			position: fixed;
			inset: 0;
			z-index: -1;
			pointer-events: none;
			overflow: hidden;
			background:
				radial-gradient(900px 620px at 4% 2%, var(--mesh1), transparent 62%),
				radial-gradient(820px 640px at 98% 28%, var(--mesh2), transparent 62%),
				radial-gradient(1000px 720px at 52% 112%, var(--mesh3), transparent 64%);
		}

		.bg-mesh::after {
			content: '';
			position: absolute;
			inset: 0;
			background-image: linear-gradient(var(--grid) 1px, transparent 1px), linear-gradient(90deg, var(--grid) 1px, transparent 1px);
			background-size: 46px 46px;
			-webkit-mask-image: radial-gradient(ellipse 80% 70% at 50% 40%, #000 25%, transparent 78%);
			mask-image: radial-gradient(ellipse 80% 70% at 50% 40%, #000 25%, transparent 78%);
		}

		/* ---------- 顶栏 ---------- */
		.topbar {
			position: absolute;
			top: 0;
			left: 0;
			right: 0;
			z-index: 20;
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 12px;
			padding: calc(env(safe-area-inset-top, 0px) + 16px) max(20px, env(safe-area-inset-right, 0px)) 0 max(20px, env(safe-area-inset-left, 0px));
			color: var(--text);
		}

		.topbar-actions {
			display: flex;
			align-items: center;
			gap: 8px;
			margin-left: auto;
		}

		.icon-btn,
		.presence-panel {
			background: var(--glass);
			border: 1px solid var(--line);
			box-shadow: var(--shadow-sm);
			-webkit-backdrop-filter: blur(12px);
			backdrop-filter: blur(12px);
		}

		.icon-btn {
			width: 40px;
			height: 40px;
			border-radius: 14px;
			display: inline-grid;
			place-items: center;
			color: var(--text-2);
			text-decoration: none;
			transition: color .2s ease, border-color .2s ease, transform .2s ease, box-shadow .2s ease;
		}

		.icon-btn:hover {
			color: var(--primary);
			border-color: rgba(94, 114, 228, .45);
			transform: translateY(-1px);
			box-shadow: 0 10px 22px -12px rgba(94, 114, 228, .6);
		}

		.icon-btn svg {
			width: 18px;
			height: 18px;
		}

		.player-settings {
			display: grid;
			gap: 0;
			text-align: left;
		}

		.player-settings-row {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 12px;
			min-height: 44px;
			padding: 8px 0;
			border-bottom: 1px solid var(--line);
			color: var(--text);
		}

		.player-settings-row:last-child {
			border-bottom: 0;
		}

		.player-settings-row input[type="checkbox"] {
			flex: none;
			width: 20px;
			height: 20px;
			accent-color: var(--primary);
		}

		.player-settings-count {
			flex-wrap: wrap;
		}

		.player-settings-count input {
			flex: 1 0 100%;
			margin: 0 0 6px;
			accent-color: var(--primary);
		}

		.player-settings-count output {
			color: var(--text-2);
			font-variant-numeric: tabular-nums;
		}

		.player-settings-quality {
			padding: 4px 8px;
			border: 1px solid var(--line);
			border-radius: 8px;
			background: var(--surface);
			color: var(--text);
		}

		@media (max-width: 360px) {
			.topbar {
				gap: 6px;
			}

			.topbar-actions {
				flex: none;
				gap: 6px;
			}

			.topbar-actions .icon-btn {
				width: 36px;
				height: 36px;
			}

			.presence-panel {
				gap: 5px;
				padding: 0 9px;
				font-size: 13px;
			}
		}

		#themeToggle .sun {
			display: var(--sun);
		}

		#themeToggle .moon {
			display: var(--moon);
		}

		/* 在线会话数（Durable Object 启用时由脚本切换为 flex 显示） */
		.presence-panel {
			display: none;
			align-items: center;
			gap: 8px;
			height: 40px;
			padding: 0 18px 0 15px;
			border-radius: 999px;
			color: var(--text-2);
			font-size: 14px;
			white-space: nowrap;
		}

		.presence-dot {
			width: 10px;
			height: 10px;
			border-radius: 50%;
			background: #ffb347;
			box-shadow: 0 0 0 4px rgba(255, 179, 71, .22);
			animation: presencePulse 1.8s ease-in-out infinite;
		}

		.presence-panel[data-state="online"] .presence-dot {
			background: #2dce89;
			box-shadow: 0 0 0 4px rgba(45, 206, 137, .22);
			animation-duration: 1.5s;
		}

		.presence-panel[data-state="error"] .presence-dot {
			background: #f5365c;
			box-shadow: 0 0 0 4px rgba(245, 54, 92, .22);
			animation-duration: 1.2s;
		}

		@keyframes presencePulse {

			0%,
			100% {
				transform: scale(1);
				opacity: .95;
			}

			50% {
				transform: scale(1.25);
				opacity: .6;
			}
		}

		.presence-count {
			font-size: 17px;
			font-weight: 800;
			color: var(--red);
			min-width: 1ch;
		}

		/* ---------- 标题区 ---------- */
		.wrap {
			flex: 1 0 auto;
			display: flex;
			flex-direction: column;
			align-items: stretch;
		}

		.hero {
			position: relative;
			text-align: center;
			padding: clamp(104px, 18vh, 180px) 20px 40px;
		}

		.meta {
			max-width: 820px;
			margin: 0 auto;
		}

		.title {
			font-size: clamp(30px, 5.4vw, 56px);
			line-height: 1.18;
			font-weight: 800;
			letter-spacing: .5px;
			color: var(--text);
		}

		.title .grad {
			background: linear-gradient(90deg, var(--primary) 0%, var(--violet) 52%, var(--pink) 100%);
			-webkit-background-clip: text;
			background-clip: text;
			-webkit-text-fill-color: transparent;
		}

		.description {
			margin-top: 14px;
			font-size: clamp(15px, 2.2vw, 18px);
			font-weight: 400;
			line-height: 1.6;
			color: var(--text-2);
		}

		/* ---------- 主卡片 ---------- */
		.panel {
			position: relative;
			z-index: 3;
			width: min(920px, calc(100% - 32px));
			margin: 0 auto;
			padding: 26px 28px 28px;
			background: var(--surface);
			border: 1px solid var(--line);
			border-radius: 22px;
			box-shadow: var(--shadow);
			transition: background .3s ease, border-color .3s ease;
		}

		.panel-head {
			display: flex;
			align-items: flex-end;
			justify-content: space-between;
			gap: 12px;
			margin-bottom: 18px;
		}

		.panel-head h2 {
			font-size: 20px;
			font-weight: 800;
			letter-spacing: .2px;
		}

		.panel-head p {
			margin-top: 4px;
			color: var(--muted);
			font-size: 13.5px;
		}

		.kbd-hint {
			flex: none;
			color: var(--muted);
			font-size: 12.5px;
			white-space: nowrap;
		}

		.kbd-hint kbd {
			display: inline-block;
			min-width: 22px;
			padding: 2px 7px;
			margin-right: 4px;
			border-radius: 7px;
			border: 1px solid var(--line);
			border-bottom-width: 2px;
			background: var(--surface-2);
			color: var(--text-2);
			font-family: var(--font);
			font-size: 11.5px;
			font-weight: 600;
			text-align: center;
		}

		/* 一体式输入条：链接 + 站点 + 清晰度 + 播放 */
		.omnibar {
			display: flex;
			align-items: center;
			padding: 6px;
			background: var(--surface);
			border: 1.5px solid var(--line);
			border-radius: 18px;
			box-shadow: var(--shadow-sm);
			transition: border-color .2s ease, box-shadow .2s ease;
		}

		.omnibar:focus-within {
			border-color: var(--primary);
			box-shadow: var(--ring);
		}

		.field-main {
			flex: 1 1 auto;
			min-width: 0;
			display: flex;
			align-items: center;
			gap: 10px;
			padding-left: 14px;
			color: var(--muted);
		}

		.omnibar:focus-within .field-main {
			color: var(--primary);
		}

		.link-area input.form {
			flex: 1 1 auto;
			min-width: 0;
			width: 100%;
			height: 46px;
			padding: 0;
			border: 0;
			background: transparent;
			color: var(--text);
			font-size: 16px;
			outline: none;
		}

		.link-area input.form::placeholder {
			color: var(--muted);
		}

		.input-clear {
			width: 30px;
			height: 30px;
			flex: none;
			display: inline-grid;
			place-items: center;
			border-radius: 9px;
			color: var(--muted);
			background: var(--surface-2);
			transition: color .18s ease, background .18s ease, transform .18s ease;
			touch-action: manipulation;
		}

		.input-clear[hidden] {
			display: none !important;
		}

		.input-clear svg {
			width: 16px;
			height: 16px;
		}

		.input-clear:hover,
		.input-clear:focus-visible {
			color: var(--primary);
			background: rgba(94, 114, 228, .12);
		}

		.input-clear:active {
			transform: scale(.92);
		}

		.sel {
			position: relative;
			display: flex;
			align-items: center;
			gap: 6px;
			height: 34px;
			margin: 0 2px;
			padding-left: 14px;
			border-left: 1px solid var(--line);
			flex: none;
		}

		.sel>span {
			color: var(--muted);
			font-size: 12px;
			white-space: nowrap;
		}

		.sel select {
			appearance: none;
			-webkit-appearance: none;
			height: 34px;
			padding: 0 24px 0 4px;
			border: 0;
			border-radius: 8px;
			background-color: transparent;
			background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='M2.5 4.5 6 8l3.5-3.5' fill='none' stroke='%238898aa' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
			background-repeat: no-repeat;
			background-position: right 6px center;
			color: var(--text);
			font-size: 14px;
			font-weight: 600;
			cursor: pointer;
			outline: none;
		}

		.sel select:focus-visible {
			outline: 2px solid var(--primary);
			outline-offset: 2px;
		}

		.btn {
			display: inline-flex;
			align-items: center;
			justify-content: center;
			gap: 8px;
			font-weight: 700;
			transition: transform .2s ease, box-shadow .2s ease, background .2s ease, border-color .2s ease;
		}

		.btn-play {
			flex: none;
			height: 46px;
			margin-left: 8px;
			padding: 0 24px;
			border-radius: 13px;
			color: #fff;
			font-size: 15px;
			background: linear-gradient(135deg, var(--primary) 0%, var(--violet) 100%);
			box-shadow: 0 10px 22px -8px rgba(94, 114, 228, .75);
			position: relative;
			overflow: hidden;
		}

		.btn-play::after {
			content: '';
			position: absolute;
			inset: 0;
			background: linear-gradient(100deg, transparent 30%, rgba(255, 255, 255, .28) 50%, transparent 70%);
			transform: translateX(-120%);
			transition: transform .6s ease;
		}

		.btn-play:hover {
			transform: translateY(-1px);
			box-shadow: 0 14px 26px -8px rgba(94, 114, 228, .85);
		}

		.btn-play:hover::after {
			transform: translateX(120%);
		}

		.btn-play:active {
			transform: translateY(1px);
		}

		.btn-play svg {
			width: 15px;
			height: 15px;
		}

		/* 次要操作：磁贴 */
		.tiles {
			display: grid;
			grid-template-columns: repeat(4, 1fr);
			gap: 12px;
			margin-top: 18px;
		}

		.tile {
			display: flex;
			align-items: center;
			gap: 12px;
			padding: 14px;
			text-align: left;
			background: var(--surface-2);
			border: 1px solid var(--line);
			border-radius: 16px;
			transition: transform .2s ease, box-shadow .2s ease, border-color .2s ease, background .2s ease;
		}

		.tile:hover {
			transform: translateY(-3px);
			background: var(--surface);
			border-color: rgba(var(--c), .55);
			box-shadow: 0 14px 28px -16px rgba(var(--c), .7);
		}

		.tile:active {
			transform: translateY(0);
		}

		.tile-ico {
			flex: none;
			width: 40px;
			height: 40px;
			border-radius: 12px;
			display: grid;
			place-items: center;
			color: #fff;
			background: linear-gradient(135deg, rgba(var(--c), 1), rgba(var(--c2), 1));
			box-shadow: 0 8px 16px -8px rgba(var(--c), .9);
		}

		.tile-ico svg {
			width: 19px;
			height: 19px;
		}

		.tile-txt {
			min-width: 0;
			display: flex;
			flex-direction: column;
			gap: 3px;
		}

		.tile-txt b {
			font-size: 14.5px;
			font-weight: 700;
			color: var(--text);
		}

		.tile-txt small {
			font-size: 12px;
			font-weight: 400;
			color: var(--muted);
			line-height: 1.4;
		}

		.tile-hot {
			--c: 251, 99, 64;
			--c2: 251, 176, 64;
		}

		.tile-save {
			--c: 255, 176, 32;
			--c2: 255, 214, 92;
		}

		.tile-share {
			--c: 17, 205, 239;
			--c2: 17, 113, 239;
		}

		.tile-token {
			--c: 130, 94, 228;
			--c2: 243, 81, 156;
		}

		/* 使用小贴士 */
		.tips {
			width: min(920px, calc(100% - 32px));
			margin: 18px auto 0;
			display: grid;
			grid-template-columns: repeat(3, 1fr);
			gap: 12px;
		}

		.tip {
			display: flex;
			gap: 11px;
			padding: 14px 16px;
			border-radius: 16px;
			background: var(--glass);
			border: 1px dashed var(--line);
			color: var(--text-2);
			font-size: 12.5px;
			line-height: 1.65;
		}

		.tip svg {
			width: 18px;
			height: 18px;
			margin-top: 2px;
			color: var(--primary);
		}

		.footer {
			margin-top: auto;
			padding: 34px 20px calc(env(safe-area-inset-bottom, 0px) + 26px);
			text-align: center;
			color: var(--muted);
			font-size: 13px;
		}

		.footer a {
			color: var(--primary);
			text-decoration: none;
			font-weight: 700;
		}

		.footer a:hover {
			text-decoration: underline;
		}

		/* 内容始终可见，入场效果不依赖脚本。 */
		@keyframes reveal {
			from { opacity: .85; transform: translateY(5px); }
		}

		@media (prefers-reduced-motion: no-preference) {
			.wrap .reveal {
				animation: reveal .3s ease-out calc(var(--i, 0) * 35ms) backwards;
			}
		}

		/* ---------- 播放器遮罩 ---------- */
		#iframeContainer {
			display: none;
			position: fixed;
			inset: 0;
			z-index: 1000;
			flex-direction: column;
			align-items: center;
			justify-content: flex-start;
			gap: 12px;
			padding: calc(env(safe-area-inset-top, 0px) + 14px) 14px calc(env(safe-area-inset-bottom, 0px) + 14px);
			background: radial-gradient(1100px 520px at 50% -10%, rgba(94, 114, 228, .38), transparent 62%), rgba(7, 9, 18, .94);
			-webkit-backdrop-filter: blur(18px);
			backdrop-filter: blur(18px);
			animation: fadeIn .3s ease;
		}

		@keyframes fadeIn {
			from {
				opacity: 0;
			}

			to {
				opacity: 1;
			}
		}

		#playerActions {
			order: -1;
			flex: none;
			position: static;
			display: flex;
			align-items: center;
			gap: 6px;
			max-width: 100%;
			padding: 6px;
			overflow-x: auto;
			scrollbar-width: none;
			border-radius: 999px;
			background: rgba(255, 255, 255, .08);
			border: 1px solid rgba(255, 255, 255, .12);
			-webkit-backdrop-filter: blur(14px);
			backdrop-filter: blur(14px);
			box-shadow: 0 14px 40px -14px rgba(0, 0, 0, .6);
		}

		#playerActions::-webkit-scrollbar {
			display: none;
		}

		#playerActions button {
			position: static;
			flex: none;
			display: inline-flex;
			align-items: center;
			gap: 7px;
			height: 38px;
			padding: 0 15px;
			border-radius: 999px;
			color: #fff;
			font-size: 13px;
			font-weight: 600;
			white-space: nowrap;
			background: rgba(var(--c), .24);
			border: 1px solid rgba(var(--c), .42);
			transition: background .2s ease, transform .2s ease, box-shadow .2s ease;
		}

		#playerActions button:hover {
			background: rgba(var(--c), .42);
			transform: translateY(-1px);
			box-shadow: 0 8px 18px -8px rgba(var(--c), .9);
		}

		#playerActions button svg {
			width: 16px;
			height: 16px;
		}

		#changeButton {
			--c: 130, 94, 228;
		}

		#shareMomentButton {
			--c: 17, 205, 239;
		}

		#saveButton {
			--c: 255, 176, 32;
		}

		#anime4kButton {
			--c: 87, 165, 255;
		}

		#anime4kButton[data-state="active"] {
			background: rgba(var(--c), .52);
			border-color: rgba(var(--c), .92);
		}

		#anime4kButton[data-state="pending"],
		#anime4kButton[data-state="unavailable"] {
			border-style: dashed;
		}

		#downButton {
			--c: 45, 206, 137;
		}

		#closeButton {
			--c: 245, 54, 92;
		}

		#videoStage {
			position: relative;
			flex: 1 1 0;
			min-height: 0;
			width: min(100%, 1440px);
			border-radius: 16px;
			background: #000;
			overflow: hidden;
			box-shadow: 0 30px 80px -20px rgba(0, 0, 0, .75), 0 0 0 1px rgba(255, 255, 255, .06);
		}

		#videoStage[hidden],
		#playerActions #anime4kButton[hidden] {
			display: none;
		}

		#myVideo {
			position: absolute;
			inset: 0;
			width: 100%;
			height: 100%;
			z-index: 1;
			border: 0;
			background: #000;
			object-fit: contain;
			overflow: hidden;
		}

		/* 保留原生控件，让 Canvas 提供视频画面。 */
		#videoStage.anime4k-rendering #myVideo {
			object-position: -16384px -16384px;
			background: transparent;
		}

		#videoStage #myVideo:fullscreen {
			object-position: center;
			background: #000;
		}

		#videoStage #myVideo:-webkit-full-screen {
			object-position: center;
			background: #000;
		}

		#anime4kStatus {
			position: absolute;
			top: 10px;
			right: 12px;
			z-index: 2;
			max-width: calc(100% - 24px);
			padding: 4px 10px;
			border-radius: 6px;
			background: rgba(20, 20, 28, .82);
			color: #fff;
			font-size: 12px;
			pointer-events: none;
		}

		#ytPlayer {
			flex: 1 1 0 !important;
			min-height: 0;
			width: min(100%, 1440px) !important;
			height: auto !important;
			border-radius: 16px !important;
			background: #000;
			box-shadow: 0 30px 80px -20px rgba(0, 0, 0, .75), 0 0 0 1px rgba(255, 255, 255, .06) !important;
		}

		/* 加载遮罩 */
		.loading-mask {
			position: fixed;
			inset: 0;
			display: none;
			align-items: center;
			justify-content: center;
			background: rgba(14, 18, 40, .42);
			-webkit-backdrop-filter: blur(6px);
			backdrop-filter: blur(6px);
			z-index: 3000;
		}

		.loading-mask.show {
			display: flex;
		}

		.loading-card {
			min-width: 220px;
			max-width: 80vw;
			padding: 22px 26px;
			text-align: center;
			background: var(--surface);
			border: 1px solid var(--line);
			border-radius: 20px;
			box-shadow: var(--shadow);
		}

		.loading-spinner {
			width: 38px;
			height: 38px;
			margin: 0 auto 14px;
			border-radius: 50%;
			border: 3.5px solid rgba(94, 114, 228, .16);
			border-top-color: var(--primary);
			border-right-color: var(--violet);
			animation: spin .8s linear infinite;
		}

		.loading-text {
			font-size: 14px;
			font-weight: 600;
			line-height: 1.5;
			color: var(--text);
		}

		@keyframes spin {
			to {
				transform: rotate(360deg);
			}
		}

		/* ---------- SweetAlert 弹窗皮肤 ---------- */
		.swal-overlay {
			font-family: var(--font);
			background-color: rgba(14, 18, 40, .55);
			-webkit-backdrop-filter: blur(6px);
			backdrop-filter: blur(6px);
		}

		.swal-overlay .swal-modal {
			width: 440px;
			max-width: calc(100% - 24px);
			padding: 8px 6px 4px;
			background: var(--surface);
			border: 1px solid var(--line);
			border-radius: 22px;
			box-shadow: var(--shadow);
			color: var(--text);
		}

		.swal-title {
			color: var(--text);
			font-size: 20px;
			font-weight: 800;
			padding: 0 22px;
			margin-top: 18px;
		}

		.swal-title:not(:last-child) {
			margin-bottom: 10px;
		}

		.swal-text {
			display: block;
			max-width: none;
			margin: 0;
			color: var(--text-2);
			font-size: 14.5px;
			line-height: 1.75;
			padding: 0 22px;
		}

		.swal-content {
			padding: 0 22px;
			color: var(--text-2);
		}

		.swal-content a {
			color: var(--primary);
		}

		.swal-overlay .swal-modal:not(:has(.swal-icon)) .swal-title,
		.swal-overlay .swal-modal:not(:has(.swal-icon)) .swal-text {
			text-align: left;
		}

		.swal-overlay .swal-modal:has(.saveVideos) {
			width: 560px;
		}

		.swal-overlay .swal-modal:has(.swal-icon) .swal-title,
		.swal-overlay .swal-modal:has(.swal-icon) .swal-text {
			text-align: center;
		}

		.swal-footer {
			display: flex;
			flex-wrap: wrap;
			justify-content: flex-end;
			gap: 10px;
			margin-top: 18px;
			padding: 6px 20px 18px;
			text-align: right;
		}

		.swal-modal:has(.swal-icon) .swal-footer {
			justify-content: center;
		}

		.swal-button-container {
			margin: 0;
		}

		.swal-modal .swal-button {
			font-family: inherit;
			padding: 11px 22px;
			border: 1px solid transparent;
			border-radius: 12px;
			font-size: 14px;
			font-weight: 700;
			color: #fff;
			background: linear-gradient(135deg, var(--primary), var(--violet));
			box-shadow: 0 10px 20px -10px rgba(94, 114, 228, .8);
			transition: transform .2s ease, box-shadow .2s ease, background .2s ease;
		}

		.swal-modal .swal-button:not([disabled]):hover {
			background: linear-gradient(135deg, var(--primary-600), #7048d6);
			transform: translateY(-1px);
		}

		.swal-modal .swal-button:active {
			transform: translateY(0);
			background: linear-gradient(135deg, var(--primary-600), #7048d6);
		}

		.swal-modal .swal-button:focus {
			box-shadow: var(--ring);
		}

		.swal-modal .swal-button--cancel,
		.swal-modal .swal-button--disable,
		.swal-modal .swal-button--export,
		.swal-modal .swal-button--import {
			color: var(--text-2);
			background: var(--surface-2);
			border-color: var(--line);
			box-shadow: none;
		}

		.swal-modal .swal-button--cancel:not([disabled]):hover,
		.swal-modal .swal-button--disable:not([disabled]):hover,
		.swal-modal .swal-button--export:not([disabled]):hover,
		.swal-modal .swal-button--import:not([disabled]):hover {
			color: var(--text);
			background: var(--line) !important;
		}

		.swal-modal .swal-button--clear {
			color: var(--red);
			background: rgba(245, 54, 92, .1);
			border-color: rgba(245, 54, 92, .25);
			box-shadow: none;
		}

		.swal-modal .swal-button--clear:not([disabled]):hover {
			color: #fff;
			background: var(--red) !important;
		}

		.swal-modal .swal-button--r18 {
			background: linear-gradient(135deg, #f5365c, #f3519c);
			box-shadow: 0 10px 20px -10px rgba(245, 54, 92, .8);
		}

		.swal-modal .swal-button--r18:not([disabled]):hover {
			background: linear-gradient(135deg, #e02a50, #e04489) !important;
		}

		/* 图标配色统一到 Argon 语义色，并适配暗色卡片背景 */
		.swal-icon--success {
			border-color: var(--green);
		}

		.swal-icon--success:before,
		.swal-icon--success:after,
		.swal-icon--success__hide-corners {
			background: var(--surface);
		}

		.swal-icon--success__ring {
			border-color: rgba(45, 206, 137, .25);
		}

		.swal-icon--success__line {
			background-color: var(--green);
		}

		.swal-icon--error {
			border-color: var(--red);
		}

		.swal-icon--error__line {
			background-color: var(--red);
		}

		.swal-icon--warning {
			border-color: var(--orange);
		}

		.swal-icon--warning__body,
		.swal-icon--warning__dot {
			background-color: var(--orange);
		}

		.swal-icon--info {
			border-color: var(--cyan);
		}

		.swal-icon--info:before,
		.swal-icon--info:after {
			background-color: var(--cyan);
		}

		/* 弹窗内表单控件 */
		.swal-modal .swal-content__input,
		.swal-modal .swal-content>select {
			width: 100%;
			height: 46px;
			padding: 0 14px !important;
			border: 1.5px solid var(--line) !important;
			border-radius: 12px !important;
			background: var(--field) !important;
			color: var(--text);
			font-size: 15px;
			outline: none;
			transition: border-color .2s ease, box-shadow .2s ease;
		}

		.swal-modal .swal-content__input:focus,
		.swal-modal .swal-content>select:focus {
			border-color: var(--primary) !important;
			box-shadow: var(--ring);
		}

		.random-hot-prompt {
			text-align: left;
		}

		.random-hot-prompt-text {
			color: var(--text-2);
			line-height: 1.7;
			margin-bottom: 14px;
		}

		.random-hot-remember {
			display: flex;
			align-items: flex-start;
			gap: 10px;
			padding: 12px 14px;
			border-radius: 14px;
			background: rgba(45, 206, 137, .1);
			border: 1px solid rgba(45, 206, 137, .25);
			color: var(--text-2);
			line-height: 1.5;
			cursor: pointer;
			user-select: none;
		}

		.random-hot-remember input {
			width: 18px;
			height: 18px;
			margin-top: 1px;
			accent-color: var(--green);
			flex: 0 0 auto;
		}

		/* 收藏列表 */
		.saveVideos {
			text-align: left;
		}

		.fav-tip {
			display: flex;
			align-items: flex-start;
			gap: 9px;
			margin: 0 0 12px;
			padding: 10px 14px;
			border-radius: 14px;
			background: var(--surface-2);
			border: 1px solid var(--line);
			color: var(--text-2);
			font-size: 12.5px;
			line-height: 1.55;
		}

		.fav-tip svg {
			width: 16px;
			height: 16px;
			margin-top: 1px;
			color: var(--amber);
		}

		.fav-tag {
			display: inline-block;
			margin-right: 8px;
			padding: 1px 8px;
			border-radius: 7px;
			font-size: 11.5px;
			font-weight: 800;
			letter-spacing: .3px;
			line-height: 1.6;
			vertical-align: 1px;
		}

		.fav-tag-tv {
			color: var(--red);
			background: rgba(245, 54, 92, .12);
		}

		.fav-tag-ai {
			color: var(--violet);
			background: rgba(130, 94, 228, .15);
		}

		.fav-suffix {
			display: none;
		}

		.swal-content table {
			width: 100%;
			border-collapse: separate;
			border-spacing: 0;
			overflow: hidden;
			border: 1px solid var(--line);
			border-radius: 14px;
			box-shadow: none;
		}

		.swal-content th {
			padding: 10px 14px;
			text-align: left;
			font-size: 12px;
			font-weight: 600;
			letter-spacing: .04em;
			color: var(--muted);
			background: var(--surface-2);
			border-bottom: 1px solid var(--line);
		}

		.swal-content td {
			padding: 11px 14px;
			text-align: left;
			vertical-align: middle;
			line-height: 1.5;
			color: var(--text);
			border-bottom: 1px solid var(--line);
		}

		.swal-content tr:last-child td {
			border-bottom: 0;
		}

		#data-table td:first-child {
			cursor: copy;
			overflow-wrap: break-word;
		}

		#data-table td:last-child {
			width: 1%;
			white-space: nowrap;
			text-align: right;
		}

		#data-table tr:hover td {
			background: var(--surface-2);
		}

		#data-table td[colspan] {
			padding: 30px 14px;
			text-align: center !important;
			color: var(--muted) !important;
			cursor: default;
		}

		#data-table td button {
			padding: 6px 12px;
			margin-left: 6px;
			border-radius: 999px;
			font-size: 12.5px;
			font-weight: 700;
			white-space: nowrap;
			transition: background .2s ease, color .2s ease;
		}

		.btn-t-play {
			color: var(--primary);
			background: rgba(94, 114, 228, .12);
		}

		.btn-t-play:hover {
			color: #fff;
			background: var(--primary);
		}

		.btn-t-del {
			color: var(--red);
			background: rgba(245, 54, 92, .1);
		}

		.btn-t-del:hover {
			color: #fff;
			background: var(--red);
		}

		#paginationControls {
			display: none;
			margin: 14px 0 2px;
			text-align: center;
			color: var(--text-2);
		}

		#paginationControls>div:first-child {
			display: flex;
			flex-wrap: wrap;
			align-items: center;
			justify-content: center;
			gap: 8px 12px;
			margin-bottom: 12px;
			padding: 12px 14px;
			border: 1px solid var(--line);
			border-radius: 16px;
			background: var(--surface-2);
			font-size: 13px;
		}

		#paginationControls>div:last-child {
			display: flex;
			justify-content: center;
			align-items: center;
			gap: 6px;
			flex-wrap: wrap;
		}

		#pageSizeSelect,
		#viewContentSelect {
			height: 32px;
			padding: 0 10px;
			border: 1px solid var(--line);
			border-radius: 10px;
			background: var(--field);
			color: var(--text);
			font-size: 13px;
		}

		.page-btn {
			padding: 7px 12px;
			border-radius: 10px;
			font-size: 13px;
			font-weight: 600;
			white-space: nowrap;
			color: var(--primary);
			background: rgba(94, 114, 228, .1);
			transition: background .2s ease, color .2s ease;
		}

		.page-btn:hover:not(:disabled) {
			color: #fff;
			background: var(--primary);
		}

		.page-btn:disabled {
			color: var(--muted);
			background: var(--surface-2);
			cursor: not-allowed;
			opacity: .7;
		}

		#pageInfo {
			margin: 0 6px;
			font-weight: 600;
			color: var(--text);
			white-space: nowrap;
		}

		/* ---------- 大屏桌面：提高主内容的视觉占比 ---------- */
		@media (min-width: 1200px) {
			.hero {
				padding: clamp(150px, 20vh, 230px) 24px 46px;
			}

			.meta {
				max-width: 1120px;
			}

			.title {
				font-size: clamp(58px, 4.6vw, 72px);
			}

			.description {
				margin-top: 18px;
				font-size: clamp(19px, 1.5vw, 21px);
			}

			.panel,
			.tips {
				width: min(1380px, 82vw);
			}

			.panel {
				padding: 34px 38px 36px;
				border-radius: 26px;
			}

			.panel-head {
				margin-bottom: 22px;
			}

			.panel-head h2 {
				font-size: 23px;
			}

			.panel-head p {
				font-size: 15px;
			}

			.omnibar {
				padding: 8px;
			}

			.link-area input.form {
				height: 54px;
				font-size: 18px;
			}

			.sel {
				height: 42px;
				padding-left: 18px;
			}

			.sel select {
				height: 42px;
				font-size: 16px;
			}

			.btn-play {
				height: 54px;
				padding: 0 30px;
				font-size: 16px;
			}

			.tiles {
				gap: 16px;
				margin-top: 22px;
			}

			.tile {
				gap: 15px;
				padding: 18px;
				border-radius: 18px;
			}

			.tile-ico {
				width: 48px;
				height: 48px;
				border-radius: 14px;
			}

			.tile-ico svg {
				width: 22px;
				height: 22px;
			}

			.tile-txt b {
				font-size: 16px;
			}

			.tile-txt small {
				font-size: 13.5px;
			}

			.tips {
				gap: 16px;
				margin-top: 22px;
			}

			.tip {
				gap: 13px;
				padding: 18px 20px;
				font-size: 14px;
			}

			.tip svg {
				width: 20px;
				height: 20px;
			}
		}

		/* ---------- 响应式 ---------- */
		@media (max-width: 900px) {
			.tiles {
				grid-template-columns: repeat(2, 1fr);
			}

			.tips {
				grid-template-columns: 1fr;
			}

		}

		@media (max-width: 720px) {
			/* 移动端 APP 的 WebView 通常已经避开原生顶部导航栏，
			   不再叠加 safe-area-inset-top，避免顶栏按钮被二次下移。
			   顶栏改为正常文档流，给标题留出真实空间，不再覆盖标题。 */
			.topbar {
				position: relative;
				top: auto;
				left: auto;
				right: auto;
				padding: 10px max(14px, env(safe-area-inset-right, 0px)) 0 max(14px, env(safe-area-inset-left, 0px));
				min-height: 50px;
			}

			.hero {
				/* 顶栏已占据约 50px 高度，标题区无需再预留 80px。 */
				padding: 26px 18px 28px;
			}

			.panel {
				padding: 20px 16px 18px;
				border-radius: 20px;
			}

			.kbd-hint {
				display: none;
			}

			.omnibar {
				flex-wrap: wrap;
				padding: 4px 4px 6px;
			}

			.field-main {
				flex: 1 1 100%;
				padding-left: 12px;
			}

			.sel {
				flex: 1 1 50%;
				height: 42px;
				margin: 0;
				padding: 0 10px 0 12px;
				border-left: 0;
				border-top: 1px solid var(--line);
			}

			.sel+.sel {
				border-left: 1px solid var(--line);
			}

			.sel select {
				flex: 1;
				font-size: 15px;
			}

			.btn-play {
				flex: 1 1 100%;
				height: 50px;
				margin: 6px 2px 0;
			}

			.title {
				letter-spacing: 0;
			}
		}

		@media (max-width: 520px) {
			.tiles {
				gap: 10px;
			}

			.tile {
				flex-direction: column;
				align-items: flex-start;
				gap: 12px;
				padding: 14px 14px 13px;
			}

			.tile-ico {
				width: 38px;
				height: 38px;
			}

			.tile-txt small {
				font-size: 11.5px;
			}
		}

		@media (max-width: 640px) {
			/* 播放层在 APP WebView 内也已位于原生导航栏下方，
			   顶部只保留少量间距；底部安全区仍单独保留。 */
			#iframeContainer {
				padding-top: 10px;
			}

			#playerActions .lbl {
				display: none;
			}

			#playerActions button {
				width: 42px;
				height: 42px;
				padding: 0;
				justify-content: center;
			}

			#playerActions button svg {
				width: 18px;
				height: 18px;
			}

			#iframeContainer {
				padding-left: 8px;
				padding-right: 8px;
			}

			.swal-footer {
				justify-content: center;
				gap: 8px;
				padding: 6px 14px 16px;
			}

			.swal-modal .swal-button {
				padding: 11px 15px;
			}
		}

		/* 手机端：收藏弹窗压缩间距，分页与底部按钮各保持一行 */
		@media (max-width: 520px) {
			.swal-overlay .swal-modal {
				max-width: calc(100% - 16px);
				padding: 6px 2px 2px;
			}

			.swal-title {
				padding: 0 16px;
				margin-top: 14px;
				font-size: 18px;
			}

			.swal-content {
				padding: 0 14px;
			}

			.swal-footer {
				gap: 8px;
				padding: 4px 12px 14px;
				margin-top: 12px;
			}

			.swal-overlay .swal-modal:has(.saveVideos) .swal-footer {
				flex-wrap: nowrap;
				gap: 6px;
				padding: 4px 10px 14px;
			}

			.swal-overlay .swal-modal:has(.saveVideos) .swal-button {
				padding: 10px 9px;
				font-size: 13px;
				white-space: nowrap;
			}

			.fav-tip {
				padding: 8px 11px;
				margin-bottom: 9px;
				font-size: 12px;
			}

			.swal-content th,
			.swal-content td {
				padding: 8px 11px;
			}

			#data-table td:first-child {
				font-size: 13.5px;
				line-height: 1.45;
			}

			#data-table td button {
				padding: 5px 10px;
				margin-left: 4px;
				font-size: 12px;
			}

			#paginationControls {
				margin: 10px 0 0;
			}

			#paginationControls>div:first-child {
				gap: 6px 8px;
				padding: 8px 10px;
				margin-bottom: 8px;
				font-size: 12.5px;
			}

			#pageSizeSelect,
			#viewContentSelect {
				height: 30px;
				padding: 0 6px;
				font-size: 12.5px;
			}

			#paginationControls>div:last-child {
				flex-wrap: nowrap;
				gap: 4px;
			}

			.page-btn {
				padding: 7px 8px;
				font-size: 12px;
			}

			#pageInfo {
				margin: 0 2px;
				font-size: 12px;
			}
		}

		@media (prefers-reduced-motion: reduce) {

			*,
			*::before,
			*::after {
				animation-duration: .001ms !important;
				animation-iteration-count: 1 !important;
				transition-duration: .001ms !important;
				transition-delay: 0ms !important;
			}
		}
`;

function renderHtml(env, paths) {
	const config = getPlaybackModeConfig(env);
	const automatic = !config.manualModeRaw && config.accountTag && config.apiToken && config.scriptName;
	const playbackMode = automatic ? 'auto' : config.manualMode;
	const onlinePresence = !!getOnlineCounterStub(env);
	return `
<!DOCTYPE html>
<html lang="zh-CN" data-playback-mode="${playbackMode}" data-online-presence="${onlinePresence}" data-anime4k="${paths.anime4k}">

<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<meta name="theme-color" content="#f1f3f9" />
	<meta name="color-scheme" content="light dark" />
	<script>
		/* 首屏前应用已保存的明暗主题，避免闪烁 */
		try { var t = localStorage.getItem('ui_theme_v1'); if (t === 'dark' || t === 'light') document.documentElement.setAttribute('data-theme', t); } catch (e) { }
	</script>
	<title>Iwara 视频免梯播放网站</title>
	<meta name="description" content="一款免梯在线 Iwara 视频播放网站" />
	<meta name="keywords" content="免费视频 在线 视频 Iwara" />
	<link rel="icon" type="image/png" href="${paths.favicon}" />
	<link rel="stylesheet" href="${paths.style}" />
	<script defer src="${paths.player}"></script>
	<script defer src="${paths.sweetalert}"></script>
</head>

<body>
	<!-- 图标精灵（内联 SVG，无外部请求） -->
	<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false">
		<symbol id="i-bulb" viewBox="0 0 24 24"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/></symbol>
		<symbol id="i-play" viewBox="0 0 24 24"><path fill="currentColor" stroke="none" d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z"/></symbol>
		<symbol id="i-link" viewBox="0 0 24 24"><path d="M15 7h3a5 5 0 0 1 0 10h-3m-6 0H6A5 5 0 0 1 6 7h3"/><line x1="8" y1="12" x2="16" y2="12"/></symbol>
		<symbol id="i-flame" viewBox="0 0 24 24"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></symbol>
		<symbol id="i-bookmark" viewBox="0 0 24 24"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></symbol>
		<symbol id="i-share" viewBox="0 0 24 24"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></symbol>
		<symbol id="i-key" viewBox="0 0 24 24"><path d="m21 2-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4"/></symbol>
		<symbol id="i-download" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></symbol>
		<symbol id="i-x" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></symbol>
		<symbol id="i-repeat" viewBox="0 0 24 24"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></symbol>
		<symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></symbol>
		<symbol id="i-star" viewBox="0 0 24 24"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></symbol>
		<symbol id="i-4k" viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="16" rx="3"/><path d="M6 9v4h4m0-4v6m4-6v6m4-6-4 3 4 3"/></symbol>
		<symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></symbol>
		<symbol id="i-moon" viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></symbol>
		<symbol id="i-settings" viewBox="0 0 24 24"><path d="M10 3h4l.7 2.5 1.5.9 2.5-.7 2 3.5-1.8 1.9v1.8l1.8 1.9-2 3.5-2.5-.7-1.5.9L14 21h-4l-.7-2.5-1.5-.9-2.5.7-2-3.5 1.8-1.9v-1.8L3.3 9.2l2-3.5 2.5.7 1.5-.9L10 3z"/><circle cx="12" cy="12" r="3"/></symbol>
		<symbol id="i-github" viewBox="0 0 24 24"><path fill="currentColor" stroke="none" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></symbol>
	</svg>

	<!-- 渐变网格背景 -->
	<div class="bg-mesh" aria-hidden="true"></div>

	<!-- 顶栏：在线会话数 / GitHub / 明暗主题 -->
	<header class="topbar">
		<div id="onlinePresenceCard" class="presence-panel" data-state="pending" aria-live="polite">
			<span class="presence-dot" aria-hidden="true"></span>
			<span class="presence-label">全站在线</span>
			<strong id="onlineCountValue" class="presence-count">--</strong>
			<span class="presence-unit">会话</span>
		</div>
		<div class="topbar-actions">
			<button id="settingsButton" class="icon-btn" type="button" aria-label="设置" title="设置"><svg class="i" aria-hidden="true"><use href="#i-settings"/></svg></button>
			<a id="github" class="icon-btn" href="https://github.com/Iskongkongyo/iwaraVideoProxy" target="_blank" rel="noopener" aria-label="GitHub 项目主页" title="GitHub 项目主页"><svg class="i fill"><use href="#i-github"/></svg></a>
			<button id="themeToggle" class="icon-btn" type="button" aria-label="切换明暗主题" title="切换明暗主题">
				<svg class="i sun"><use href="#i-sun"/></svg>
				<svg class="i moon"><use href="#i-moon"/></svg>
			</button>
		</div>
	</header>

	<div id="loadingMask" class="loading-mask" role="status" aria-live="polite" aria-busy="true">
		<div class="loading-card">
			<div class="loading-spinner"></div>
			<div id="loadingText" class="loading-text">Loading...</div>
		</div>
	</div>

	<!-- 视频播放容器（初始隐藏） -->
	<div id="iframeContainer">
		<div id="playerActions">
			<button id="changeButton" type="button" title="切换播放源" aria-label="切换播放源"><svg class="i"><use href="#i-repeat"/></svg><span class="lbl">切换播放源</span></button>
			<button id="shareMomentButton" type="button" title="分享此刻" aria-label="分享此刻"><svg class="i"><use href="#i-clock"/></svg><span class="lbl">分享此刻</span></button>
			<button id="saveButton" type="button" title="收藏" aria-label="收藏"><svg class="i"><use href="#i-star"/></svg><span class="lbl">收藏</span></button>
			<button id="anime4kButton" type="button" title="4K实时渲染" aria-label="4K实时渲染" aria-pressed="false"><svg class="i" aria-hidden="true"><use href="#i-4k"/></svg><span class="lbl">4K实时渲染</span></button>
			<button id="downButton" type="button" title="下载" aria-label="下载"><svg class="i"><use href="#i-download"/></svg><span class="lbl">下载</span></button>
			<button id="closeButton" type="button" title="关闭" aria-label="关闭"><svg class="i"><use href="#i-x"/></svg><span class="lbl">关闭</span></button>
		</div>
		<div id="videoStage">
			<video id="myVideo" controls playsinline webkit-playsinline x5-playsinline>
				<source class="videoSource" src="" type="video/mp4" />
				<source class="videoSource" src="" type="video/webm">
				<source class="videoSource" src="" type="video/ogg"> 您的浏览器不支持视频播放。
			</video>
			<div id="anime4kStatus" role="status" hidden></div>
		</div>
	</div>

	<!-- 收藏列表隐藏容器（用于 SweetAlert 内容；结构与原版一致，脚本依赖其 ID 与层级） -->
	<template id="playerSettingsTemplate">
		<div class="player-settings">
			<div class="player-settings-row player-settings-count">
				<label for="settingsHotCount">随机热门视频数</label>
				<output for="settingsHotCount">30</output>
				<input id="settingsHotCount" name="hotCount" type="range" min="30" max="60" step="1" value="30" />
			</div>
			<label class="player-settings-row">
				<span>默认清晰度</span>
				<select name="quality" class="player-settings-quality">
					<option value="360">360P</option>
					<option value="540">540P</option>
					<option value="Source">原视频</option>
				</select>
			</label>
			<label class="player-settings-row"><span>跳转 Iwara 提示</span><input name="introPrompt" type="checkbox" /></label>
			<label class="player-settings-row"><span>读取剪贴板</span><input name="readClipboard" type="checkbox" /></label>
			<label class="player-settings-row"><span>高敏感内容提示</span><input name="sensitivePrompt" type="checkbox" /></label>
			<label class="player-settings-row"><span>YouTube 播放提示</span><input name="youtubePrompt" type="checkbox" /></label>
		</div>
	</template>

	<template id="saveVideosTemplate">
		<div class="saveVideos">
			<div class="fav-tip"><svg class="i"><use href="#i-bulb"/></svg><span>点击列表任意标题行可一键复制原站视频链接</span></div>
			<table id="data-table">
				<thead>
					<tr>
						<th>视频名称</th>
						<th>操作</th>
					</tr>
				</thead>
				<tbody></tbody>
			</table>
			<div id="paginationControls" style="display:none;">
				<div>
					<label>每页显示:</label>
					<select id="pageSizeSelect">
						<option value="5">5条</option>
						<option value="10">10条</option>
					</select>
					<label>站点筛选:</label>
					<select id="viewContentSelect">
						<option value="all">全部站点</option>
						<option value="tv">仅TV</option>
						<option value="ai">仅AI</option>
					</select>
				</div>
				<div>
					<button id="firstPage" class="page-btn">首页</button>
					<button id="prevPage" class="page-btn">上一页</button>
					<span id="pageInfo">第 1 页 / 共 1 页</span>
					<button id="nextPage" class="page-btn">下一页</button>
					<button id="lastPage" class="page-btn">末页</button>
				</div>
			</div>
		</div>
	</template>

	<main class="wrap">
		<section class="hero">
			<div class="meta">
				<h1 class="title reveal" style="--i:0">Iwara <span class="grad">视频免梯播放网站</span></h1>
				<h3 class="description reveal" style="--i:1">一款免梯在线 Iwara 视频播放网站</h3>
			</div>
		</section>

		<section class="panel reveal" style="--i:2" aria-label="播放控制">
			<div class="panel-head">
				<div>
					<h2>开始播放</h2>
					<p>粘贴视频链接或 ID，选好站点与清晰度即可。</p>
				</div>
				<span class="kbd-hint"><kbd>Enter</kbd>快速播放</span>
			</div>

			<div class="omnibar link-area">
				<div class="field-main">
					<label class="sr-only" for="video">视频 ID 或链接</label>
					<svg class="i" aria-hidden="true"><use href="#i-link"/></svg>
					<input id="video" class="form" type="text" placeholder="填视频ID或链接" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" />
					<button id="clearVideoInput" class="input-clear" type="button" aria-label="清空视频 ID 或链接" title="清空" hidden><svg class="i"><use href="#i-x"/></svg></button>
				</div>
				<div class="sel">
					<span>站点</span>
					<select id="site" aria-label="站点">
						<option value="tv" selected>TV站</option>
						<option value="ai">AI站</option>
					</select>
				</div>
				<div class="sel">
					<span>清晰度</span>
					<select id="quality" aria-label="清晰度">
						<option value="Source">原视频</option>
						<option value="360">360P</option>
						<option value="540" selected>540P</option>
					</select>
				</div>
				<button id="submit" class="btn btn-play" type="button"><svg class="i"><use href="#i-play"/></svg>播放视频</button>
			</div>

			<div class="tiles">
				<button id="hot" class="btn tile tile-hot" type="button">
					<span class="tile-ico"><svg class="i"><use href="#i-flame"/></svg></span>
					<span class="tile-txt"><b>随机热门</b><small>随机来一个热门视频</small></span>
				</button>
				<button id="save" class="btn tile tile-save" type="button">
					<span class="tile-ico"><svg class="i"><use href="#i-bookmark"/></svg></span>
					<span class="tile-txt"><b>打开收藏</b><small>本机收藏，可导入导出</small></span>
				</button>
				<button id="share" class="btn tile tile-share" type="button">
					<span class="tile-ico"><svg class="i"><use href="#i-share"/></svg></span>
					<span class="tile-txt"><b>分享视频</b><small>复制可直接播放的链接</small></span>
				</button>
				<button id="token" class="btn tile tile-token" type="button">
					<span class="tile-ico"><svg class="i"><use href="#i-key"/></svg></span>
					<span class="tile-txt"><b>填写令牌</b><small>解锁需要登录的视频</small></span>
				</button>
			</div>
		</section>

		<section class="tips reveal" style="--i:4" aria-label="使用小贴士">
			<div class="tip"><svg class="i"><use href="#i-link"/></svg><span>直接粘贴 iwara.tv / iwara.ai 的视频链接，会自动识别站点和视频 ID。</span></div>
			<div class="tip"><svg class="i"><use href="#i-clock"/></svg><span>播放时点「分享此刻」，对方打开链接就会从当前进度开始播放。</span></div>
			<div class="tip"><svg class="i"><use href="#i-bookmark"/></svg><span>收藏只保存在本机浏览器里，换设备前记得先导出 JSON 备份。</span></div>
		</section>
	</main>

	<footer class="footer"> Copyright &copy; <a href="https://github.com/Iskongkongyo"
			target="_blank" rel="noopener">Iskongkongyo</a> All Rights Reserved </footer>
</body>

</html>`;
}

const PLAYER_CLIENT = `
		(() => {
			${ANIME4K_CONTROLS}

			// 按钮可立即绑定，只有弹窗调用需要等待 defer 脚本。
			const dialogsReady = new Promise(resolve => {
				document.addEventListener('DOMContentLoaded', resolve, { once: true });
			});
			let dialogRequested = false;
			async function swal(...args) {
				dialogRequested = true;
				if (!window.swal) await dialogsReady;
				if (window.swal) return window.swal(...args);
				const options = args[0];
				const message = typeof options === 'string' ? options : options.text || options.title;
				alert((message || '') + '\\n弹窗组件加载失败，请刷新页面后重试。');
				return null;
			}

			// 缓存常用元素
			const q = (sel) => document.querySelector(sel);
			const iframeContainer = q('#iframeContainer');
			const videoElement = q('#myVideo');
			const videoStage = q('#videoStage');
			const btnChangeOrigin = q('#changeButton');
			const btnShareMoment = q('#shareMomentButton');
			const btnSaveOverlay = q('#saveButton');
			const btnAnime4k = q('#anime4kButton');
			const anime4k = setupAnime4K(videoElement, videoStage, btnAnime4k, q('#anime4kStatus'));
			const btnDownload = q('#downButton');
			const btnCloseOverlay = q('#closeButton');
			const inputVideo = q('#video');
			const clearVideoInputButton = q('#clearVideoInput');
			let clipboardRead = null;
			function syncVideoInputClearButton() {
				if (!clearVideoInputButton || !inputVideo) return;
				clearVideoInputButton.hidden = !String(inputVideo.value || '').length;
			}
			function setVideoInputValue(value) {
				clipboardRead = null;
				inputVideo.value = value == null ? '' : String(value);
				syncVideoInputClearButton();
			}
			const selectQuality = q('#quality');
			const selectSite = q('#site');
			const btnSubmit = q('#submit');
			const btnHot = q('#hot');
			const btnOpenSave = q('#save');
			const btnShare = q('#share');
			const btnToken = q('#token');
			const saveContainer = q('#saveVideos');
			const onlinePresenceCard = q('#onlinePresenceCard');
			const onlineCountValue = q('#onlineCountValue');
			let playbackMode = document.documentElement.dataset.playbackMode;
			const bootstrapReady = loadPageBootstrap();

			let currentPlayId = '',
				currentVideoName = '',
				currentVideoUrl = '',
				pendingStartTimeSec = 0;
			let currentYoutubePlayer = null;
			let youtubeIframeApiPromise = null;
			let videoLoad = null;
			const ONLINE_SESSION_STORAGE_KEY = 'iwara_site_presence_session_v1';
			const ONLINE_WS_PATH = '/online-presence';
			const ONLINE_PRESENCE_ENABLED = document.documentElement.dataset.onlinePresence === 'true';
			const ONLINE_RECONNECT_MIN_DELAY_MS = 1500;
			const ONLINE_RECONNECT_MAX_DELAY_MS = 12000;
			const ONLINE_MAX_RECONNECT_ATTEMPTS = 6;
			const ONLINE_STALE_AFTER_MS = 30000;
			const ONLINE_LAZY_CONNECT_DELAY_MS = 8000;
			const PRESENCE_ACTIVATION_EVENTS = ['pointerdown', 'keydown', 'scroll', 'touchstart'];
			const SENSITIVE_PROMPT_DISABLED_KEY = 'sensitive_prompt_disabled_v1';
			const YOUTUBE_PROMPT_DISABLED_KEY = 'youtube_prompt_disabled_v1';
			const INTRO_PROMPT_DISABLED_KEY = 'intro_prompt_disabled_v1';
			const SETTINGS_STORAGE_KEY = 'iwara_player_settings_v1';
			const HOT_PAGE_SIZE = 30;
			const HOT_MAX_COUNT = 60;
			const QUALITY_VALUES = ['360', '540', 'Source'];
			let playerSettings = readPlayerSettings();
			selectQuality.value = playerSettings.quality;

			function normalizeHotCount(value) {
				const count = Number(value);
				return Number.isInteger(count) ? Math.min(HOT_MAX_COUNT, Math.max(HOT_PAGE_SIZE, count)) : HOT_PAGE_SIZE;
			}

			function readPlayerSettings() {
				const defaults = {
					hotCount: HOT_PAGE_SIZE, quality: '540', introPrompt: true, readClipboard: true,
					sensitivePrompt: true, youtubePrompt: true
				};
				try {
					defaults.introPrompt = localStorage.getItem(INTRO_PROMPT_DISABLED_KEY) !== '1';
					defaults.sensitivePrompt = localStorage.getItem(SENSITIVE_PROMPT_DISABLED_KEY) !== '1';
					defaults.youtubePrompt = localStorage.getItem(YOUTUBE_PROMPT_DISABLED_KEY) !== '1';
					const saved = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY));
					if (!saved) return defaults;
					return {
						hotCount: normalizeHotCount(saved.hotCount),
						quality: QUALITY_VALUES.includes(saved.quality) ? saved.quality : defaults.quality,
						introPrompt: typeof saved.introPrompt === 'boolean' ? saved.introPrompt : defaults.introPrompt,
						readClipboard: typeof saved.readClipboard === 'boolean' ? saved.readClipboard : defaults.readClipboard,
						sensitivePrompt: typeof saved.sensitivePrompt === 'boolean' ? saved.sensitivePrompt : defaults.sensitivePrompt,
						youtubePrompt: typeof saved.youtubePrompt === 'boolean' ? saved.youtubePrompt : defaults.youtubePrompt,
					};
				} catch (_) {
					return defaults;
				}
			}

			function savePlayerSettings(settings) {
				playerSettings = settings;
				try {
					localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
					return true;
				} catch (_) {
					return false;
				}
			}

			async function openPlayerSettings() {
				const panel = q('#playerSettingsTemplate').content.firstElementChild.cloneNode(true);
				for (const field of panel.querySelectorAll('[name]')) {
					if (field.type === 'checkbox') field.checked = playerSettings[field.name];
					else field.value = playerSettings[field.name];
				}
				const countInput = panel.querySelector('[name="hotCount"]');
				const countOutput = panel.querySelector('output');
				countInput.min = HOT_PAGE_SIZE;
				countInput.max = HOT_MAX_COUNT;
				const showCount = () => { countOutput.value = countInput.value; };
				countInput.addEventListener('input', showCount);
				showCount();
				const confirmed = await swal({
					title: '设置',
					content: panel,
					buttons: {
						cancel: { text: '取消', value: false, visible: true },
						confirm: { text: '保存', value: true }
					}
				});
				if (!confirmed) return;
				const settings = {};
				for (const field of panel.querySelectorAll('[name]')) {
					settings[field.name] = field.type === 'checkbox' ? field.checked : field.value;
				}
				settings.hotCount = normalizeHotCount(settings.hotCount);
				if (settings.quality !== playerSettings.quality) selectQuality.value = settings.quality;
				if (!savePlayerSettings(settings)) {
					swalAlert('设置已在本页生效，浏览器暂时无法持久保存。', 'warning');
				}
			}

			const NOTICE_LAST_DAILY_ID_KEY = 'site_notice_daily_last_id_v1';
			const NOTICE_LAST_DAILY_DAY_KEY = 'site_notice_daily_last_day_v1';
			const NOTICE_LAST_ONCE_ID_KEY = 'site_notice_once_last_id_v1';
			const NOTICE_DISABLED_ID_KEY = 'site_notice_disabled_id_v1';
			const NOTICE_ALLOWED_TAGS = new Set([
				'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr',
				'a', 'img', 'strong', 'b', 'em', 'i', 'u', 's', 'del',
				'blockquote', 'ul', 'ol', 'li', 'code', 'pre', 'kbd',
				'small', 'mark', 'sub', 'sup', 'q', 'details', 'summary',
				'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
				'div', 'span'
			]);
			const NOTICE_DROP_CONTENT_TAGS = new Set([
				'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math',
				'form', 'input', 'button', 'textarea', 'select', 'option',
				'link', 'meta', 'base', 'template'
			]);
			const NOTICE_ALLOWED_ATTRIBUTES = {
				a: new Set(['href', 'title', 'target']),
				img: new Set(['src', 'alt', 'title', 'width', 'height']),
				ol: new Set(['start', 'reversed']),
				li: new Set(['value']),
				details: new Set(['open']),
				th: new Set(['colspan', 'rowspan']),
				td: new Set(['colspan', 'rowspan'])
			};
			const presenceSessionId = ONLINE_PRESENCE_ENABLED ? getOrCreatePresenceSessionId() : '';
			let presenceSocket = null;
			let presenceReconnectTimer = 0;
			let presenceReconnectAttempts = 0;
			let presenceLastCountAt = 0;
			let presenceClosedByClient = false;
			let presenceActivated = false;
			let presenceActivationTimer = 0;
			let presenceActivationEventsBound = false;

			const swalAlert = (text, icon = 'error', button = '关闭') => swal({ text, icon, button });
			const loadingMask = q('#loadingMask');
			const loadingText = q('#loadingText');

			function showLoading(text) {
				if (loadingText) loadingText.textContent = text || '处理中...';
				if (loadingMask) loadingMask.classList.add('show');
			}

			function hideLoading() {
				if (loadingMask) loadingMask.classList.remove('show');
			}

			function createPresenceSessionId() {
				try {
					if (crypto && typeof crypto.randomUUID === 'function') {
						return crypto.randomUUID().replace(/-/g, '');
					}
				} catch (_) { }
				return (Date.now().toString(36) + Math.random().toString(36).slice(2, 12)).replace(/[^a-z0-9]/gi, '').slice(0, 32);
			}

			function getOrCreatePresenceSessionId() {
				try {
					let current = sessionStorage.getItem(ONLINE_SESSION_STORAGE_KEY) || '';
					if (!/^[a-zA-Z0-9_-]{12,120}$/.test(current)) {
						current = createPresenceSessionId();
						sessionStorage.setItem(ONLINE_SESSION_STORAGE_KEY, current);
					}
					return current;
				} catch (_) {
					return createPresenceSessionId();
				}
			}

			function setPresenceStatus(state = 'pending') {
				if (onlinePresenceCard) onlinePresenceCard.dataset.state = state;
			}

			function setPresenceVisibility(visible) {
				if (!onlinePresenceCard) return;
				onlinePresenceCard.style.display = visible && ONLINE_PRESENCE_ENABLED ? 'flex' : 'none';
			}

			function isSensitivePromptDisabled() { return !playerSettings.sensitivePrompt; }
			function disableSensitivePrompt() { savePlayerSettings({ ...playerSettings, sensitivePrompt: false }); }
			function isYouTubePromptDisabled() { return !playerSettings.youtubePrompt; }
			function disableYouTubePrompt() { savePlayerSettings({ ...playerSettings, youtubePrompt: false }); }
			function isIntroPromptDisabled() { return !playerSettings.introPrompt; }
			function disableIntroPrompt() { savePlayerSettings({ ...playerSettings, introPrompt: false }); }

			function loadYouTubeIframeApi() {
				if (window.YT && typeof window.YT.Player === 'function') {
					return Promise.resolve(window.YT);
				}
				if (youtubeIframeApiPromise) return youtubeIframeApiPromise;

				youtubeIframeApiPromise = new Promise((resolve, reject) => {
					const previousReady = window.onYouTubeIframeAPIReady;
					window.onYouTubeIframeAPIReady = () => {
						if (typeof previousReady === 'function') {
							try { previousReady(); } catch (_) { }
						}
						if (window.YT && typeof window.YT.Player === 'function') {
							resolve(window.YT);
						} else {
							reject(new Error('YouTube IFrame API 初始化失败'));
						}
					};

					const existingScript = document.getElementById('youtube-iframe-api');
					if (existingScript) return;

					const script = document.createElement('script');
					script.id = 'youtube-iframe-api';
					script.src = 'https://www.youtube.com/iframe_api';
					script.async = true;
					script.onerror = () => reject(new Error('YouTube IFrame API 加载失败'));
					document.head.appendChild(script);
				});

				return youtubeIframeApiPromise;
			}

			function buildYouTubeEmbedSrc(videoId, startSeconds = 0) {
				const params = new URLSearchParams();
				params.set('enablejsapi', '1');
				params.set('playsinline', '1');
				if (location.origin) params.set('origin', location.origin);
				const start = Math.max(0, Math.floor(Number(startSeconds) || 0));
				if (start > 0) params.set('start', String(start));
				return 'https://www.youtube.com/embed/' + encodeURIComponent(videoId) + '?' + params.toString();
			}

			function getOrCreateYouTubeIframe() {
				let ytIframe = document.getElementById('ytPlayer');
				if (ytIframe) return ytIframe;

				ytIframe = document.createElement('iframe');
				ytIframe.id = 'ytPlayer';
				ytIframe.style.width = '90%';
				ytIframe.style.height = '85%';
				ytIframe.style.border = 'none';
				ytIframe.style.borderRadius = '12px';
				ytIframe.style.boxShadow = '0 10px 30px rgba(0, 0, 0, 0.5)';
				ytIframe.setAttribute('allowfullscreen', '');
				ytIframe.setAttribute('allow', 'encrypted-media; picture-in-picture');
				iframeContainer.insertBefore(ytIframe, iframeContainer.firstChild);
				return ytIframe;
			}

			function destroyYouTubePlayer() {
				if (currentYoutubePlayer && typeof currentYoutubePlayer.destroy === 'function') {
					try {
						currentYoutubePlayer.destroy();
					} catch (_) { }
				}
				currentYoutubePlayer = null;
				const ytIframe = document.getElementById('ytPlayer');
				if (ytIframe) ytIframe.remove();
			}

			async function ensureYouTubePlayer(startSeconds = 0) {
				const ytIframe = document.getElementById('ytPlayer');
				if (!ytIframe) return null;
				const yt = await loadYouTubeIframeApi();

				if (!currentYoutubePlayer) {
					currentYoutubePlayer = new yt.Player('ytPlayer');
				}

				const start = Math.max(0, Math.floor(Number(startSeconds) || 0));
				if (start > 0 && typeof currentYoutubePlayer.cueVideoById === 'function' && window.currentYoutubeId) {
					currentYoutubePlayer.cueVideoById({
						videoId: window.currentYoutubeId,
						startSeconds: start
					});
				}
				return currentYoutubePlayer;
			}

			async function getCurrentPlaybackTimeSec() {
				if (window.currentYoutubeId && currentYoutubePlayer && typeof currentYoutubePlayer.getCurrentTime === 'function') {
					try {
						return Math.max(0, Math.floor(Number(currentYoutubePlayer.getCurrentTime()) || 0));
					} catch (_) { }
				}
				return Math.max(0, Math.floor(Number(videoElement.currentTime) || 0));
			}

			async function loadPageBootstrap() {
				const controller = new AbortController();
				const timeout = setTimeout(() => controller.abort(), 5000);
				try {
					const response = await fetch('/bootstrap', { signal: controller.signal, cache: 'no-store' });
					if (response.ok) return (await response.json()) || {};
				} catch (_) {
					// 初始化失败时保留手动模式，自动模式下由 /view 检查缓存的直连决定。
				} finally {
					clearTimeout(timeout);
				}
				return {};
			}

			function getNoticeIdentity(notice) {
				const noticeId = String(notice && notice.noticeId || '').trim();
				if (noticeId) return noticeId;
				return 'fallback:' + String(notice && notice.title || '') + '|' + String(notice && notice.content || '');
			}

			function getLocalDayKey() {
				const now = new Date();
				const year = now.getFullYear();
				const month = String(now.getMonth() + 1).padStart(2, '0');
				const day = String(now.getDate()).padStart(2, '0');
				return year + '-' + month + '-' + day;
			}

			function hasShownNoticeOnce(identity) {
				if (!identity) return false;
				try {
					return localStorage.getItem(NOTICE_LAST_ONCE_ID_KEY) === identity;
				} catch (_) {
					return false;
				}
			}

			function hasShownNoticeToday(identity) {
				if (!identity) return false;
				try {
					return localStorage.getItem(NOTICE_LAST_DAILY_ID_KEY) === identity
						&& localStorage.getItem(NOTICE_LAST_DAILY_DAY_KEY) === getLocalDayKey();
				} catch (_) {
					return false;
				}
			}

			function isNoticeDisabled(identity) {
				if (!identity) return false;
				try {
					return localStorage.getItem(NOTICE_DISABLED_ID_KEY) === identity;
				} catch (_) {
					return false;
				}
			}

			function markNoticeShown(notice, identity) {
				if (!identity) return;
				try {
					localStorage.setItem(NOTICE_LAST_DAILY_ID_KEY, identity);
					localStorage.setItem(NOTICE_LAST_DAILY_DAY_KEY, getLocalDayKey());
					if (notice && notice.showOnce) localStorage.setItem(NOTICE_LAST_ONCE_ID_KEY, identity);
				} catch (_) { }
			}

			function disableNotice(identity) {
				if (!identity) return;
				try {
					localStorage.setItem(NOTICE_DISABLED_ID_KEY, identity);
				} catch (_) { }
			}

			function isSafeNoticeUrl(value, tagName) {
				const raw = String(value || '').trim();
				if (!raw) return false;
				try {
					const parsed = new URL(raw, location.href);
					if (tagName === 'img') return parsed.protocol === 'https:' || parsed.protocol === 'http:';
					return parsed.protocol === 'https:' || parsed.protocol === 'http:'
						|| parsed.protocol === 'mailto:' || parsed.protocol === 'tel:';
				} catch (_) {
					return false;
				}
			}

			function sanitizeNoticeNumericAttribute(element, attributeName, maxValue = 4096) {
				if (!element.hasAttribute(attributeName)) return;
				const raw = element.getAttribute(attributeName) || '';
				const value = Number.parseInt(raw, 10);
				if (!/^\d+$/.test(raw) || !Number.isFinite(value) || value < 1 || value > maxValue) {
					element.removeAttribute(attributeName);
				}
			}

			function sanitizeNoticeTree(parent) {
				for (const node of Array.from(parent.childNodes || [])) {
					if (node.nodeType === Node.COMMENT_NODE) {
						node.remove();
						continue;
					}
					if (node.nodeType !== Node.ELEMENT_NODE) continue;

					const tagName = String(node.tagName || '').toLowerCase();
					if (NOTICE_DROP_CONTENT_TAGS.has(tagName)) {
						node.remove();
						continue;
					}
					if (!NOTICE_ALLOWED_TAGS.has(tagName)) {
						sanitizeNoticeTree(node);
						node.replaceWith(...Array.from(node.childNodes));
						continue;
					}

					const allowedAttributes = NOTICE_ALLOWED_ATTRIBUTES[tagName] || new Set();
					for (const attribute of Array.from(node.attributes || [])) {
						if (!allowedAttributes.has(attribute.name.toLowerCase())) {
							node.removeAttribute(attribute.name);
						}
					}

					if (tagName === 'a') {
						if (!isSafeNoticeUrl(node.getAttribute('href'), tagName)) node.removeAttribute('href');
						const target = String(node.getAttribute('target') || '').toLowerCase();
						if (target && target !== '_blank' && target !== '_self') node.removeAttribute('target');
						if (node.getAttribute('target') === '_blank') node.setAttribute('rel', 'noopener noreferrer nofollow');
					}
					if (tagName === 'img') {
						if (!isSafeNoticeUrl(node.getAttribute('src'), tagName)) {
							node.remove();
							continue;
						}
						sanitizeNoticeNumericAttribute(node, 'width');
						sanitizeNoticeNumericAttribute(node, 'height');
						node.setAttribute('loading', 'lazy');
						node.setAttribute('decoding', 'async');
						node.setAttribute('referrerpolicy', 'no-referrer');
						node.style.maxWidth = '100%';
						node.style.height = 'auto';
						node.style.borderRadius = '8px';
					}
					if (tagName === 'ol') sanitizeNoticeNumericAttribute(node, 'start', 1000000);
					if (tagName === 'li') sanitizeNoticeNumericAttribute(node, 'value', 1000000);
					if (tagName === 'th' || tagName === 'td') {
						sanitizeNoticeNumericAttribute(node, 'colspan', 100);
						sanitizeNoticeNumericAttribute(node, 'rowspan', 100);
					}
					sanitizeNoticeTree(node);
				}
			}

			function createNoticeContentNode(content) {
				const wrapper = document.createElement('div');
				wrapper.style.textAlign = 'left';
				wrapper.style.lineHeight = '1.7';
				wrapper.style.wordBreak = 'break-word';
				const template = document.createElement('template');
				template.innerHTML = String(content || '');
				sanitizeNoticeTree(template.content);
				wrapper.style.whiteSpace = template.content.querySelector('*') ? 'normal' : 'pre-wrap';
				wrapper.appendChild(template.content);
				return wrapper;
			}

			function showInitialNoticeIfNeeded(notice, retryCount = 0) {
				if (!notice || !notice.hasNotice) return;

				const identity = getNoticeIdentity(notice);
				if (isNoticeDisabled(identity)) return;
				if (notice.showOnce && hasShownNoticeOnce(identity)) return;
				if (hasShownNoticeToday(identity)) return;

				if (document.querySelector('.swal-overlay--show-modal')) {
					if (retryCount < 20) setTimeout(() => showInitialNoticeIfNeeded(notice, retryCount + 1), 500);
					return;
				}

				swal({
					title: String(notice.title || '通知'),
					content: createNoticeContentNode(notice.content),
					buttons: {
						disable: {
							text: '不再提示',
							value: 'disable'
						},
						confirm: {
							text: '知道了',
							value: 'ok'
						}
					}
				}).then(action => {
					if (action === 'disable') disableNotice(identity);
					markNoticeShown(notice, identity);
				});
			}

			function buildPlaybackResourceUrl(videoUrl) {
				return playbackMode === 'direct' ? videoUrl : ('/view?url=' + encodeURIComponent(videoUrl));
			}

			function buildDownloadResourceUrl(videoUrl) {
				return videoUrl ? buildPlaybackResourceUrl(videoUrl) : '';
			}

			function notifyPlaybackModeIfNeeded(modeState, retryCount = 0) {
				if (!modeState || modeState.mode !== 'direct' || !modeState.notice) return;
				const noticeKey = 'playbackModeNoticeShown:' + String(modeState.checkedAt || '').slice(0, 10);
				try {
					if (sessionStorage.getItem(noticeKey) === '1') return;
				} catch (_) { }

				setTimeout(() => {
					if (document.querySelector('.swal-overlay--show-modal')) {
						if (retryCount < 20) setTimeout(() => notifyPlaybackModeIfNeeded(modeState, retryCount + 1), 500);
						return;
					}
					try {
						sessionStorage.setItem(noticeKey, '1');
					} catch (_) { }
					const hasNewSiteUrl = typeof modeState.newSiteUrl === 'string' && !!modeState.newSiteUrl.trim();
					swal({
						title: '已自动切换播放模式',
						text: modeState.notice,
						icon: 'info',
						buttons: hasNewSiteUrl ? {
							cancel: { text: '留在本页', value: 'stay', visible: true },
							confirm: { text: '访问备用站点', value: 'visit' }
						} : {
							confirm: { text: '知道了', value: 'ok' }
						}
					}).then(action => {
						if (action === 'visit' && hasNewSiteUrl) window.location.href = modeState.newSiteUrl;
					});
				}, retryCount === 0 ? 600 : 0);
			}

			function applyPresenceCount(count) {
				if (!onlineCountValue) return;
				if (Number.isFinite(count) && count >= 0) {
					onlineCountValue.textContent = String(Math.max(0, Math.floor(count)));
					presenceLastCountAt = Date.now();
					setPresenceStatus('online');
					return;
				}
				onlineCountValue.textContent = '--';
			}

			function clearPresenceReconnectTimer() {
				if (!presenceReconnectTimer) return;
				clearTimeout(presenceReconnectTimer);
				presenceReconnectTimer = 0;
			}

			function canConnectPresence() {
				return document.visibilityState !== 'hidden' && navigator.onLine !== false;
			}

			function schedulePresenceReconnect() {
				if (presenceClosedByClient || presenceReconnectTimer || !canConnectPresence()) return;
				if (presenceReconnectAttempts >= ONLINE_MAX_RECONNECT_ATTEMPTS) {
					bindPresenceActivationEvents();
					return;
				}
				const backoff = ONLINE_RECONNECT_MIN_DELAY_MS * Math.pow(1.8, presenceReconnectAttempts);
				const delay = Math.min(backoff, ONLINE_RECONNECT_MAX_DELAY_MS) * (.8 + Math.random() * .2);
				presenceReconnectTimer = setTimeout(() => {
					presenceReconnectTimer = 0;
					if (!canConnectPresence()) return;
					presenceReconnectAttempts += 1;
					connectSitePresence();
				}, delay);
			}

			function handlePresenceMessage(rawValue) {
				let data;
				try {
					data = JSON.parse(String(rawValue || ''));
				} catch (_) {
					return;
				}

				if (data && data.type === 'site_online_count') {
					applyPresenceCount(Number(data.online));
				}
			}

			function clearPresenceActivationTimer() {
				if (!presenceActivationTimer) return;
				clearTimeout(presenceActivationTimer);
				presenceActivationTimer = 0;
			}

			function handlePresenceActivationTrigger() {
				activateSitePresence();
			}

			function removePresenceActivationListeners() {
				if (!presenceActivationEventsBound) return;
				presenceActivationEventsBound = false;
				for (const eventName of PRESENCE_ACTIVATION_EVENTS) {
					window.removeEventListener(eventName, handlePresenceActivationTrigger);
				}
			}

			function bindPresenceActivationEvents() {
				if (!ONLINE_PRESENCE_ENABLED || presenceActivationEventsBound || !onlinePresenceCard) return;
				presenceActivationEventsBound = true;
				for (const eventName of PRESENCE_ACTIVATION_EVENTS) {
					window.addEventListener(eventName, handlePresenceActivationTrigger, { passive: true });
				}
			}

			function activateSitePresence() {
				if (!ONLINE_PRESENCE_ENABLED) return;
				clearPresenceActivationTimer();
				if (!canConnectPresence()) {
					bindPresenceActivationEvents();
					return;
				}
				presenceActivated = true;
				removePresenceActivationListeners();
				presenceReconnectAttempts = 0;
				connectSitePresence();
			}

			function scheduleLazyPresenceConnect() {
				if (!ONLINE_PRESENCE_ENABLED || !onlinePresenceCard || presenceActivated) return;
				setPresenceVisibility(true);
				bindPresenceActivationEvents();
				if (presenceActivationTimer) return;
				presenceActivationTimer = setTimeout(() => {
					presenceActivationTimer = 0;
					activateSitePresence();
				}, ONLINE_LAZY_CONNECT_DELAY_MS);
			}

			function connectSitePresence() {
				if (!ONLINE_PRESENCE_ENABLED || !onlinePresenceCard || !canConnectPresence()) return;
				if (!('WebSocket' in window)) {
					setPresenceStatus('error');
					return;
				}
				if (location.protocol !== 'http:' && location.protocol !== 'https:') {
					setPresenceStatus('error');
					return;
				}
				if (presenceSocket && (presenceSocket.readyState === WebSocket.OPEN || presenceSocket.readyState === WebSocket.CONNECTING)) {
					return;
				}

				clearPresenceReconnectTimer();
				presenceClosedByClient = false;
				setPresenceStatus('pending');

				const wsScheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
				const wsUrl = wsScheme + '//' + location.host + ONLINE_WS_PATH + '?sid=' + encodeURIComponent(presenceSessionId);
				const ws = new WebSocket(wsUrl);
				presenceSocket = ws;
				let openedAt = 0;

				ws.addEventListener('open', () => {
					if (presenceSocket !== ws) return;
					openedAt = Date.now();
					if (Date.now() - presenceLastCountAt > ONLINE_STALE_AFTER_MS) {
						setPresenceStatus('pending');
					} else {
						setPresenceStatus('online');
					}
				});

				ws.addEventListener('message', (event) => {
					if (presenceSocket === ws) handlePresenceMessage(event.data);
				});

				ws.addEventListener('error', () => {
					if (presenceSocket === ws) setPresenceStatus('error');
				});

				ws.addEventListener('close', () => {
					if (presenceSocket !== ws) return;
					presenceSocket = null;
					if (presenceClosedByClient) return;
					if (openedAt && Date.now() - openedAt >= ONLINE_STALE_AFTER_MS) {
						presenceReconnectAttempts = 0;
					}

					if (Date.now() - presenceLastCountAt <= ONLINE_STALE_AFTER_MS) {
						setPresenceStatus('pending');
					} else {
						applyPresenceCount(NaN);
						setPresenceStatus('error');
					}
					schedulePresenceReconnect();
				});
			}

			function disconnectSitePresence() {
				presenceClosedByClient = true;
				clearPresenceActivationTimer();
				clearPresenceReconnectTimer();
				removePresenceActivationListeners();
				if (!presenceSocket) return;
				try {
					presenceSocket.close(1000, 'page closing');
				} catch (_) { }
				presenceSocket = null;
			}

			const SENSITIVE_TAG_MAP = {
				qos: '\u5a9a\u9ed1\u5185\u5bb9',
				ntr: '\u725b\u5934\u4eba\u5185\u5bb9',
				netorare: '\u542b NTR \u5185\u5bb9',
				slut: '\u8361\u5987\u5411\u5185\u5bb9',
				asphyxiation: '\u7a92\u606f\u73a9\u6cd5\u5185\u5bb9',
				face_fuck: '\u7c97\u66b4\u53e3\u4ea4\u5185\u5bb9',
				r18g: '\u91cd\u53e3\u5411\u5185\u5bb9',
				monster: '\u602a\u7269\u5185\u5bb9',
				monster_cock: '\u602a\u7269\u9634\u830e',
				hilichurl: '\u4e18\u4e18\u4eba/\u602a\u7269\u5185\u5bb9',
				huge_penis: '\u5de8\u5927\u9634\u830e\u5185\u5bb9',
				bbc: '\u5f3a\u8c03\u9ed1\u4eba\u5927\u9634\u830e\u7684\u6027\u5185\u5bb9',
				big_balls: '\u5de8\u5927\u776a\u4e38\u5185\u5bb9',
				'3p': '\u591a\u4eba\u6027\u884c\u4e3a\u5185\u5bb9'
			};
			const SENSITIVE_TAG_IDS = new Set(Object.keys(SENSITIVE_TAG_MAP));

			function formatSensitiveTagLabel(tagId) {
				const desc = SENSITIVE_TAG_MAP[tagId];
				return desc ? (tagId + '（' + desc + '）') : tagId;
			}

			function detectSensitiveContent(data) {
				const title = String(data && data.title || '');
				const titleLower = title.toLowerCase();
				const titleHits = [];
				for (const tagId of SENSITIVE_TAG_IDS) {
					if (titleLower.includes(tagId)) titleHits.push(tagId);
				}

				const tagHits = [];
				if (Array.isArray(data && data.tags)) {
					for (const tag of data.tags) {
						const tagId = String(tag && tag.id || '').toLowerCase();
						if (tagId && SENSITIVE_TAG_IDS.has(tagId) && !tagHits.includes(tagId)) {
							tagHits.push(tagId);
						}
					}
				}

				return {
					matched: titleHits.length > 0 || tagHits.length > 0,
					titleHits,
					tagHits
				};
			}
			function normalizeSiteType(rawType) {
				return String(rawType || '').toLowerCase() === 'ai' ? 'ai' : 'tv';
			}

			function getCurrentSiteType() {
				return normalizeSiteType(selectSite && selectSite.value);
			}

			function getCurrentSiteHost() {
				return getCurrentSiteType() === 'ai' ? 'www.iwara.ai' : 'www.iwara.tv';
			}

			function applySiteType(siteType) {
				if (!selectSite) return;
				selectSite.value = normalizeSiteType(siteType);
			}

			function getSiteStoragePrefix() {
				return getCurrentSiteType() === 'ai' ? 'ai_' : 'tv_';
			}

			function getSiteHostByType(siteType) {
				return normalizeSiteType(siteType) === 'ai' ? 'www.iwara.ai' : 'www.iwara.tv';
			}

			function normalizeFavoriteEntry(entry) {
				if (typeof entry === 'string') {
					return { name: entry, type: 'tv' };
				}
				if (Array.isArray(entry)) {
					return {
						name: String(entry[0] || ''),
						type: normalizeSiteType(entry[1])
					};
				}
				if (entry && typeof entry === 'object') {
					return {
						name: String(entry.name || ''),
						type: normalizeSiteType(entry.type)
					};
				}
				return null;
			}

			function normalizeFavoritesData(raw) {
				const source = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
				const out = {};
				for (const [id, entry] of Object.entries(source)) {
					const normalized = normalizeFavoriteEntry(entry);
					if (!normalized) continue;
					if (!normalized.name) continue;
					out[id] = normalized;
				}
				return out;
			}

			function loadAndUpgradeFavorites() {
				const raw = localStorage.getItem('save');
				if (!raw) return {};
				try {
					const parsed = JSON.parse(raw);
					const normalized = normalizeFavoritesData(parsed);
					if (JSON.stringify(parsed) !== JSON.stringify(normalized)) {
						localStorage.setItem('save', JSON.stringify(normalized));
					}
					return normalized;
				} catch {
					localStorage.setItem('save', JSON.stringify({}));
					return {};
				}
			}
			const fetchJson = async (url, options = {}) => {
				const res = await fetch(url, options);
				const data = await res.json();
				if (!res.ok) {
					const errorsInfo = {
						"errors.notFound": "该视频未找到或者该视频需填写令牌才能观看!",
						"errors.privateVideo": "该视频被作者设置为私人视频，无法播放!"
					};
					throw errorsInfo[data.message] || '获取视频信息失败';
				}
				return data;
			};
			loadAndUpgradeFavorites();

			// 弹窗提示用户遵守法规
			// 判断是否应该显示提示（24小时内不重复提示）
			const promptLastDismissed = localStorage.getItem('promptLastDismissed');
			const shouldShowPrompt = !isIntroPromptDisabled() && (!promptLastDismissed || (Date.now() - parseInt(promptLastDismissed, 10) > 24 * 60 * 60 * 1000));

			dialogsReady.then(() => {
				if (!shouldShowPrompt || !window.swal || dialogRequested) return;
				// 弹窗提示用户遵守法规
				swal({
					title: '温馨提示',
					text: '本网站免费提供 I站 (Iwara) 视频播放和下载服务！请遵守当地法律法规。若您能访问 I站，请到官网观看更多精彩内容！是否跳转 I站官网？',
					buttons: {
						cancel: {
							text: "暂不跳转",
							value: false,
							visible: true
						},
						disable: {
							text: "不再提示",
							value: 'disable'
						},
						confirm: {
							text: "跳转 I站",
							value: true
						}
					}
				}).then(goToIwara => {
					videoElement.pause();
					if (goToIwara === 'disable') {
						disableIntroPrompt();
						localStorage.setItem('promptLastDismissed', Date.now().toString());
					} else if (goToIwara) {
						const shareId = new URL(location.href).searchParams.get('id');
						const siteHost = getCurrentSiteHost();
						location.replace(shareId ? ('https://' + siteHost + '/video/' + shareId) : ('https://' + siteHost));
					} else {
						// 用户选择暂不跳转，记录当前时间戳
						localStorage.setItem('promptLastDismissed', Date.now().toString());
					}
				});
			});

			let clipboardEntry = 0;
			let clipboardCheckedEntry = -1;
			let clipboardPromptOpen = false;
			let lastClipboardPromptedLink = '';
			let lastClipboardPromptedAt = 0;
			const CLIPBOARD_PROMPT_DEDUPE_MS = 3500;
			let clipboardDebug = new URLSearchParams(location.search).get('clipdebug') === '1';
			try { clipboardDebug ||= localStorage.getItem('clipboard_debug_v1') === '1'; } catch (_) {}
			function clipboardLog(...args) {
				if (clipboardDebug) console.debug('[clipboard]', ...args);
			}

			async function getClipboardReadPermissionState() {
				// Firefox 与部分 WebView 不提供 clipboard-read 权限查询。
				try {
					const status = await navigator.permissions?.query({ name: 'clipboard-read' });
					return status?.state || 'unsupported';
				} catch (_) {
					return 'unsupported';
				}
			}

			function isClipboardAutoplaySuppressed() {
				return !playerSettings.readClipboard || iframeContainer.style.display === 'flex' || loadingMask?.classList.contains('show') ||
					clipboardPromptOpen || !!document.querySelector('.swal-overlay--show-modal');
			}

			function parseIwaraVideoLink(raw) {
				let url;
				try {
					url = new URL(raw);
				} catch (_) {
					return null;
				}
				if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.port) return null;
				const host = /^(?:www\\.)?iwara\\.(tv|ai)$/.exec(url.hostname);
				const path = /^\\/video\\/([0-9A-Za-z]{9,})(?:\\/|$)/i.exec(url.pathname);
				return host && path ? { id: path[1], url: url.href, type: host[1] } : null;
			}

			function extractIwaraVideoInfoFromText(text) {
				const raw = String(text || '').trim();
				if (!raw) return null;
				if (!/\\s/.test(raw)) {
					const link = raw.startsWith('//') ? 'https:' + raw
						: /^(?:www\\.)?iwara\\.(?:tv|ai)\\//i.test(raw) ? 'https://' + raw : raw;
					const info = parseIwaraVideoLink(link);
					if (info) return info;
				}
				const links = raw.match(/https?:\\/\\/[^\\s<>"'，。！？、）】]+/gi) || [];
				for (const link of links) {
					const info = parseIwaraVideoLink(link.replace(/[.,!?;:)\\]}]+$/, ''));
					if (info) return info;
				}
				return null;
			}

			function fillIwaraVideoLink(info) {
				applySiteType(info.type);
				setVideoInputValue(info.id);
			}

			async function promptQualityBeforePlay() {
				const qualitySelect = document.createElement('select');
				qualitySelect.style.width = '100%';
				qualitySelect.style.padding = '8px';
				qualitySelect.style.borderRadius = '8px';
				qualitySelect.style.border = '1px solid #ccc';
				qualitySelect.style.background = '#fff';

				[
					{ value: '360', label: '360P' },
					{ value: '540', label: '540P' },
					{ value: 'Source', label: '原视频' }
				].forEach(item => {
					const opt = document.createElement('option');
					opt.value = item.value;
					opt.textContent = item.label;
					qualitySelect.appendChild(opt);
				});

				qualitySelect.value = selectQuality.value || '540';

				const confirmed = await swal({
					title: '选择清晰度',
					text: '请选择视频播放清晰度',
					content: qualitySelect,
					buttons: {
						cancel: { text: '取消', value: false, visible: true },
						confirm: { text: '确认播放', value: true }
					}
				});

				if (!confirmed) return null;
				return qualitySelect.value || selectQuality.value || '540';
			}

			function getQualityLabel(quality) {
				const normalized = String(quality || '');
				if (normalized === 'Source') return '原视频';
				if (normalized === '540') return '540P';
				if (normalized === '360') return '360P';
				return normalized || '当前选择';
			}

			function getAvailableQualityValues(list) {
				const values = [];
				for (const item of Array.isArray(list) ? list : []) {
					const value = String(item && item.name || '').trim();
					const viewUrl = item && item.src && item.src.view;
					if (!value || !viewUrl || values.includes(value)) continue;
					values.push(value);
				}
				return values;
			}

			function getPreferredQualityFallbacks(requestedQuality) {
				if (requestedQuality === 'Source') return ['540', '360'];
				if (requestedQuality === '540') return ['360', 'Source'];
				if (requestedQuality === '360') return ['540', 'Source'];
				return ['540', '360', 'Source'];
			}

			function pickBestAvailableQuality(requestedQuality, availableValues) {
				const values = Array.isArray(availableValues) ? availableValues : [];
				if (values.includes(requestedQuality)) return requestedQuality;
				for (const candidate of getPreferredQualityFallbacks(requestedQuality)) {
					if (values.includes(candidate)) return candidate;
				}
				return values[0] || '';
			}

			async function promptQualityForUnavailableSelection(requestedQuality, availableValues) {
				const values = Array.isArray(availableValues) ? availableValues : [];
				if (!values.length) return null;

				const qualitySelect = document.createElement('select');
				qualitySelect.style.width = '100%';
				qualitySelect.style.padding = '8px';
				qualitySelect.style.borderRadius = '8px';
				qualitySelect.style.border = '1px solid #ccc';
				qualitySelect.style.background = '#fff';

				values.forEach(value => {
					const opt = document.createElement('option');
					opt.value = value;
					opt.textContent = getQualityLabel(value);
					qualitySelect.appendChild(opt);
				});

				qualitySelect.value = pickBestAvailableQuality(requestedQuality, values) || values[0];

				const confirmed = await swal({
					title: '清晰度提示',
					text: '当前视频清晰度没有' + getQualityLabel(requestedQuality) + '，请选择视频播放的清晰度！',
					content: qualitySelect,
					buttons: {
						cancel: { text: '取消', value: false, visible: true },
						confirm: { text: '确认播放', value: true }
					}
				});

				if (!confirmed) return null;
				return qualitySelect.value || null;
			}
			async function promptPlayDetectedIwaraLink(info) {
				if (isClipboardAutoplaySuppressed()) return;
				const key = info.type + ':' + info.id;
				const now = Date.now();
				if (key === lastClipboardPromptedLink && now - lastClipboardPromptedAt < CLIPBOARD_PROMPT_DEDUPE_MS) return;
				lastClipboardPromptedLink = key;
				lastClipboardPromptedAt = now;
				clipboardPromptOpen = true;
				try {
					const shouldPlay = await swal({
						title: '播放提示',
						text: '剪贴板中的 Iwara 视频链接 ' + info.url + '，是否播放？',
						buttons: {
							cancel: { text: '不播放', value: false, visible: true },
							confirm: { text: '播放', value: true }
						}
					});
					if (!shouldPlay) return;
					const selectedQuality = await promptQualityBeforePlay();
					if (!selectedQuality) return;
					selectQuality.value = selectedQuality;
					fillIwaraVideoLink(info);
					void playVideoById();
				} finally {
					clipboardPromptOpen = false;
				}
			}

			function isClipboardReadAvailable() {
				return window.isSecureContext && typeof navigator.clipboard?.readText === 'function';
			}

			function canReadClipboardOnEntry() {
				return document.visibilityState === 'visible' && document.hasFocus() &&
					document.activeElement !== inputVideo && !isClipboardAutoplaySuppressed();
			}

			async function triggerClipboardCheckOnEntry() {
				const entry = clipboardEntry;
				if (clipboardCheckedEntry === entry || clipboardRead || !canReadClipboardOnEntry() || !isClipboardReadAvailable()) return;
				clipboardCheckedEntry = entry;
				const permission = await getClipboardReadPermissionState();
				clipboardLog('自动读取权限', permission);
				if (permission !== 'granted' || entry !== clipboardEntry || !canReadClipboardOnEntry()) return;

				const attempt = {};
				clipboardRead = attempt;
				let value;
				try {
					value = await navigator.clipboard.readText();
				} catch (error) {
					clipboardLog('读取失败', error?.name);
				}
				if (clipboardRead !== attempt) return;
				clipboardRead = null;
				if (entry !== clipboardEntry || !canReadClipboardOnEntry()) return;

				const info = extractIwaraVideoInfoFromText(value);
				if (!info) return;
				const current = extractIwaraVideoInfoFromText(inputVideo.value);
				const currentId = current?.id || inputVideo.value.trim();
				const currentType = current?.type || getCurrentSiteType();
				if (info.id !== currentId || info.type !== currentType) await promptPlayDetectedIwaraLink(info);
			}

			document.addEventListener('DOMContentLoaded', () => {
				scheduleLazyPresenceConnect();
				bootstrapReady.then(data => {
					notifyPlaybackModeIfNeeded(data.playback);
					setTimeout(() => showInitialNoticeIfNeeded(data.notice), 900);
				});
				setTimeout(async () => {
					const hasValidLocalToken = checkStoredTokenStatusOnLoad();
					const { token } = await bootstrapReady;
					if (token) checkBackendTokenStatusOnLoad(hasValidLocalToken, token);
				}, 1200);

				const idParam = new URLSearchParams(location.search).get('id');
				const qualityParam = new URLSearchParams(location.search).get('quality');
				const typeParam = new URLSearchParams(location.search).get('type');
				const tParam = new URLSearchParams(location.search).get('t');
				applySiteType(typeParam);
				if (idParam) {
					setVideoInputValue(idParam);
					selectQuality.value = qualityParam || selectQuality.value;
					pendingStartTimeSec = parseStartTimeSec(tParam);
					playVideoById();
				} else {
					setTimeout(triggerClipboardCheckOnEntry, 300);
				}
			});

			window.addEventListener('pageshow', (evt) => {
				if (ONLINE_PRESENCE_ENABLED && presenceClosedByClient) {
					if (presenceActivated) activateSitePresence();
					else scheduleLazyPresenceConnect();
				}
				if (evt && evt.persisted) {
					void triggerClipboardCheckOnEntry();
				}
			});

			window.addEventListener('pagehide', () => {
				disconnectSitePresence();
				clipboardEntry++;
				clipboardRead = null;
			});

			window.addEventListener('blur', () => {
				clipboardEntry++;
				clipboardRead = null;
			});

			document.addEventListener('visibilitychange', () => {
				if (document.visibilityState === 'hidden') {
					clipboardEntry++;
					clipboardRead = null;
					clearPresenceReconnectTimer();
					return;
				}
				if (document.visibilityState === 'visible') {
					void triggerClipboardCheckOnEntry();
					if (ONLINE_PRESENCE_ENABLED && presenceActivated && !presenceSocket) {
						activateSitePresence();
					} else if (ONLINE_PRESENCE_ENABLED && !presenceActivated) {
						scheduleLazyPresenceConnect();
					}
				}
			});

			window.addEventListener('offline', clearPresenceReconnectTimer);
			window.addEventListener('online', () => {
				if (presenceActivated && !presenceSocket) activateSitePresence();
			});

			window.addEventListener('focus', triggerClipboardCheckOnEntry);

			function parseStartTimeSec(rawValue) {
				const sec = Number.parseInt(rawValue, 10);
				return Number.isFinite(sec) && sec > 0 ? sec : 0;
			}

			function getStartTimeForPlayback() {
				const sec = pendingStartTimeSec > 0 ? pendingStartTimeSec : 0;
				pendingStartTimeSec = 0;
				return sec;
			}
			let winHeight = window.innerHeight;
			window.addEventListener('orientationchange', () => {
				setTimeout(() => {
					winHeight = window.innerHeight;
				}, 300);
			});

			document.addEventListener('fullscreenchange', () => {
				if (!document.fullscreenElement) {
					setTimeout(() => {
						winHeight = window.innerHeight;
					}, 200);
				}
			});

			document.addEventListener('webkitfullscreenchange', () => {
				if (!document.webkitFullscreenElement) {
					setTimeout(() => {
						winHeight = window.innerHeight;
					}, 200);
				}
			});

			// 监听窗口大小变化
			
			let needsInputRecoveryAfterFullscreen = false;

			function markInputRecoveryAfterFullscreenExit() {
				needsInputRecoveryAfterFullscreen = true;
				setTimeout(() => {
					winHeight = window.innerHeight;
				}, 120);
			}

			function recoverInputIfNeededByUserGesture() {
				if (!needsInputRecoveryAfterFullscreen) return;
				needsInputRecoveryAfterFullscreen = false;
				try {
					if (document.activeElement && document.activeElement !== document.body && document.activeElement.blur) {
						document.activeElement.blur();
					}
				} catch (_) { }
				inputVideo.readOnly = true;
				inputVideo.readOnly = false;
				// Focus only on explicit user tap after fullscreen exit.
				inputVideo.focus({ preventScroll: true });
			}

			document.addEventListener('fullscreenchange', () => {
				if (!document.fullscreenElement) markInputRecoveryAfterFullscreenExit();
			});

			document.addEventListener('webkitfullscreenchange', () => {
				if (!document.webkitFullscreenElement) markInputRecoveryAfterFullscreenExit();
			});

			videoElement.addEventListener('webkitendfullscreen', markInputRecoveryAfterFullscreenExit);
			inputVideo.addEventListener('pointerup', recoverInputIfNeededByUserGesture, { passive: true });
			inputVideo.addEventListener('touchend', recoverInputIfNeededByUserGesture, { passive: true });
			window.addEventListener('resize', function () {
				var thisHeight = window.innerHeight;

				if (winHeight - thisHeight > 40) {
					// 键盘弹出
					document.querySelector('.footer').style.display = 'none';
				} else {
					// 键盘收起
					document.querySelector('.footer').style.display = 'block';
				}
			});

			// 仅在视频 ID 输入框中按回车时播放，避免 Token 等其他输入框误触发。
			document.addEventListener('keypress', event => {
				if (event.key === 'Enter' && event.target === inputVideo && !event.isComposing) {
					playVideoById();
				}
			});

			// 绑定按钮事件
			q('#settingsButton').addEventListener('click', openPlayerSettings);
			btnSubmit.addEventListener('click', playVideoById);
			btnHot.addEventListener('click', showRandomHotPrompt);
			btnOpenSave.addEventListener('click', () => openFavorites());
			btnShare.addEventListener('click', () => copyLinkToClipboard());
			btnShareMoment.addEventListener('click', () => copyMomentLinkToClipboard());
			btnToken.addEventListener('click', () => saveToken());
			btnCloseOverlay.addEventListener('click', () => {
				releasePlaybackVideo();
				iframeContainer.style.display = 'none';
				setPresenceVisibility(true);
				hideLoading();

				// 清理 YouTube iframe并恢复界面状态
				destroyYouTubePlayer();
				window.currentYoutubeId = null;
				videoStage.hidden = false;
				btnAnime4k.hidden = false;
				btnDownload.style.display = '';
				btnChangeOrigin.style.display = '';
			});

			
			videoElement.addEventListener('loadeddata', hideLoading);
			videoElement.addEventListener('canplay', hideLoading);
			videoElement.addEventListener('error', hideLoading);

			// 输入框清空按钮：只清空输入内容，不触发剪切板读取或播放。
			syncVideoInputClearButton();
			clearVideoInputButton.addEventListener('click', (event) => {
				event.preventDefault();
				event.stopPropagation();
				setVideoInputValue('');
				inputVideo.focus({ preventScroll: true });
			});

			inputVideo.addEventListener('paste', event => {
				clipboardRead = null;
				const info = extractIwaraVideoInfoFromText(event.clipboardData?.getData('text/plain'));
				if (info) {
					event.preventDefault();
					fillIwaraVideoLink(info);
				}
			});
			inputVideo.addEventListener('input', event => {
				clipboardRead = null;
				syncVideoInputClearButton();
				if (event.inputType === 'insertFromPaste' || event.inputType === 'insertFromDrop') {
					const info = extractIwaraVideoInfoFromText(inputVideo.value);
					if (info) fillIwaraVideoLink(info);
				}
			});

			// 切换视频播放源
			btnChangeOrigin.addEventListener('click', () => {
				// 如果是 YouTube 视频，已经隐藏了这个按钮，但为了安全起见保留判断逻辑可以直接 return
				if (window.currentYoutubeId) {
					return;
				}

				if (!currentVideoUrl || currentVideoUrl === 'undefined') {
					return swalAlert('暂未获取到视频播放链接!', 'error', false);
				}

				const obj = new URL(currentVideoUrl);
				const hostParts = obj.hostname.split('.');
				const currentPrefix = hostParts[0];

				const group1 = ['mikoto', 'hime'];
				const group2 = ['asta', 'acheron', 'firefly', 'hook', 'hanya', 'camellya', 'welt', 'bailu', 'topaz', 'sparkle', 'pela'];

				let availableOptions = [];
				if (group1.includes(currentPrefix)) {
					availableOptions = group1.filter(p => p !== currentPrefix);
				} else if (group2.includes(currentPrefix)) {
					availableOptions = group2.filter(p => p !== currentPrefix);
				} else {
					// Fallback if the prefix doesn't match known groups but follows the same pattern
					availableOptions = group2; // arbitrary default fallback
				}

				if (availableOptions.length === 0) {
					return swalAlert('没有可用的其他源！', 'error', false);
				}

				const selectBox = document.createElement("select");
				selectBox.className = "swal-content__input";
				selectBox.style.width = "100%";
				selectBox.style.padding = "10px";
				selectBox.style.marginTop = "15px";
				selectBox.style.borderRadius = "8px";

				availableOptions.forEach(opt => {
					const option = document.createElement("option");
					option.value = opt;
					option.text = opt;
					selectBox.appendChild(option);
				});

				swal({
					title: "切换播放源",
					text: "当前源: " + currentPrefix + "。请选择新的播放源：",
					content: selectBox,
					buttons: {
						cancel: {
							text: "取消",
							value: false,
							visible: true
						},
						confirm: {
							text: "确认",
							value: true
						}
					}
				}).then((isConfirm) => {
					if (!isConfirm) return;

					const selectedValue = selectBox.value;
					if (!selectedValue) return;

					hostParts[0] = selectedValue;
					obj.hostname = hostParts.join('.');
					currentVideoUrl = obj.toString();

					swalAlert('已切换到 ' + selectedValue + ' 服务器播放视频!', 'success', false);

					if (!isAllowedViewSourceUrl(currentVideoUrl)) {
						return swalAlert('播放链接不符合安全规则，已拦截！');
					}
					const finalUrl = buildPlaybackResourceUrl(currentVideoUrl);

					showLoading('正在准备播放器...');
					loadPlaybackVideo(finalUrl, getStartTimeForPlayback());
				});
			});

			// 收藏按钮（覆盖当前视频）
			btnSaveOverlay.addEventListener('click', () => {
				let data = loadAndUpgradeFavorites();
				data[currentPlayId] = { name: currentVideoName, type: getCurrentSiteType() };
				localStorage.setItem('save', JSON.stringify(data));
				swalAlert('收藏成功！', 'success', false);
			});

			// 下载当前视频
			btnDownload.addEventListener('click', () => {
				const downloadUrl = buildDownloadResourceUrl(currentVideoUrl);
				if (!downloadUrl) return;
				const a = document.createElement('a');
				a.href = downloadUrl;
				a.download = currentVideoName || 'video.mp4';
				document.body.appendChild(a);
				a.click();
				document.body.removeChild(a);
			});

			// 获取油管视频ID
			function getYouTubeId(embedUrl) {
				if (!embedUrl) return null;
				const s = embedUrl.replaceAll("&amp;", "&");

				let u;
				try { u = new URL(s); } catch { return null; }

				const host = u.hostname.replace(/^www\./, "").replace(/^m\./, "");

				if (host === "youtu.be") return u.pathname.split("/").filter(Boolean)[0] || null;

				if (host === "youtube.com") {
					if (u.pathname === "/watch") return u.searchParams.get("v");
					const parts = u.pathname.split("/").filter(Boolean);
					if (parts[0] === "embed" || parts[0] === "shorts") return parts[1] || null;
				}
				return null;
			}

			// 播放视频逻辑
			async function playVideoById() {
				clipboardRead = null;
				const info = extractIwaraVideoInfoFromText(inputVideo.value);
				if (info) fillIwaraVideoLink(info);
				const id = inputVideo.value.trim() || 'Hvfo6PVnB9mnsD';
				const validId = /^[0-9a-zA-Z]{9,}$/;
				if (!id) {
					setVideoInputValue('');
					return;
				}
				if (!validId.test(id)) {
					swalAlert('视频 ID 格式不正确！');
					setVideoInputValue('');
					return;
				}
				const quality = selectQuality.value;
				currentPlayId = id;

				showLoading('正在获取视频信息...');

				// 获取视频信息
				try {
					const data = await fetchJson('/video/' + id, {
						headers: {
							CustomizedToken: localStorage.getItem('token') ? 'Bearer ' + localStorage.getItem('token') : '',
							'X-Site': getCurrentSiteHost()
						}
					});

					showLoading('正在解析视频信息...');

					// 检查 data.file 是否存在
					if (!data.file) {
						// data.file 为 null，尝试解析 embedUrl
						if (data.embedUrl) {
							const ytVideoId = getYouTubeId(data.embedUrl);
							if (ytVideoId) {
								currentVideoName = data.title || 'YouTube Video';

								// 记录当前是 YouTube 视频
								window.currentYoutubeId = ytVideoId;
								const startSeconds = getStartTimeForPlayback();

								// 使用 iframe 播放 YouTube 视频
								releasePlaybackVideo();
								videoStage.hidden = true;
								btnAnime4k.hidden = true;
								// 隐藏下载按钮 (YouTube无法直接下载)
								btnDownload.style.display = 'none';
								btnChangeOrigin.style.display = 'none'; // 隐藏切换源按钮

								destroyYouTubePlayer();
						const ytIframe = getOrCreateYouTubeIframe();
						ytIframe.src = buildYouTubeEmbedSrc(ytVideoId, startSeconds);
						setPresenceVisibility(false);
						ytIframe.style.display = 'block';
						iframeContainer.style.display = 'flex';
						loadYouTubeIframeApi()
							.then(() => ensureYouTubePlayer(startSeconds))
							.catch(() => { });

						// 提示用户需要网络支持
						if (!isYouTubePromptDisabled()) {
							swal({
								title: "播放提示",
								text: "当前视频为 YouTube 视频，请确保你的网络可以访问 YouTube，否则视频将无法正常加载和播放。此外，要修改视频清晰度请在右下角设置（齿轮图标）里自行选择！",
								icon: "info",
								buttons: {
									disable: {
										text: "不再提示",
										value: 'disable'
									},
									confirm: {
										text: "我知道了",
										value: 'ok'
									}
								}
							}).then(action => {
								if (action === 'disable') {
									disableYouTubePrompt();
									swal({
										text: '已关闭 YouTube 播放提示，后续将不再弹出！',
										icon: 'success',
										buttons: false,
										timer: 2500
									});
								}
							});
						}
						return;
					}
				}
						// 既没有 file 也没有有效的 embedUrl
						throw '该视频暂无可用播放资源（file 为空且无有效的 embedUrl）';
					}

					// 清除 YouTube 状态
					destroyYouTubePlayer();
					window.currentYoutubeId = null;

					currentVideoName = data.title + '.' + data.file.mime.replace('video/', '');
					// Sensitive content prompt (title + tags, case-insensitive)
					const sensitiveCheck = isSensitivePromptDisabled() ? { matched: false, titleHits: [], tagHits: [] } : detectSensitiveContent(data);
					if (sensitiveCheck.matched) {
						const mergedSensitiveTags = Array.from(new Set([
							...(Array.isArray(sensitiveCheck.titleHits) ? sensitiveCheck.titleHits : []),
							...(Array.isArray(sensitiveCheck.tagHits) ? sensitiveCheck.tagHits : [])
						]));
						let pauseIntv = setInterval(() => videoElement.pause(), 300);
						const proceed = await swal({
							title: '温馨提示',
							text: '检测到视频含有高敏感内容：' + mergedSensitiveTags.map(formatSensitiveTagLabel).join('、') + '，是否继续观看？',
							buttons: {
								disable: {
									text: "不再提示",
									value: 'disable'
								},
								confirm: {
									text: "播放",
									value: true
								},
								cancel: {
									text: "不播放",
									value: false,
									visible: true
								}
							}
						});
						clearInterval(pauseIntv);
						if (proceed === 'disable') {
							disableSensitivePrompt();
							swal({
								text: '已关闭高敏感内容提示，后续将不再检测！',
								icon: 'success',
								buttons: false,
								timer: 2500
							});
						}
						else if (!proceed) {
							btnCloseOverlay.click();
							return;
						}
					}
					const fileUrl = new URL(data.fileUrl);
					const filehash = fileUrl.searchParams.get('hash');
					const fileExpires = fileUrl.searchParams.get('expires');
					const inputString = data.file.id + '_' + fileExpires + '_mSvL05GfEmeEmsEYfGCnVpEjYgTJraJN';

					// 生成 SHA-1
					showLoading('正在生成播放签名...');

					const hashHex = await (async function (str) {
						if (window.crypto && crypto.subtle) {
							const hashBuf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(str));
							return Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
						}
						function encodeUTF8(s) {
							let r = [];
							for (let i = 0; i < s.length; i++) {
								let c = s.charCodeAt(i);
								if (c < 0x80) r.push(c);
								else if (c < 0x800) r.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
								else if (c < 0xd800 || c >= 0xe000) r.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
								else {
									i++;
									c = 0x10000 + (((c & 0x3ff) << 10) | (s.charCodeAt(i) & 0x3ff));
									r.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
								}
							}
							return r;
						}
						function rol(n, c) { return (n << c) | (n >>> (32 - c)); }
						let data = encodeUTF8(str);
						let l = ((data.length + 8) >>> 6 << 4) + 16, s = new Uint32Array(l);
						for (let i = 0; i < data.length; i++) s[i >> 2] |= data[i] << (24 - (i & 3) * 8);
						s[data.length >> 2] |= 0x80 << (24 - (data.length & 3) * 8);
						s[l - 1] = data.length * 8;
						let w = new Uint32Array(80), h = [1732584193, -271733879, -1732584194, 271733878, -1009589776];
						for (let i = 0; i < l; i += 16) {
							let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
							for (let j = 0; j < 80; j++) {
								w[j] = j < 16 ? s[i + j] : rol(w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16], 1);
								let f = j < 20 ? (b & c) | (~b & d) : j < 40 ? b ^ c ^ d : j < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
								let k = j < 20 ? 1518500249 : j < 40 ? 1859775393 : j < 60 ? -1894007588 : -899497514;
								let temp = (rol(a, 5) + f + e + k + w[j]) | 0;
								e = d; d = c; c = rol(b, 30); b = a; a = temp;
							}
							h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0; h[4] = (h[4] + e) | 0;
						}
						return h.map(x => ('00000000' + (x >>> 0).toString(16)).slice(-8)).join('');
					})(inputString);

					// 获取实际播放链接
					showLoading('正在获取实际播放链接...');

					const res2 = await fetch(fileUrl.pathname + '?expires=' + fileExpires + '&hash=' + filehash +
						'&download=' + encodeURIComponent('Iwara - ' + data.title + ' [' + data.id + '].' + data
							.file.mime.replace('video/', '')), {
						headers: {
							'X-Version': hashHex
						}
					});
					if (!res2.ok) {
						throw '获取播放资源失败！';
					}
					const data2 = await res2.json();
					const availableQualityValues = getAvailableQualityValues(data2);
					let resolvedQuality = quality;
					let resolvedVideoPath = getVideoUrlByQuality(data2, resolvedQuality);
					if (!resolvedVideoPath) {
						resolvedQuality = await promptQualityForUnavailableSelection(quality, availableQualityValues);
						if (!resolvedQuality) {
							hideLoading();
							return;
						}
						selectQuality.value = resolvedQuality;
						resolvedVideoPath = getVideoUrlByQuality(data2, resolvedQuality);
					}
					if (!resolvedVideoPath) {
						throw '当前视频暂无可用清晰度播放资源！';
					}
					showLoading('正在准备播放器...');
					if (playbackMode === 'auto') {
						const { playback } = await bootstrapReady;
						playbackMode = playback?.mode === 'direct' ? 'direct' : 'proxy';
					}
					currentVideoUrl = 'https:' + resolvedVideoPath;
					if (!isAllowedViewSourceUrl(currentVideoUrl)) {
						return swalAlert('播放链接不符合安全规则，已拦截！');
					}
					const finalUrl = buildPlaybackResourceUrl(currentVideoUrl);
					loadPlaybackVideo(finalUrl, getStartTimeForPlayback());

				} catch (err) {
					swalAlert('出现错误：' + err);
				} finally {
					hideLoading();
				}
			}

			function releasePlaybackVideo() {
				videoLoad?.abort();
				videoLoad = null;
				anime4k.close();
				videoElement.pause();
				const source = videoElement.querySelector('.videoSource');
				if (source.getAttribute('src')) {
					source.removeAttribute('src');
					videoElement.load();
				}
			}

			function loadPlaybackVideo(url, startTime) {
				videoLoad?.abort();
				anime4k.close();
				videoElement.pause();
				const load = videoLoad = new AbortController();
				const { signal } = load;
				const source = videoElement.querySelector('.videoSource');
				let errorShown = false;
				const handleVideoError = () => {
					if (signal.aborted || errorShown) return;
					errorShown = true;
					swal({
						title: '播放失败',
						text: '媒体无法加载，可能是服务器或网络故障，或者格式不被支持！是否重新请求视频？',
						buttons: {
							cancel: {
								text: "关闭",
								value: false,
								visible: true
							},
							confirm: {
								text: "重新请求",
								value: true
							}
						}
					}).then(req => {
						if (signal.aborted) return;
						videoElement.pause();
						if (req) {
							pendingStartTimeSec = startTime;
							playVideoById();
						}
					});
				};
				videoElement.addEventListener('error', handleVideoError, { signal });
				source.addEventListener('error', handleVideoError, { signal });
				if (startTime > 0) {
					videoElement.addEventListener('loadedmetadata', () => {
						videoElement.currentTime = Math.min(startTime, videoElement.duration || startTime);
					}, { once: true, signal });
				}
				setPresenceVisibility(false);
				iframeContainer.style.display = 'flex';
				source.src = url;
				videoElement.load();
				anime4k.open();
			}

			// 根据清晰度从播放列表中选取链接
			function getVideoUrlByQuality(list, quality) {
				const found = (Array.isArray(list) ? list : []).find(item => item && item.name === quality && item.src && item.src.view);
				return found ? found.src.view : '';
			}

			// 显示随机热门选择
			const RANDOM_HOT_CHOICE_COOKIE = 'iwara_random_hot_choice';

			function getCookieValue(name) {
				const prefix = encodeURIComponent(name) + '=';
				const item = document.cookie.split(';').map(part => part.trim()).find(part => part.startsWith(prefix));
				if (!item) return '';
				try {
					return decodeURIComponent(item.slice(prefix.length));
				} catch {
					return '';
				}
			}

			function rememberRandomHotChoice(choice) {
				const secure = location.protocol === 'https:' ? '; Secure' : '';
				document.cookie = encodeURIComponent(RANDOM_HOT_CHOICE_COOKIE) + '=' + encodeURIComponent(choice) + '; Path=/; SameSite=Lax' + secure;
			}

			function getRememberedRandomHotChoice() {
				const choice = getCookieValue(RANDOM_HOT_CHOICE_COOKIE);
				return choice === 'R18' || choice === 'General' ? choice : '';
			}

			function isAllowedViewSourceUrl(rawUrl) {
				try {
					const u = new URL(rawUrl);
					const protocol = String(u.protocol || '').toLowerCase();
					const host = String(u.hostname || '').toLowerCase();
					const pathname = String(u.pathname || '');
					const query = String(u.search || '');
					const protocolOk = protocol === 'http:' || protocol === 'https:';
					const hostOk = /^[a-z0-9-]+\\.iwara\\.tv$/i.test(host);
					const pathOk = pathname === '/view';
					const queryOk = query.length > 1;
					return protocolOk && hostOk && pathOk && queryOk;
				} catch {
					return false;
				}
			}

			let randomHotPending = false;

			async function playRandomHot(choice) {
				if (randomHotPending) return;
				randomHotPending = true;
				const siteHost = getCurrentSiteHost();
				const rating = choice === 'R18' ? 'ecchi' : 'general';
				const count = playerSettings.hotCount;
				const cacheKey = getSiteStoragePrefix() + 'trending_v2_' + rating + '_' + count;
				let ids;
				try {
					const cached = JSON.parse(localStorage.getItem(cacheKey));
					if (Array.isArray(cached?.ids) && cached.ids.length && Number.isFinite(cached.timestamp) && !isExpired(cached.timestamp)) ids = cached.ids;
				} catch (_) { }
				try {
					if (!ids) {
						showLoading('正在获取热门视频列表...');
						const list = new Set();
						let cacheable = true;
						for (let page = 0; page < Math.ceil(count / HOT_PAGE_SIZE); page++) {
							const params = new URLSearchParams({ rating, sort: 'trending', limit: HOT_PAGE_SIZE, page });
							let data;
							try {
								data = await fetchJson('/videos?' + params, { headers: { 'X-Site': siteHost } });
							} catch (error) {
								if (!list.size) throw error;
								cacheable = false;
								break;
							}
							const results = Array.isArray(data.results) ? data.results : [];
							for (const video of results) {
								if (typeof video?.id === 'string' && /^[0-9A-Za-z]{9,}$/.test(video.id)) list.add(video.id);
								if (list.size >= count) break;
							}
							if (results.length < HOT_PAGE_SIZE || list.size >= count) break;
						}
						ids = Array.from(list);
						if (cacheable && ids.length) {
							try { localStorage.setItem(cacheKey, JSON.stringify({ ids, timestamp: Date.now() })); } catch (_) { }
						}
					}
					if (siteHost !== getCurrentSiteHost()) return;
					if (ids.length) {
						setVideoInputValue(ids[getRandomInt(0, ids.length - 1)]);
						await playVideoById();
					} else {
						void swalAlert('当前没有可播放的热门视频。', 'info');
					}
				} catch (error) {
					void swalAlert('出现错误：' + error);
				} finally {
					randomHotPending = false;
					hideLoading();
				}
			}

			function showRandomHotPrompt() {
				const rememberedChoice = getRememberedRandomHotChoice();
				if (rememberedChoice) {
					playRandomHot(rememberedChoice);
					return;
				}

				const promptContent = document.createElement('div');
				promptContent.className = 'random-hot-prompt';

				const promptText = document.createElement('p');
				promptText.className = 'random-hot-prompt-text';
				promptText.textContent = '随机热门视频分为普通和 R18 内容，您要随机播放哪种内容？';
				promptContent.appendChild(promptText);

				const rememberLabel = document.createElement('label');
				rememberLabel.className = 'random-hot-remember';
				const rememberCheckbox = document.createElement('input');
				rememberCheckbox.type = 'checkbox';
				rememberCheckbox.checked = false;
				const rememberText = document.createElement('span');
				rememberText.textContent = '这次打开期间记住选择（下次点“随机热门”不再询问）';
				rememberLabel.append(rememberCheckbox, rememberText);
				promptContent.appendChild(rememberLabel);

				swal({
					content: promptContent,
					icon: 'info',
					buttons: {
						cancel: {
							text: "关闭",
							value: false,
							visible: true
						},
						r18: {
							text: "R18",
							value: 'R18'
						},
						general: {
							text: "普通",
							value: 'General'
						}
					}
				}).then(choice => {
					if (!choice) return;
					if (rememberCheckbox.checked) rememberRandomHotChoice(choice);
					playRandomHot(choice);
				});
			}

			// 打开收藏列表（使用 template 克隆，不再移除原 DOM）
			function openFavorites() {
				const data = loadAndUpgradeFavorites();
				const entries = Object.entries(data);
				const reversedEntries = entries.reverse();
				const reversedData = Object.fromEntries(reversedEntries);

				// 克隆模板内容
				const template = document.getElementById('saveVideosTemplate');
				const saveContainer = template.content.firstElementChild.cloneNode(true);

				const saveTableBody = saveContainer.querySelector('tbody');
				const pageSizeSelect = saveContainer.querySelector('#pageSizeSelect');
				const viewContentSelect = saveContainer.querySelector('#viewContentSelect');
				const firstPageBtn = saveContainer.querySelector('#firstPage');
				const prevPageBtn = saveContainer.querySelector('#prevPage');
				const nextPageBtn = saveContainer.querySelector('#nextPage');
				const lastPageBtn = saveContainer.querySelector('#lastPage');
				const pageInfo = saveContainer.querySelector('#pageInfo');
				const paginationControls = saveContainer.querySelector('#paginationControls');

				let currentPage = 1;
				let pageSize = 5;
				let totalPages = 1;
				let filteredDataArray = [];

				function getFilteredData() {
					const dataArray = Object.entries(reversedData);
					const filterValue = viewContentSelect ? viewContentSelect.value : 'all';
					if (filterValue === 'tv') {
						return dataArray.filter(([, item]) => normalizeSiteType(item && item.type) !== 'ai');
					} else if (filterValue === 'ai') {
						return dataArray.filter(([, item]) => normalizeSiteType(item && item.type) === 'ai');
					}
					return dataArray;
				}

				// 计算总页数
				function calculateTotalPages() {
					filteredDataArray = getFilteredData();
					const totalItems = filteredDataArray.length;
					totalPages = Math.ceil(totalItems / pageSize);
					if (totalPages === 0) totalPages = 1;
				}

				// 渲染当前页
				function renderCurrentPage() {
					saveTableBody.innerHTML = '';

					const startIndex = (currentPage - 1) * pageSize;
					const endIndex = Math.min(startIndex + pageSize, filteredDataArray.length);
					const cur = filteredDataArray.slice(startIndex, endIndex);

					cur.forEach(([id, item]) => {
						const tr = document.createElement('tr');
						const itemName = String(item && item.name || '');
						const itemType = normalizeSiteType(item && item.type);

						const td1 = document.createElement('td');
						td1.textContent = itemName + (itemType === 'ai' ? ' [AI]' : ' [TV]');
						td1.dataset.id = id;
						td1.dataset.type = itemType;

						const td2 = document.createElement('td');

						const btnPlay = document.createElement('button');
						btnPlay.textContent = '播放';
						btnPlay.className = 'btn-t-play';

						const btnDel = document.createElement('button');
						btnDel.textContent = '删除';
						btnDel.className = 'btn-t-del';

						td2.appendChild(btnPlay);
						td2.appendChild(btnDel);

						tr.appendChild(td1);
						tr.appendChild(td2);
						saveTableBody.appendChild(tr);

						// 点击播放
						btnPlay.onclick = () => {
							applySiteType(itemType);
							setVideoInputValue(id);
							window.swal.close();
							playVideoById();
						};

						// 点击删除
						btnDel.onclick = () => {
							if (confirm('确认删除 ' + itemName + ' 吗？')) {
								delete reversedData[id];
								const entries = Object.entries(reversedData);
								const reversedEntries = entries.reverse();
								const data = Object.fromEntries(reversedEntries);
								localStorage.setItem('save', JSON.stringify(data));
								calculateTotalPages();
								if (currentPage > totalPages) currentPage = totalPages;
								renderCurrentPage();
								updateControls();
							}
						};
					});

					// 空提示
					if (cur.length === 0) {
						const tr = document.createElement('tr');
						const td = document.createElement('td');
						td.colSpan = 2;
						td.textContent = '暂无收藏视频';
						td.style.textAlign = 'center';
						td.style.color = '#999';
						tr.appendChild(td);
						saveTableBody.appendChild(tr);
					}
				}

				// 更新分页控件
				function updateControls() {
					pageInfo.textContent = '第 ' + currentPage + ' 页 / 共 ' + totalPages + ' 页';

					firstPageBtn.disabled = currentPage === 1;
					prevPageBtn.disabled = currentPage === 1;
					nextPageBtn.disabled = currentPage === totalPages;
					lastPageBtn.disabled = currentPage === totalPages;

					const hasAnyData = Object.keys(reversedData).length > 0;
					paginationControls.style.display = hasAnyData ? 'block' : 'none';
					
					const pageNavPanel = paginationControls.querySelector('div:last-child');
					if (pageNavPanel) {
						pageNavPanel.style.display = totalPages > 1 ? 'flex' : 'none';
					}
				}

				// 分页按钮
				firstPageBtn.onclick = () => {
					currentPage = 1;
					renderCurrentPage();
					updateControls();
				};

				prevPageBtn.onclick = () => {
					if (currentPage > 1) currentPage--;
					renderCurrentPage();
					updateControls();
				};

				nextPageBtn.onclick = () => {
					if (currentPage < totalPages) currentPage++;
					renderCurrentPage();
					updateControls();
				};

				lastPageBtn.onclick = () => {
					currentPage = totalPages;
					renderCurrentPage();
					updateControls();
				};

				// 每页数量改变
				pageSizeSelect.onchange = () => {
					pageSize = parseInt(pageSizeSelect.value);
					currentPage = 1;
					calculateTotalPages();
					renderCurrentPage();
					updateControls();
				};

				// 点击行复制链接
				saveTableBody.addEventListener('click', e => {
					const tr = e.target.closest('tr');
					if (tr && !e.target.matches('button')) {
						const td = tr.querySelector('td');
						if (td && td.dataset.id) {
							const host = getSiteHostByType(td.dataset.type);
							copyLinkToClipboard('https://' + host + '/video/' + td.dataset.id);
						}
					}
				});

				if (viewContentSelect) {
					viewContentSelect.onchange = () => {
						currentPage = 1;
						calculateTotalPages();
						renderCurrentPage();
						updateControls();
						
						const titleMap = {
							all: '我的收藏（全部）',
							tv: '我的收藏（仅TV）',
							ai: '我的收藏（仅AI）'
						};
						const titleText = titleMap[viewContentSelect.value] || '我的收藏（全部）';
						const titleEl = document.querySelector('.swal-title');
						if (titleEl) titleEl.textContent = titleText;
					};
				}

				// 初始化
				calculateTotalPages();
				renderCurrentPage();
				updateControls();

				// SweetAlert 弹窗
				swal({
					title: '我的收藏（全部）',
					content: saveContainer,
					buttons: {
						clear: {
							text: "清空收藏",
							value: 'clear'
						},
						export: {
							text: "导出收藏",
							value: 'export'
						},
						import: {
							text: "导入收藏",
							value: 'import'
						},
						close: {
							text: "关闭",
							value: null
						}
					}
				}).then(act => {
					if (act === 'clear') {
						swal({
							title: '提示',
							text: '清空收藏不可恢复，是否确认？',
							icon: 'warning',
							buttons: ['取消', '清空']
						}).then(ok => {
							if (ok) {
								localStorage.removeItem('save');
								openFavorites();
							}
						});
					} else if (act === 'export') {
						exportFavorites();
					} else if (act === 'import') {
						importFavorites().then(() => openFavorites());
					}
				});
			}

			// 检查 JWT Token 是否有效（仅本地解析，不验证签名）
			function isJwtValid(token) {
				try {
					if (typeof token !== 'string' || token.trim() === '') {
						return false; // 空或非字符串
					}

					const parts = token.split('.');
					if (parts.length !== 3) {
						return false; // JWT 必须由三部分组成
					}

					// 解码 payload（Base64URL 转换）
					const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));

					// 检查 exp（过期时间，单位秒）
					if (!payload.exp || typeof payload.exp !== 'number') {
						return false; // 没有过期时间
					}

					const now = Math.floor(Date.now() / 1000); // 当前时间（秒）
					return payload.exp > now; // true 表示未过期
				} catch (err) {
					console.error('Token 解析失败:', err);
					return false;
				}
			}

			// 页面访问时自动检查本地 Token 是否过期
			function checkStoredTokenStatusOnLoad() {
				const token = localStorage.getItem('token');
				if (!token) return false;

				if (!isJwtValid(token)) {
					localStorage.removeItem('token');
					swal({
						title: '令牌已失效',
						text: '检测到你之前保存的 Iwara 令牌已过期或无效，已自动清除，请重新填写令牌！',
						icon: 'warning',
						button: '知道了'
					});
					return false;
				}

				return true;
			}

			// 使用 /bootstrap 的只读状态，首页不额外触发 /token-status 登录检查。
			function checkBackendTokenStatusOnLoad(hasValidLocalToken, { status, retryAfterSeconds, message, failureReason }) {
				const nextCheckKey = 'backendTokenStatusNextCheckAt';
				if (status === 'valid' || status === 'pending') {
					localStorage.removeItem(nextCheckKey);
					return;
				}
				const now = Date.now();
				if (Number(localStorage.getItem(nextCheckKey)) > now) return;
				if (retryAfterSeconds > 0) {
					localStorage.setItem(nextCheckKey, String(now + retryAfterSeconds * 1000));
				}
				if (hasValidLocalToken || status === 'not_configured') return;
				if (status === 'login_failed' && !['credentials_rejected', 'invalid_response'].includes(failureReason)) return;

				const showStatusWarning = (retryCount = 0) => {
					if (document.querySelector('.swal-overlay--show-modal')) {
						if (retryCount < 20) setTimeout(() => showStatusWarning(retryCount + 1), 500);
						return;
					}
					const loginIssue = status === 'login_failed' || status === 'login_misconfigured';
					const loginTitle = status === 'login_misconfigured'
						? '自动登录配置不完整'
						: (failureReason === 'credentials_rejected' ? '自动登录凭据被拒绝' : '自动登录接口异常');
					swal({
						title: loginIssue ? loginTitle : '令牌已失效',
						text: message || (loginIssue ? '请站点管理员检查 Iwara 自动登录状态！' : '后端设置的token已过期！'),
						icon: 'warning',
						button: '知道了'
					});
				};
				showStatusWarning();
			}

			// 保存Token
			function saveToken() {
				swal({
					"title": "令牌获取方法",
					"text": "有些视频需要登录令牌才能观看！在PC端访问Iwara官网，再按键盘上面的“F12”，在弹出的窗口中选择“控制台”，然后输入“localStorage.getItem('token')”（去掉双引号）后按回车，把输出的内容复制到下方点击确定即可！",
					content: "input",
					button: "确定"
				})
					.then((value) => {

						if (isJwtValid(value)) {
							localStorage.setItem('token', value);
							swal({
								text: "令牌填写成功！",
								icon: "success",
								button: "确定"
							});
						} else {
							swal({
								text: "令牌格式有误或已过期！",
								icon: "error",
								button: "确定"
							});
						}

					});
			}

			// 导出收藏
			function exportFavorites() {
				const data = JSON.stringify(loadAndUpgradeFavorites());
				if (data && data !== '{}') {
					const blob = new Blob([data], {
						type: 'application/json'
					});
					const url = URL.createObjectURL(blob);
					const a = document.createElement('a');
					a.href = url;
					a.download = 'Iwara收藏视频.json';
					document.body.appendChild(a);
					a.click();
					document.body.removeChild(a);
					URL.revokeObjectURL(url);
				}
			}

			// 导入收藏（返回Promise）
			function importFavorites() {
				return new Promise((resolve) => {
					const input = document.createElement('input');
					input.type = 'file';
					input.accept = 'application/json';
					input.style.display = 'none';
					document.body.appendChild(input);

					input.addEventListener('change', () => {
						if (!input.files[0]) {
							resolve();
							return;
						}

						const reader = new FileReader();
						reader.readAsText(input.files[0]);
						reader.onload = () => {
							let parsedImported;
							try {
								parsedImported = JSON.parse(String(reader.result || '{}'));
							} catch {
								swal({
									text: 'JSON 格式错误，导入失败！',
									icon: 'error'
								});
								resolve();
								return;
							}
							const imported = JSON.stringify(normalizeFavoritesData(parsedImported));
							if (localStorage.getItem('save')) {
								swal({
									text: '已有收藏内容，导入将覆盖旧数据，是否继续？',
									icon: 'warning',
									buttons: {
										cancel: '取消',
										ok: '确定'
									}
								}).then(ok => {
									if (ok) {
										localStorage.setItem('save', imported);
										loadAndUpgradeFavorites();
									}
									resolve();
								});
							} else {
								localStorage.setItem('save', imported);
								loadAndUpgradeFavorites();
								resolve();
							}
						};

						reader.onerror = () => {
							swal({
								text: '文件读取失败！',
								icon: 'error'
							});
							resolve();
						};
					}, {
						once: true
					});

					input.click();
					// 如果用户取消选择文件，也需要resolve
					input.addEventListener('cancel', () => {
						setTimeout(resolve, 100);
					}, {
						once: true
					});
				});
			}

			// 复制链接到剪切板
			async function copyLinkToClipboard(url = null) {
				try {
					const link = url || (() => {
						const u = new URL(location.origin);
						u.searchParams.set('id', inputVideo.value.trim() || 'Hvfo6PVnB9mnsD');
						u.searchParams.set('quality', selectQuality.value);
						u.searchParams.set('type', getCurrentSiteType());
						return u.href;
					})();
					await navigator.clipboard.writeText(link);
					swal("链接已复制到剪切板！", {
						icon: "success",
						buttons: false,
						timer: 2000
					});
				} catch (err) {
					swal({
						text: '复制失败：' + err,
						icon: 'error',
						button: '关闭'
					});
				}
			}

			// 判断时间是否超过一天
			async function copyMomentLinkToClipboard() {
				const id = (currentPlayId || inputVideo.value.trim() || 'Hvfo6PVnB9mnsD').trim();
				const t = await getCurrentPlaybackTimeSec();
				const u = new URL(location.origin + location.pathname);
				u.searchParams.set('id', id);
				u.searchParams.set('quality', selectQuality.value);
				u.searchParams.set('type', getCurrentSiteType());
				u.searchParams.set('t', String(t));
				return copyLinkToClipboard(u.href);
			}

			function isExpired(timestamp) {
				return Date.now() - timestamp > 24 * 60 * 60 * 1000;
			}

			// 获取 [min, max] 区间随机整数
			const getRandomInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

		})();

		/* 界面增强：明暗主题切换（独立于业务脚本，仅操作 <html data-theme>） */
		(() => {
			const root = document.documentElement;
			const KEY = 'ui_theme_v1';
			const btn = document.getElementById('themeToggle');
			const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
			const effective = () => root.getAttribute('data-theme') || (mq && mq.matches ? 'dark' : 'light');
			const syncMeta = () => {
				const m = document.querySelector('meta[name="theme-color"]');
				if (m) m.setAttribute('content', effective() === 'dark' ? '#0e1220' : '#f1f3f9');
			};
			if (btn) {
				btn.addEventListener('click', () => {
					const next = effective() === 'dark' ? 'light' : 'dark';
					root.setAttribute('data-theme', next);
					try { localStorage.setItem(KEY, next); } catch (_) { }
					syncMeta();
				});
				// 业务脚本里有全局 Enter 监听（会触发播放），键盘操作主题按钮时不让事件冒泡过去
				btn.addEventListener('keypress', e => e.stopPropagation());
			}
			if (mq && mq.addEventListener) mq.addEventListener('change', syncMeta);
			syncMeta();
		})();

		/* 界面增强：收藏列表在视频名前加 TV / AI 标签（只读取行上已有的 data-type，不改业务脚本） */
		(() => {
			const decorate = () => {
				document.querySelectorAll('#data-table td[data-type]').forEach(td => {
					if (td.querySelector('.fav-tag')) return;
					const type = td.getAttribute('data-type') === 'ai' ? 'ai' : 'tv';
					const tag = document.createElement('span');
					tag.className = 'fav-tag fav-tag-' + type;
					tag.textContent = type === 'ai' ? 'AI' : 'TV';
					td.insertBefore(tag, td.firstChild);
					// 名称末尾的 " [TV]" / " [AI]" 与标签重复：包进 span 并默认隐藏（不用正则，避免模板字符串转义问题）
					const txt = td.lastChild;
					if (txt && txt.nodeType === 3) {
						const v = txt.nodeValue;
						const i = Math.max(v.lastIndexOf(' [TV]'), v.lastIndexOf(' [AI]'));
						if (i > 0 && i === v.length - 5) {
							txt.nodeValue = v.slice(0, i);
							const sfx = document.createElement('span');
							sfx.className = 'fav-suffix';
							sfx.textContent = v.slice(i);
							td.appendChild(sfx);
						}
					}
				});
			};
			new MutationObserver(decorate).observe(document.body, { childList: true, subtree: true });
		})();
`;

const PAGE_ASSETS = {
	player: { extension: 'js', type: 'text/javascript; charset=utf-8', body: PLAYER_CLIENT },
	sweetalert: { extension: 'js', type: 'text/javascript; charset=utf-8', body: SWEETALERT_CLIENT },
	anime4k: { extension: 'js', type: 'text/javascript; charset=utf-8', body: ANIME4K_CLIENT },
	style: { extension: 'css', type: 'text/css; charset=utf-8', body: PAGE_STYLE },
	favicon: {
		extension: 'png',
		type: 'image/png',
		body: Uint8Array.from(atob(FAVICON_BASE64), char => char.charCodeAt(0))
	}
};

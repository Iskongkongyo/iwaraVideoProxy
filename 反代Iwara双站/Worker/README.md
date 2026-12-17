# Iwara Worker Dual — Cloudflare Workers 双站反代

在原有 Iwara Worker 版本上增加 `iwara.ai` 支持，同时保留 `iwara.tv`。支持两种部署方式：

1. **单 Worker + 两个代理域名**：通过请求进入 Worker 时的 hostname 选择主站或 AI 站；
2. **分别部署两个 Worker**：使用 `SITE_DOMAIN` 分别选择 `iwara.tv` 或 `iwara.ai`。

主站与 AI 站共用的 `api.iwara.tv`、`i.iwara.tv`、视频文件域名等仍通过 `/p/<host>/...` 代理。

## Anime4K 实时渲染

主站和 AI 站的视频页默认开启 4K。点击播放器清晰度左侧的 **4K** 按钮可以切换，浏览器按站点保存选择。首帧渲染成功后会显示输入和输出分辨率。设备不支持 WebGL2 或无法读取画面时，播放器继续显示原画。

渲染模块内嵌在 `worker.js` 中，按需从 `/_iwara-proxy/anime4k.js` 加载。使用路径白名单时请允许该路径。要关闭整个部署的 4K 功能，在控制台或 Wrangler 的 `[vars]` 中设置 `ANIME4K = "0"` 并重新部署。可在 `/_iwara-proxy/version` 查看 `anime4k` 的生效值。

## 方式 A：一个 Worker 同时反代两个站点（推荐）

将两个代理域名/路由都指向同一个 Worker，例如：

- `tv-proxy.example.com` → `www.iwara.tv`
- `ai-proxy.example.com` → `www.iwara.ai`

在 Worker → **Settings → Variables and Secrets → Variables** 添加：

| 变量 | 值 |
| --- | --- |
| `SITE_HOST_MAP` | `tv-proxy.example.com=www.iwara.tv,ai-proxy.example.com=www.iwara.ai` |

把示例中的代理域名替换为你自己的两个域名。Worker 会按请求进入时的 hostname 选择上游站点，不需要在 URL 路径里增加 `/ai` 前缀。

如果请求来自未配置映射的域名，则回退到 `UPSTREAM_SITE` / `SITE_DOMAIN` 默认值。

## 方式 B：分别部署两个 Worker

主站 Worker 使用默认配置即可：

| 变量 | 值 |
| --- | --- |
| `SITE_DOMAIN` | `iwara.tv`（可省略，默认值） |

AI 站 Worker 添加：

| 变量 | 值 |
| --- | --- |
| `SITE_DOMAIN` | `iwara.ai` |

也可以通过 `UPSTREAM_SITE=www.iwara.ai` 选择 AI 站。AI 模式会自动同时放行 `*.iwara.ai` 和 `*.iwara.tv`，其中 API、图片和视频后端仍然可以使用 `.iwara.tv` 域名。

> 单个代理 hostname 的根路径一次只能对应一个默认上游站点。若希望同一个 Worker 同时提供两个不同首页，需要使用两个代理 hostname 并配置 `SITE_HOST_MAP`，或分别部署两个 Worker。

## 双站兼容处理

- URL 重写同时识别 `iwara.tv` 与 `iwara.ai` 域名家族。
- 两个站点的根域名和 `www` 域名都会映射到当前代理域名。
- `api.iwara.tv`、`i.iwara.tv`、`files*.iwara.tv` 等共享后端仍通过 `/p/<host>/...` 转发。
- 转发浏览器的 `X-Site` 请求头时，会将它改写为实际站点上游主机名（例如 `www.iwara.ai`），避免上游把 AI 站请求识别成主站请求。
- `Origin`、`Referer`、重定向地址和 JSON 中的视频/图片绝对 URL 会根据当前入口站点正确处理。
- 新增 `service.iwara.ai` 广告域拦截。
- 视频、图片二进制流保留 Range / 206。需要改写的文本收到分段响应时，会尝试重新请求完整正文。
- 通过 `EXTRA_HOSTS` 等规则放行的第三方只会收到公开请求头。图片、视频等资源可以直接加载，HTML、JS、CSS 等类型以附件返回。显式配置的默认回源 `UPSTREAM_SITE` 属于可信站点。

## 登录与 Cloudflare 1015 限流

主站代理在登录页提交账号密码时，上游 `api.iwara.tv/user/login` 曾经常返回：

```text
429 Too Many Requests
error code: 1015
```

原因不是账号密码，也不只是「Worker 共用出口 IP」：

1. `1015` 是 Cloudflare 的限流错误，由 `api.iwara.tv` 所在区域在请求到达 Iwara 应用之前返回。
2. 这条限流按**请求来源头**分桶：同一个 Worker、同一个 LAX 节点，`X-Site` / `Origin` / `Referer` 指向 `www.iwara.ai` 时可以直接到达 Iwara 后端（返回 `errors.invalidLogin`）；指向 `www.iwara.tv` 时则几乎长期处于 1015（约 600 秒封禁）。
3. 实测**只改 `X-Site` 不够**：`Origin` / `Referer` 仍是主站值时会继续 1015，说明分桶键至少包含 `Origin` 或 `Referer`。
4. Worker 跨 zone 子请求的 `CF-Connecting-IP` 固定为 `2a06:98c0:3600::103`（Cloudflare 的既定行为），主站桶被全网 Worker 共用，基本长期是满的；AI 站用的人少，桶是空的。
5. Iwara 官方说明 **iwara.tv 与 iwara.ai 共用同一个账号**，Token 也通用。

因此 Worker 现在**默认只在登录请求中移除 `Origin` / `Referer`**（`X-Site` 等其它头原样，其它请求完全不动）：实测这样就能穿过 Cloudflare 到达 Iwara 后端，不需要再伪装 AI 站，也不需要配置任何变量。

代理层另外做了三件事，避免「点了登录没反应」：

- API 请求的错误响应统一转成 JSON（含 `message`、`code`、`upstreamStatus`、`retryAfter`），前端不会再因为对纯文本调用 `res.json()` 而抛出 `SyntaxError`，并能正常显示内置错误文案。
- 登录被限流后进入冷却，优先使用上游的 `Retry-After`，支持秒数和 HTTP 日期。上游未提供有效值时默认等待 30 秒，可通过 `LOGIN_COOLDOWN` 调整。
- 注入的前端补丁会在登录按钮右侧放置「Token 登录」按钮，并在登录遇到 429/403/5xx 时弹出顶部提示。

### 可用的登录方式

| 方式 | 说明 |
| --- | --- |
| 账号密码登录（默认） | 登录请求自动移除 `Origin` / `Referer` 回源，通常可直接登录。打开 `/_iwara-proxy/login` 点「检测登录通道」，返回「已到达 Iwara 后端」即可。 |
| 导入 Token（兜底） | 在登录页点击登录按钮右侧的 **「Token 登录」**（或打开 `https://你的代理域名/_iwara-proxy/login`），按提示在官方站执行 `localStorage.getItem("token")`，粘贴保存后返回首页。保存时 Token 写入当前代理域名的 localStorage。后续认证请求经 Worker 转发到可信上游。 |
| Node.js 版登录 | Node 版用系统 `curl` 模拟浏览器 TLS 指纹、使用本机或自建出口 IP，不依赖上述分桶。 |

> 移除只对 `www.iwara.tv` 入口默认开启；AI 站入口保持原样。可用 `LOGIN_STRIP_HEADERS=none` 关闭，或用 `LOGIN_SPOOF_HEADERS=all` 改回「借 AI 站配额」。

### 自检与定位

- `/_iwara-proxy/version`：返回当前部署版本与生效的登录配置（JSON），用来确认变量有没有生效。
- 本地登录页页底会显示 `Worker vX.Y.Z · 当前登录策略`。
- 「检测登录通道」用假凭据探测：返回「已到达 Iwara 后端」说明 CF 层已经通了。

还想确认到底是 `Origin` 还是 `Referer` 的话：

| 组合 | 变量 | 说明 |
| --- | --- | --- |
| 只移除 Origin | `LOGIN_STRIP_HEADERS=origin` | 通过 ⇒ `Origin` 是分桶键；仍 1015 ⇒ `Referer` 是分桶键 |
| 只移除 Referer | `LOGIN_STRIP_HEADERS=referer` | 通过 ⇒ `Referer` 是分桶键；仍 1015 ⇒ `Origin` 是分桶键 |
| 两个都移除（默认） | `LOGIN_STRIP_HEADERS=origin,referer` | 已验证可到达后端 |
| 借 AI 站配额 | `LOGIN_SPOOF_HEADERS=all` | 备用方案；两站账号/Token 通用 |

> 每次撞到 1015 会封约 600 秒；单头测试建议在封禁解除后做，否则剩下的主站头可能还在封禁期，结果会被干扰。
> 如果两个单头测试都仍 1015、但两个一起移除可用，说明规则是「二者任一为主站就限流」（OR），保持默认即可。

## 登录后出现 Iwara「Crash」页

如果登录后看到 Iwara 官方的崩溃页：

```text
Crash
Something went horribly wrong and it's not your fault.
Error: [@formatjs/intl] An `id` must be provided to format a message...
```

这是上游前端的 bug：某个组件在渲染 `<FormattedMessage>` 时传入了空 `id`（`react-intl` 对空 id 直接抛断言），错误边界随即接管整棵 React 树。三套语言包（en 705 / ja 707 / zh 705 条）已核对，key 完全对齐，所以不是缺翻译，而是代码里某条文案描述符为空。

代理层默认会做一层兜底：在 JS 响应里把这一条断言改成「返回空字符串」，页面不再整页 Crash，缺失的文案位置显示为空。触发时浏览器控制台会打印一次：

```text
[iwara-proxy] formatMessage without id @ /path { ... }
```

把这条日志里的对象发出来，就能定位是哪个组件的文案少了 id。需要恢复上游原始行为时，把 `FIX_FORMATJS_CRASH` 设为 `0`。

> 从 1.5.1 或更早的版本升级后，用 `Ctrl+Shift+R` 强制刷新一次，清掉浏览器里已有的长缓存。新版对改写后的 HTML、JS、CSS 和 JSON 返回 `Cache-Control: no-store`。

## 部署

### Cloudflare Dashboard

1. 进入 **Workers & Pages**，创建 Worker。
2. 将 `worker.js` 全部复制到在线编辑器并 Deploy。
3. 按上面的方式配置环境变量。
4. 在 Worker 的 **Settings → Domains & Routes** 中配置代理域名或路由。
5. 若使用方式 A，确保两个代理 hostname 都指向同一个 Worker。

### Wrangler

```bash
npm test
npx wrangler deploy
```

修改 `wrangler.toml` 中的名称，并按需配置 `[vars]`。也可以在 Dashboard 中设置变量。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SITE_HOST_MAP` | 空 | 代理入口 hostname 到上游站点的映射，格式 `proxy-tv.example.com=www.iwara.tv,proxy-ai.example.com=www.iwara.ai` |
| `SITE_DOMAIN` | `iwara.tv` | 默认站点域名；可设为 `iwara.ai` |
| `UPSTREAM_SITE` | `www.<SITE_DOMAIN>` | 默认回源主机；`SITE_HOST_MAP` 匹配成功时优先使用映射值 |
| `EXTRA_HOSTS` | 空 | 额外允许反代的主机，逗号分隔 |
| `BLOCK_HOSTS` | 空 | 追加拦截的主机，逗号分隔 |
| `NO_AD_BLOCK` | `0` | 设为 `1` 关闭广告域名拦截和广告容器隐藏 |
| `ANIME4K` | `1` | 设为 `0` 关闭 4K 功能并隐藏按钮 |
| `ALLOW_ANY_HOST` | `0` | 设为 `1` 允许任意目标主机；不建议开启，会变成开放代理 |
| `LOGIN_COOLDOWN` | `30` | 登录被上游限流后的冷却秒数；`0` 关闭冷却 |
| `LOGIN_SPOOF_SITE` | `www.iwara.ai`（仅在开启借道时） | 登录请求借用的站点身份；设为 `none` / `0` / `off` 关闭 |
| `LOGIN_SPOOF_HEADERS` | 空（不借道） | 登录借道时改写哪些头：`all` / 逗号列表（`x-site,origin,referer` 任选）；空或 `none` 关闭 |
| `LOGIN_STRIP_HEADERS` | `origin,referer`（仅主站入口） | 登录请求移除哪些头：`origin` / `referer` / `origin,referer`；`all` 等同两者，`none` 关闭 |
| `FIX_FORMATJS_CRASH` | `1` | 兜底上游 react-intl 空 id 断言导致的整页 Crash；`0` 关闭 |
| `DEBUG` | `0` | 设为 `1` 输出调试日志 |

## 关于 Cloudflare 人机验证

此版本仍使用 Workers 原生 `fetch()` 访问上游，不使用 curl 或自定义 TLS 指纹。双站改造不会改变上游连接方式；如果当前单站 Worker 已经能正常访问，新增 AI 站也应先按相同方式实测，但不能保证 Iwara 永远不会返回 Cloudflare Challenge。

API 请求（`api.*`）收到带 `cf-mitigated: challenge` 的验证页时，代理返回 `503` JSON（`code: upstream_blocked`）。页面导航会保留验证页。普通非 JSON 错误保留上游状态码。Cloudflare 1015 的纯文本标记和 JSON `error_code` 都会转换为 `429`（`code: rate_limited`）。

## 测试

```bash
npm test
```

测试覆盖双站路由、URL 和请求头改写、广告拦截、API 错误转换、登录冷却、第三方凭据隔离、改写缓存、Range 透传、FormatJS 修复和浏览器补丁。部署前可用 `wrangler dev` 启动本地 workerd，访问 `/_iwara-proxy/version` 检查入口。

仅供个人学习研究使用，请遵守目标网站的服务条款，不要用于公开镜像或未经授权的分发。

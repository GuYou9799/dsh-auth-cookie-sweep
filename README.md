# dsh-auth-cookie-sweep

[![npm version](https://img.shields.io/npm/v/dsh-auth-cookie-sweep.svg)](https://www.npmjs.com/package/dsh-auth-cookie-sweep)
[![CI](https://github.com/GuYou9799/dsh-auth-cookie-sweep/actions/workflows/test.yml/badge.svg)](https://github.com/GuYou9799/dsh-auth-cookie-sweep/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[简体中文](#简体中文simplified-chinese) · [English](#english)

---

## 简体中文（Simplified Chinese）

一个用于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的宿主端小插件：
阻止 `dsh-auth-*` 浏览器会话 cookie 每次启动都多存一条，直到 `Cookie` 请求头越过 Node 的
16 KiB 上限、所有请求被 `431 Request Header Fields Too Large` 拒绝（有时表现为 `401`）的问题。

它修复的现象：启动几十次之后 DSH 再也打不开，网页提示 `Web authentication failed` /
`dsh web authentication required`，重启、重装、删会话都没有用。

- 不需要改 app.asar，不需要重新打包 Electron
- 没有存储、没有前端 bundle、不联网
- 与 DSH `0.3.0-rc.4` 的保留策略一致：默认保留最新 16 条其它 authority 的 cookie，只回收已被取代（superseded）的 `dsh-auth-*`
- DSH 升级后依然有效（只依赖公开的 `webServer` 服务）
- 已经卡死在 `431` 的 profile 也能救回来：放宽请求头额度，在同一次启动里清完旧 cookie
- 测试套件零依赖

### cookie 为什么会累积

| 组件 | 行为 |
| --- | --- |
| `@deepseek-ai/dsh-desktop-host` | 用 `--port 0` 启动 Host（`lib/index.js`，参数 `["--no-open","--host","127.0.0.1","--port","0"]`），**每次启动端口都不同** |
| `@deepseek-ai/dsh-client-connection` | 浏览器 cookie 的**名字**是 `dsh-auth-` + `sha256(authority)`（`lib/index.js` 的 `cookieName()`），签名载荷同样绑定这个 authority（`authorizeIndex()` 在 `303` 换取时下发 `Set-Cookie`） |
| 浏览器 | cookie **不按端口隔离**：`127.0.0.1:41000` 与 `127.0.0.1:54326` 共用一个 jar，每次请求都会全部发送 |
| 有效期 | 30 天（`cookieMaxAgeDays`），且没有登出流程会删除旧 cookie |

于是每次启动都为新 authority 生成一条 cookie，jar 只增不减，`Cookie` 头每次启动大约增长
200 字节。到第 72 次左右跨过 16 KiB，Node 的 HTTP 解析器会在任何 handler（包括 DSH 自己的）
运行之前就拒绝请求。这就是故障会「永久」且删会话也无效的原因。

### 插件做了什么

它挂在 **Host 进程**里，分两步：先放宽请求头的额度，让「已经中毒」的 jar 能进得来人，再在这一次
响应里把旧 cookie 全部清掉。

**1. 救援额度。** Node 在解析阶段就按默认 16 KiB 拒绝请求，此时任何 JavaScript（Host 自己的 handler
和插件）都还没运行。插件在 `webServer` 已监听之后（`inject` 保证的顺序）把
`server.maxHeaderSize` 提到 128 KiB，于是那条原本会被 `431` 拒绝的启动请求能抵达 Host。

**2. 响应侧清理。** 包装响应路径上最后一处还能动手的地方：`ServerResponse.writeHead`。
对每个进来的请求它

1. 读取 `Cookie` 头与请求的 authority（HTTP 为 `host[:port]`，HTTPS 为
   `scheme://host[:port]`，与 Host 的归一化方式一致）；
2. 找出属于**其它 authority**（即旧启动）、且官方也会判定为 *superseded* 的 `dsh-auth-*`：
   名字必须是 `dsh-auth-` 加 43 位 base64url（DSH 生成 cookie 的格式），并且不在「最新 16 条其它
   authority」的保留集合里（按 cookie 载荷声称的 `issuedAt` 排序，只用于排序，不验签）；
3. 当被取代的 cookie 数量达到阈值时，在 Host 本来要写的响应之外追加
   `Set-Cookie: <name>=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict`。

浏览器收到响应后删除这些 cookie，请求头不再增长。当前这次启动自己的 cookie 永远不会被动，
Host 的 `303` 换取响应也依旧会在同一条响应里下发新 cookie：

```http
HTTP/1.1 303 See Other
location: ./
set-cookie: dsh-auth-yLH9IP…=v1.eyJ2ZXJzaW9uIjox…; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict
set-cookie: dsh-auth-fkJh9Q9…=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict
set-cookie: dsh-auth-Cv1vmX3…=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict
```

#### 并发保护与保留策略

DSH `0.3.0-rc.4` 起，官方（`dsh-host-authentication-token`）在启动 `?token=` 换取响应里自己做过期：
把 `Cookie` 头里其它 authority 的生成名 cookie 按声称的 `issuedAt` 排序，保留最新 **16** 条
（`RETAINED_OTHER_COOKIES = 16`），其余（`supersededCookieNames()`）下发 `Max-Age=0`。这样并发标签页
或另一端口上正在运行的实例不会掉线。

插件在每一个响应上套用**同一条保留规则**：`retainOtherCookies` 默认 **16**，当前这次启动自己的 cookie
以及最新 16 条外来 cookie 永远不动，只回收排在它们之后的。在此之上还有自己的阈值，被取代的条数达到
以下任一条件才清理：

- 被取代的外来 cookie 数量 ≥ `minStaleCookies`（默认 **3**），或
- 整个 `Cookie` 头已经达到/超过 `maxCookieHeaderBytes`（默认 **4096** 字节）。

所以稳态 jar 是当前 1 条 + 最新的 16 条外来（最多再带 `minStaleCookies - 1` = 2 条待回收的 = 19 条），
不会再无限增长；多开几个实例只是占用保留名额。把 `retainOtherCookies` 设为 `0` 可以回到「除当前外全部回收」。

### 体检页：随时看 jar 有多满（0.3.0 起）

插件在**同一个 Host、同一个 origin**上开了一页只读体检：

```
http://127.0.0.1:<本次端口>/auth-cookie-sweep
```

和 DSH 本身一样需要登录 cookie，未认证时返回 Host 的 `401`。页面直接来自 Host 收到的请求，
**不读取浏览器 cookie 数据库**，所以 DSH 运行时也能看、任何平台都能用，也不会被文件锁挡住。
它显示：

- 当前请求头占用 / 额度（含进度条）、`dsh-auth-*` 占了多少字节；
- 当前 cookie 条数、历史峰值、单条平均大小，以及**按当前速度还能启动多少次**；
- 最近见到的各个 `authority`（端口）及其 cookie 数；
- 一个「立即清理旧 Cookie（保留当前会话）」按钮：POST 到 `auth-cookie-sweep/repair`，
  按同一保留规则清掉已被取代的会话 cookie 后 `303` 回到应用（`retainOtherCookies: 0` 才会清掉全部外来 cookie）。

机器可读版本在同一 origin 的 `/auth-cookie-sweep/health.json`，适合脚本或监控：

```bash
curl -s -b "dsh-auth-……=……" http://127.0.0.1:<端口>/auth-cookie-sweep/health.json
```

```json
{
  "plugin": "dsh-auth-cookie-sweep",
  "verdict": "healthy",
  "headerBudget": 131072,
  "current": { "cookies": 1, "headerBytes": 214 },
  "launchesRemaining": 595
}
```

`verdict` 为 `healthy` / `nearly-full`（< 10 次）/ `locked-out-or-close`（已满）/ `unknown`
（还没有观测到请求）。不想暴露这一页就在配置里写 `health: false`。

### 安装

本插件就是普通的 profile bundle（`dsh.bundle.patch` → `cordis.patch.yml` → 一行 `insert`）。

```bash
# 从 npm / git 安装
dsh plugin --profile web add dsh-auth-cookie-sweep
# 或者在克隆下来的目录里
dsh plugin --profile web add file:/插件的绝对路径/dsh-auth-cookie-sweep
```

`dsh plugin add` 只添加依赖，随后还需把包名加进 `~/.dsh/profiles/<profile>/package.json` 的
`dsh.profile.bundles`（如果你的插件管理器会自动维护则不用手工加）：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-auth-cookie-sweep"]
    }
  }
}
```

不启动也能校验组合结果：

```bash
dsh --profile web --dump-config | grep -A2 auth-cookie-sweep
# # == dsh-auth-cookie-sweep
# - id: dsh-auth-cookie-sweep
#   name: dsh-auth-cookie-sweep
```

**桌面版：** `desktop` profile 由 Electron 应用管理（CLI 会拒绝 `dsh --profile desktop`）。
请通过应用内的插件管理器 / 插件市场安装，或自行把依赖与 bundle 条目加到
`~/.dsh/profiles/desktop/package.json` 后重启 DSH。

#### 已经打不开了怎么办（431 / `Web authentication failed`）

**0.2.0 起不用再手工清，0.4.0 起没有「太大就救不回来」的上限，1.0.0 起连上限常数也去掉了。**
（桌面版如果已经能升级到 `0.2.2-rc.2`，官方外壳也会在启动时清掉遗留 cookie，见上一节。）
救援额度会让那条原本被拒的请求进到 Host，清理又在同一个响应里完成，所以装好插件、重启一次 DSH，
jar 就回到 1 条。

额度不是固定的：插件把「见过的最大 jar」记在 `$DSH_HOME/auth-cookie-sweep-state.json`（只有一个
字节数和一个时间戳，不含 cookie 名或值），下次启动按它的 4 倍开额度（向上取整到 64 KiB，**不设上限**）。
所以 jar 无论涨到多大，下一次启动仍然进得来，并当场清干净——不需要再手工删 cookie 数据库。
额度也不预占内存：Node 只缓冲真正到达的请求头字节，而它们只可能来自本机回环。

只有这两种情况还需要手工处理：用的是 0.2.0 之前的版本，或者把 `maxHeaderBytes` 设成了 `0`。
做法是清一次 cookie，之后由插件长期压住：

- **浏览器：** 开发者工具 → Application → Cookies → `http://127.0.0.1:<端口>` → 删除所有
  `dsh-auth-*`（或对该 origin 执行「清除站点数据」）。
- **桌面版（Electron）：** 退出 DeepSeek Harness，删除
  `%APPDATA%\@deepseek-ai\dsh-desktop\Network\Cookies` 与 `Network\Cookies-journal`，再启动。
  DSH 不依赖该存储里的其它 cookie。

### 与 DSH 版本的关系（桌面版 0.2.2-rc.2 起、Host 侧 0.3.0-rc.4 起官方都会清理）

DeepSeek Harness `0.2.2-rc.2` 先在桌面版外壳里修掉了这个问题；Host 侧的浏览器会话从 `0.3.0-rc.4` 起
也由官方自己清理。所以插件从「必需」变成「可选」，但仍有用：

- **桌面版 ≥ `0.2.2-rc.2`：官方修复外壳。** 外壳拿到 Host 的登录 cookie 后调用
  `removeLegacyHostCookies(session.defaultSession.cookies, ready.url)`，删掉该 hostname（所有端口）
  上遗留的全部 `dsh-auth-*`；同时 welcome 与页面转发改成每个请求显式携带当前 cookie、**不再使用
  cookie jar**（`connectDesktopWelcome(hostUrl, cookie, send)`）。新 cookie 不再进罐子，旧 cookie 在
  启动时被清掉，所以已经锁死的 profile 升级后启动一次即可恢复。
- **Host 侧 ≥ `0.3.0-rc.4`：官方自己清理。** 浏览器会话改用新的 `dsh-host-authentication-token` 服务：
  启动 `?token=` 换取响应里保留最新 16 条其它 authority 的 cookie，其余（`supersededCookieNames()`）
  下发 `Max-Age=0`。因此 `dsh web` 的浏览器 jar 在 rc.4 上也不会无限增长（稳态 ≤ 17 条）。
  但这条清理在 Host 的 token 换取 handler 里，**请求头太大时 Node 仍会在 handler 之前就以 `431` 拒绝**，
  已经锁死的 profile 靠官方代码仍然进不去——这正是本插件「救援额度」要解决的。
- **0.2.2 线的 Host 没有变。** `dsh-client-connection` 与 `dsh-host-webserver` 在 rc.1 到 rc.5 之间逐字节
  相同（44,434 B / 26,614 B），仍按 `host:port` 生成新 cookie，也没有任何 `Max-Age=0` 清理；
  `dsh-desktop-host` 仍以 `--port 0` 启动。`0.2.2-rc.5` 及更早版本仍需要本插件（或等价的手工清理）。
- **1.4.0 适配 `0.3.0-rc.4`**：`connection.authorizeIndex` 被移除后，体检路由改用新的路由策略
  `auth: "required"`（由 `webserver/authorize` 在 handler 之前放行），老 Host 仍走 `authorizeIndex`；
  清理规则改为与 `dsh-host-authentication-token` 一致的「保留最新 16 条外来、只回收 superseded」。
  下方实测表里的用例都跑在 rc.4 的真实 Host 上。
- 升级到 rc.2 之后的任一版本都会整体替换 `app.asar`，之前手工打的同类补丁会被覆盖，也不需要再打。

### 配置

在 bundle 的 `insert` 行上加可选 `config`：

```yaml
- insert:
    - id: dsh-auth-cookie-sweep
      name: dsh-auth-cookie-sweep
      config:
        minStaleCookies: 3         # 1..256，被取代的外来 cookie 达到多少条才清理
        retainOtherCookies: 16     # 0..256，保留最新多少条其它 authority 的 cookie；0 = 全部外来
        maxCookieHeaderBytes: 4096 # 512..16384，请求头多大就立刻清理
        maxDeletions: 256          # 1..512，单次响应最多下发多少条过期指令
        maxHeaderBytes: 131072     # 救援额度下限（无上限）；0 关闭救援
        stateFile: "~/.dsh/auth-cookie-sweep-state.json"  # 记录历史最大 jar；"" 关闭持久化
        health: true               # false 关闭 /auth-cookie-sweep 体检页
        secure: false              # 省略则自动跟随 Host 协议
```

`maxHeaderBytes` 只是**下限**：插件还会读取 `stateFile` 里的历史峰值，按峰值的 4 倍开额度
（向上取整到 64 KiB，不设上限），所以 jar 再大也会被下一次启动接住。

非法或越界取值会被收敛到安全范围，未知字段忽略。

### 内部实现

- `lib/index.js` —— Cordis 插件：`name`、`inject: ["webServer"]`、`apply(ctx, config)`。
  `inject` 保证插件只在 `webServer[Service.init]` 创建并绑定 `node:http` 服务器**之后**激活，
  因此 `ctx.webServer.server` 一定已存在。它先调 `applyHeaderBudget(...)`，再用 `prependListener`
  挂 `request` 监听；`ctx.effect(...)` 在插件卸载时移除监听并**还原**原来的 `maxHeaderSize`，
  额度不会永久留在进程里。
- `lib/header-budget.js` —— 救援额度。Node 在构造每个连接的解析器时读取
  `server.maxHeaderSize`，因此对一个已经 `listen()` 的服务器赋值同样生效（Node 24 实测）。
  默认 128 KiB 起，可配置、可还原。
- `lib/budget-state.js` —— 记住历史最大 jar（只写一个字节数 + 时间戳，不含 cookie 名/值），
  下次启动按峰值 ×4 开额度，**不设固定上限**；状态文件缺失或损坏时回落到 `maxHeaderBytes` 下限。
- `lib/purge.js` —— 零依赖工具函数：authority 推导、cookie 名推导（与 Host 逐字节一致）、
  生成名格式（`dsh-auth-` + 43 位 base64url）、从载荷读取声称的 `issuedAt`（镜像
  `dsh-host-authentication-token` 的 `claimedIssuedAt()`，只用于排序、不验签）、按「保留最新
  `retainOtherCookies` 条外来」列出 superseded cookie（镜像 `supersededCookieNames()`）、阈值
  策略，以及 `writeHead` 包装（兼容 `(status, headers)`、`(status, message, headers)`、数组对
  形式的 headers，并合并 `setHeader("set-cookie", …)` 已写入的 cookie）。
- `lib/jar-health.js` —— 只保留「最后一次请求 / 峰值 / 最近 8 个 authority」的轻量记账，
  用峰值条数估算单条大小，再按当前额度推算还能启动多少次；不持久化、不读 cookie 值。
- `lib/health-page.js` —— 体检页与 `health.json` 的渲染，以及「立即清理」的 `303` 响应。
  页面自带内联样式、`default-src 'none'` CSP、无脚本、无外部资源；authority 等插值一律 HTML 转义。
- `lib/index.js` 用 `ctx.webServer.register({ kind: "exact", path, handler, auth: "required" })` 挂三条
  精确路由：0.3.x 由 `auth` 策略经 `webserver/authorize` 在 handler 之前鉴权（`connection.authorizeIndex`
  已被移除），0.2.x 没有路由策略，仍在 handler 开头调用 `ctx.get("connection").authorizeIndex(request,
  response)`；卸载时随 effect 一并移除。
- 除清理时的一行计数外不输出日志；cookie 的值不会被读取、保存或打印。

#### 边界（不是待办）

- **救援额度没有上限。** 每次启动按历史峰值的 4 倍开额度，所以不存在「jar 太大救不回来」的阈值；
  额度只放宽解析器愿意接收的字节数，不预占内存，且只对本机回环生效。
- **cookie 归属是 Web 平台的同源规则，不是插件选择。** 一个 jar 只要收到过 `dsh-auth-*`，就说明它在和
  某个 Host 说话；那个 Host 的响应里会清掉它自己那个 origin 的所有端口上的陈旧 cookie。其它 Host
  （别的端口、别的 profile、别的 hostname）的 jar 由它们各自的 Host 清理——任何宿主内插件都无法跨
  origin 删除 cookie，这是浏览器强制的边界。桌面版自 `0.2.2-rc.2` 起由外壳在启动时统一清理，
  见「与 DSH 版本的关系」。
- **不会撞上浏览器的单域条数上限。** 稳态下 jar 是当前 Host 的 1 条 + 保留的最新
  `retainOtherCookies`（默认 16）条外来（最多再带 `minStaleCookies - 1` = 2 条待回收的 = 19 条），
  而常见上限是 Chrome/Firefox 180 条、Safari 约 600 条，所以条数上限不会变成新的症状；
  `test/integration.test.mjs` 在 300 次启动里逐次断言 jar ≤ 19 条。

### 开发

```bash
npm test        # 零依赖的单元 + 集成 + 包清单测试（57 项）
```

`test/purge.test.mjs` 覆盖工具函数、生成名与 `issuedAt` 解析、「保留最新 16 条外来」的 superseded 判定与 `writeHead` 合并的各种形态；
`test/header-budget.test.mjs` 覆盖额度的设置、还原（删除属性即回到 Node 默认）与非法取值；
`test/budget-state.test.mjs` 覆盖历史峰值：`DSH_HOME` 解析、文件缺失/损坏、写入失败不抛异常、
4 倍放大规则（不设上限），以及插件按存档峰值开额度并记录更大的峰值；
`test/recovery.test.mjs` 用真实 `node:http` 服务器复现完整故障：150 条 cookie（约 17.7 KiB）
先拿到 `431`，放宽额度后同一条请求变成 `303` + 134 条 `Max-Age=0`（150 减保留的 16 条），
下一次启动后只剩 1 条，而卸载插件后同样的请求又回到 `431`；
`test/integration.test.mjs` 用真实 `node:http` 服务器模拟 300 次启动（每次一个新 authority），
断言 jar 始终 ≤ 19 条（当前 1 + 保留 16 + 至多 2 条待回收）、请求头始终 < 4096 字节，并在单个响应内
把一个 20 条 cookie 的 jar 修到 17 条（只回收被取代的 4 条）；
`test/package-manifest.test.mjs` 用与插件市场相同的严格解析器校验 `cordis.patch.yml`
（只允许纯 `id`/`name` 的 `- insert:` 行），防止打包后再出现“已安装但重启也不生效”；
`test/jar-health.test.mjs` 覆盖体检记账（当前 / 峰值 / 预计次数 / authority 窗口）；
`test/health-page.test.mjs` 覆盖 `verdict` 分档、HTML 转义与 CSP 形态、以及 `repair` 的有界过期；
`test/health-routes.test.mjs` 用真实 `node:http` 服务器验证三条路由：未认证 `401`、页面与
JSON `200`、`repair` `303` + 外来 cookie 过期且当前 cookie 保留、错误方法 `405`、卸载后路由消失。

已在 DeepSeek Harness `0.2.2-rc.1` `0.2.2-rc.2` `0.2.2-rc.3` `0.2.2-rc.5` 与 `0.3.0-rc.4` 上做过实际验证（真实
`dsh-host-webserver`、固定端口；1.4.0 的下列结果全部来自 `0.3.0-rc.4` 的一次完整实测）：

| 请求 | 结果 |
| --- | --- |
| 合法 `?token=`（无外来 cookie） | `303`，下发新签发的 `dsh-auth-*` cookie |
| 未认证请求体检页 | Host 的 `401`（`auth: "required"` 路由策略，与其它页面一致） |
| 已认证 `GET /auth-cookie-sweep` | `200`，自带 CSP 的 HTML，显示当前条数 / 额度 / 预计还能启动多少次 |
| 已认证 `GET /auth-cookie-sweep/health.json`（存档峰值 4 MiB） | `200`，`version` = 1.4.0，`headerBudget` = 16777216（峰值的 4 倍），`current.cookies` = 1，`verdict` = healthy |
| 已认证 `POST /auth-cookie-sweep/repair`，带当前 cookie + 22 条生成格式的外来 cookie | `303` + `x-dsh-auth-cookie-sweep: 6` + 6 条 `Max-Age=0`（最新 16 条保留） |
| 同上但只有 16 条外来 cookie | `303` + `x-dsh-auth-cookie-sweep: 0`，无过期指令（保留集合不动） |
| `GET /auth-cookie-sweep/repair`（错误方法） | `405` + `allow: POST` |
| 3000 条生成格式 cookie（远超 16 KiB）+ 当前 cookie | `200` + 256 条 `Max-Age=0`（`maxDeletions` 上限），当前 cookie 保留；默认 128 KiB 额度下这条会先被 `431` 拒掉 |
| 已认证的后续请求 | `200` |
| 25000 条 cookie 的请求（`Cookie` 头 4,699,998 字节） | `401`（未认证，属预期）+ 256 条 `Max-Age=0`；`stateFile` 的 `peakHeaderBytes` 从 4194304 更新为 4699998 |

`0.2.2` 线的旧用例（3 条外来即清理、150 条 cookie 全部回收、20 条外来全部过期等）在 1.4.0 里语义已随
保留策略变化：例如 150 条 cookie 现在回收 134 条、留下最新 16 条；`retainOtherCookies: 0` 可恢复旧行为。

### 许可证

MIT

---

## English

A small [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) host plugin that stops
`dsh-auth-*` browser-session cookies from piling up, one per launch, until the browser's `Cookie`
request header crosses Node's 16 KiB limit and every request is rejected with
`431 Request Header Fields Too Large` (or a plain `401` once the Host gives up).

Symptom it fixes: after a few dozen launches, DSH stops opening — the web UI reports
`Web authentication failed` / `dsh web authentication required`, and no amount of restarting helps.

- No app.asar surgery, no patched Electron build
- No storage, no client bundle, no network access
- Keeps working across DSH updates (it only uses the public `webServer` service)
- Mirrors DSH `0.3.0-rc.4`'s retention rule: keeps the newest 16 cookies from other authorities and only expires superseded `dsh-auth-*`
- Rescues a profile already stuck at `431`: the request-header budget is raised and the old cookies
  are expired during that same launch
- Shows the jar live at `/auth-cookie-sweep` — no cookie database, works while DSH is running
- Test suite has no dependencies

### Why the cookies accumulate

| Piece | Behaviour |
| --- | --- |
| `@deepseek-ai/dsh-desktop-host` | starts the Host with `--port 0` (`lib/index.js`, args `["--no-open","--host","127.0.0.1","--port","0"]`), so **every launch gets a different port** |
| `@deepseek-ai/dsh-client-connection` | the browser cookie's *name* is `dsh-auth-` + `sha256(authority)` (`lib/index.js` — `cookieName()`), and its signed payload binds the same authority (`authorizeIndex()` → `Set-Cookie` on the `303` token exchange) |
| Browsers | cookies are **not port-scoped**: `127.0.0.1:41000` and `127.0.0.1:54326` share one cookie jar, so every entry is sent on every request |
| Cookie lifetime | 30 days (`cookieMaxAgeDays`), and there is no logout path that removes old ones |

So each launch mints a cookie for a new authority, the jar never shrinks, and the `Cookie` header
grows by roughly 200 bytes per launch. Around launch 72 it passes 16 KiB and Node's HTTP parser
rejects the request before any handler (including DSH's) runs. That is why the failure is
permanent and why deleting the session does not help.

### What the plugin does

It mounts in the **Host** process and works in two steps: first it raises the request-header budget so
an already-poisoned jar can reach the Host at all, then it cleans that jar up in the very response.

**1. Rescue budget.** Node rejects the request at parse time — before any JavaScript (the Host's own
handlers and this plugin alike) runs. Once `webServer` is listening (guaranteed by `inject`), the
plugin sets `server.maxHeaderSize` to 128 KiB, so the launch request that used to die with `431`
reaches the Host.

**2. Response-side sweep.** It wraps the one place where a response is still under our control:
`ServerResponse.writeHead`. For every incoming request it

1. reads the `Cookie` header and the request's authority (`host[:port]` for HTTP,
   `scheme://host[:port]` for HTTPS — the same normalisation the Host uses),
2. computes which `dsh-auth-*` cookies belong to a *different* authority, i.e. to an older launch,
   and that DSH itself would consider *superseded*: the name must be `dsh-auth-` plus 43 base64url
   characters (the format DSH mints), and it must not be among the newest 16 other-authority cookies
   (ordered by the `issuedAt` the payload claims — used for ordering only, never verified),
3. when the number of superseded cookies reaches the threshold, adds
   `Set-Cookie: <name>=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict` next to whatever cookie the Host
   itself was already setting.

The browser drops those cookies on the response, and the header stops growing. The current
launch's own cookie is never touched, and the Host's `303` token exchange still sets its freshly
minted cookie in the same response:

```http
HTTP/1.1 303 See Other
location: ./
set-cookie: dsh-auth-yLH9IP…=v1.eyJ2ZXJzaW9uIjox…; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict
set-cookie: dsh-auth-fkJh9Q9…=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict
set-cookie: dsh-auth-Cv1vmX3…=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict
```

#### Concurrency guard and retention

Since DSH `0.3.0-rc.4` the Host itself expires cookies on the launch `?token=` exchange
(`dsh-host-authentication-token`): it sorts the other authorities' generated cookies in the `Cookie`
header by their claimed `issuedAt`, keeps the newest **16** (`RETAINED_OTHER_COOKIES = 16`) and sends
`Max-Age=0` for the rest (`supersededCookieNames()`). That is what keeps concurrent tabs and
instances on other ports signed in.

The sweeper applies **the same retention rule** on every response: `retainOtherCookies` defaults to
**16**, the current launch's own cookie and the newest 16 foreign cookies are never touched, and only
the ones ranked after them are expired. On top of that it has its own thresholds — it cleans only
when the superseded count reaches one of:

- at least `minStaleCookies` (default **3**) superseded cookies are present, or
- the whole `Cookie` header is already at/over `maxCookieHeaderBytes` (default **4096**).

So the steady-state jar is the current cookie + the newest 16 foreign ones (+ at most
`minStaleCookies - 1` = 2 waiting to be collected = 19 cookies) and can never accumulate; extra
instances simply take up retention slots. Set `retainOtherCookies` to `0` to go back to "expire every
foreign cookie".

### Health page (since 0.3.0)

On the **same Host and origin** the plugin serves a read-only check-up:

```
http://127.0.0.1:<this-launch-port>/auth-cookie-sweep
```

It requires the same login cookie as DSH itself; unauthenticated callers get the Host's `401`. The
numbers come straight from the requests the Host receives — **no browser cookie database is opened**
— so it works while DSH is running, on every platform, with no file locks. It shows:

- the current `Cookie` header usage against the budget (with a meter) and how many bytes are
  `dsh-auth-*`;
- current cookie count, all-time peak, average bytes per cookie, and **how many launches are left**
  at the current rate;
- the authorities (ports) seen recently, with their cookie counts;
- a "sweep old cookies now (keep this session)" button: POSTs to `auth-cookie-sweep/repair`, expires
  the superseded session cookies under the same retention rule, and `303`s back to the app
  (`retainOtherCookies: 0` expires every foreign cookie).

A machine-readable twin lives at `/auth-cookie-sweep/health.json` for scripts and monitoring:

```bash
curl -s -b "dsh-auth-…=…" http://127.0.0.1:<port>/auth-cookie-sweep/health.json
```

```json
{
  "plugin": "dsh-auth-cookie-sweep",
  "verdict": "healthy",
  "headerBudget": 131072,
  "current": { "cookies": 1, "headerBytes": 214 },
  "launchesRemaining": 595
}
```

`verdict` is `healthy`, `nearly-full` (< 10 launches), `locked-out-or-close` (none left), or
`unknown` (no request observed yet). Set `health: false` to stop serving the page.

### Install

The plugin is a normal profile bundle (`dsh.bundle.patch` → `cordis.patch.yml` → one `insert` row).

```bash
# from npm / a git checkout
dsh plugin --profile web add dsh-auth-cookie-sweep
# or, in a cloned checkout
dsh plugin --profile web add file:/absolute/path/to/dsh-auth-cookie-sweep
```

Then make sure the bundle is composed. `dsh plugin add` only adds the dependency, so add the name
to `dsh.profile.bundles` in `~/.dsh/profiles/<profile>/package.json` unless your plugin manager
does it for you:

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-auth-cookie-sweep"]
    }
  }
}
```

Verify without booting anything:

```bash
dsh --profile web --dump-config | grep -A2 auth-cookie-sweep
# # == dsh-auth-cookie-sweep
# - id: dsh-auth-cookie-sweep
#   name: dsh-auth-cookie-sweep
```

**Desktop app:** the `desktop` profile is managed by the Electron app (`dsh --profile desktop` is
refused by the CLI). Install through the app's plugin manager / marketplace, or add the dependency
and the bundle entry to `~/.dsh/profiles/desktop/package.json` yourself and restart DSH.

#### Already broken?

**Since 0.2.0 you do not have to clear anything by hand; since 0.4.0 there is no
"too big to rescue" limit; since 1.0.0 even the ceiling constant is gone.** (On the desktop app,
upgrading to `0.2.2-rc.2` also clears legacy cookies at startup — see the compatibility section above.) The rescue budget lets
the rejected request through, and the sweep finishes in that same response, so one restart after
installing the plugin brings the jar back to a single cookie.

The budget is not a constant: the plugin records the largest jar it has seen in
`$DSH_HOME/auth-cookie-sweep-state.json` (one byte count and a timestamp — no cookie names or
values) and opens the next launch at four times that peak, rounded up to 64 KiB, **with no upper
bound**. A jar of any size therefore still gets through and is cleaned in that response. The budget
reserves no memory either: Node buffers only the header bytes that actually arrive, over loopback.

Two cases still need a manual clean: a version before 0.2.0, or `maxHeaderBytes` set to `0`. Clear
the cookies once — after that the sweeper keeps the jar small:

- **Browser:** DevTools → Application → Cookies → `http://127.0.0.1:<port>` → delete every
  `dsh-auth-*` entry (or "Clear site data" for that origin).
- **Desktop app (Electron):** quit DeepSeek Harness, delete
  `%APPDATA%\@deepseek-ai\dsh-desktop\Network\Cookies` and `Network\Cookies-journal`, start it
  again. DSH does not depend on any other cookie in that store.

### Compatibility with DSH releases (fixed upstream in the desktop shell since 0.2.2-rc.2 and on the Host side since 0.3.0-rc.4)

DeepSeek Harness `0.2.2-rc.2` first fixed this in the desktop shell; since `0.3.0-rc.4` the Host side
also cleans up browser sessions itself. The plugin therefore went from "required" to "optional", but
it still has a job:

- **Desktop app ≥ `0.2.2-rc.2`: shell fixed upstream.** After obtaining the Host's login cookie the shell
  calls `removeLegacyHostCookies(session.defaultSession.cookies, ready.url)`, which deletes every
  `dsh-auth-*` cookie left on that hostname (all ports). The welcome backend and the page forwarder
  also switched to carrying the current cookie explicitly on each request — **no cookie jar**
  (`connectDesktopWelcome(hostUrl, cookie, send)`). New cookies are never stored and legacy ones are
  removed at startup, so a profile that was already locked out recovers on the first launch after
  upgrading.
- **Host side ≥ `0.3.0-rc.4`: upstream cleans up too.** Browser sessions moved to the new
  `dsh-host-authentication-token` service: on the launch `?token=` exchange it keeps the newest 16
  other-authority cookies and sends `Max-Age=0` for the rest (`supersededCookieNames()`). So a `dsh web`
  browser jar no longer grows without bound on rc.4 (steady state ≤ 17 cookies). But that cleanup runs
  inside the Host's token-exchange handler, and **Node still rejects an oversized request header with
  `431` before any handler runs**, so an already locked-out profile cannot get in through upstream code
  alone — that is exactly what this plugin's rescue budget is for.
- **The 0.2.2 Host line is unchanged.** `dsh-client-connection` and `dsh-host-webserver` are
  byte-identical across rc.1 through rc.5 (44,434 B / 26,614 B): still one new cookie per `host:port`,
  and no `Max-Age=0` cleanup anywhere in the tree; `dsh-desktop-host` still starts with `--port 0`.
  Releases up to `0.2.2-rc.5` still need this plugin (or an equivalent manual clean).
- **1.4.0 adapts to `0.3.0-rc.4`**: with `connection.authorizeIndex` gone, the health routes now use the
  new route policy `auth: "required"` (admitted by `webserver/authorize` before the handler runs), while
  older Hosts still go through `authorizeIndex`; the sweep follows the same "keep the newest 16 foreign
  cookies, expire only superseded ones" rule as `dsh-host-authentication-token`. Every case in the live
  table below was run against a real rc.4 Host.
- Upgrading to any release after rc.1 replaces the whole `app.asar`, so any hand-applied patch of the same kind
  is overwritten — and no longer needed.

### Configuration

Optional `config` on the bundle's `insert` row:

```yaml
- insert:
    - id: dsh-auth-cookie-sweep
      name: dsh-auth-cookie-sweep
      config:
        minStaleCookies: 3        # 1..256, superseded foreign cookies before cleaning
        retainOtherCookies: 16    # 0..256, newest other-authority cookies kept; 0 = all foreign
        maxCookieHeaderBytes: 4096 # 512..16384, clean as soon as the header is this big
        maxDeletions: 256         # 1..512, expiries per response
        maxHeaderBytes: 131072    # floor of the rescue budget (no upper bound); 0 disables rescue
        stateFile: "~/.dsh/auth-cookie-sweep-state.json"  # largest jar seen; "" disables persistence
        health: true              # false stops serving /auth-cookie-sweep
        secure: false             # omit to follow the Host protocol automatically
```

`maxHeaderBytes` is only a **floor**: the plugin also reads the recorded peak from `stateFile` and
opens the budget at four times that value (rounded up to 64 KiB, with no upper bound), so a jar of
any size is rescued on the next launch.

Wrong or out-of-range values are clamped; unknown keys are ignored.

### How it works internally

- `lib/index.js` — the Cordis plugin: `name`, `inject: ["webServer"]`, `apply(ctx, config)`.
  `inject` guarantees the plugin only activates **after** `webServer[Service.init]` created and
  bound the `node:http` server, so `ctx.webServer.server` is present. It calls
  `applyHeaderBudget(...)` first, then adds a `request` listener with `prependListener`; one
  `ctx.effect(...)` disposer removes the listener and **restores** the previous `maxHeaderSize`, so
  the budget never lingers in the process.
- `lib/header-budget.js` — the rescue budget. Node reads `server.maxHeaderSize` when it builds a
  connection's parser, so assigning it on a server that is already listening takes effect (verified
  on Node 24). 128 KiB by default: configurable, restorable.
- `lib/budget-state.js` — remembers the largest jar ever seen (one byte count, one timestamp; no
  cookie names or values) and sizes the next launch at four times that peak, with **no fixed upper
  bound**. A missing or corrupt file falls back to the `maxHeaderBytes` floor. The budget reserves no
  memory: Node only buffers header bytes that actually arrive, over loopback.
- `lib/purge.js` — dependency-free helpers: authority derivation, cookie-name derivation
  (byte-compatible with the Host), the generated-name format (`dsh-auth-` + 43 base64url chars), reading
  the claimed `issuedAt` from a payload (mirrors `claimedIssuedAt()` in
  `dsh-host-authentication-token`; ordering only, never verifies), listing superseded cookies while
  keeping the newest `retainOtherCookies` foreign ones (mirrors `supersededCookieNames()`), the
  threshold policy, and the `writeHead` wrapper (handles `(status, headers)`,
  `(status, message, headers)`, array-of-pairs headers, and merges a cookie already staged with
  `setHeader("set-cookie", …)`).
- `lib/jar-health.js` — tiny bookkeeping: last request, peak, and the recent-8 authorities. Average
  bytes per cookie times the current budget yields the launches-left estimate. Nothing persisted,
  no cookie value read.
- `lib/health-page.js` — renders the page and `health.json`, and builds the `303` repair response.
  Inline styles only, `default-src 'none'` CSP, no scripts, no external assets; the authority is
  HTML-escaped.
- `lib/index.js` registers three `kind: "exact"` routes with `ctx.webServer.register({ kind: "exact",
  path, handler, auth: "required" })`: 0.3.x enforces the `auth` policy through `webserver/authorize`
  before the handler runs (`connection.authorizeIndex` has been removed), while 0.2.x has no route
  policy and the handler still starts with `ctx.get("connection").authorizeIndex(request, response)`;
  disposal follows the plugin's effects.
- Nothing is logged beyond a one-line count when cookies are expired; cookie values are never
  read, stored, or printed.

#### Boundaries (not a to-do list)

- **The rescue budget has no ceiling.** Every launch opens at four times the largest jar ever seen,
  so there is no "too large to rescue" threshold. The limit only widens how many header bytes the
  parser accepts; it reserves no memory, and it applies to the local loopback Host only.
- **Cookie ownership is the web platform's same-origin rule, not a plugin choice.** A jar that ever
  received a `dsh-auth-*` cookie was talking to some Host, and that Host's responses expire the stale
  cookies for every port on its own origin. Jars belonging to other Hosts (another port, another
  profile, another hostname) are cleaned by their own Host — no in-Host plugin can delete another
  origin's cookies; the browser enforces that boundary. Since `0.2.2-rc.2` the desktop shell also
  clears legacy cookies at startup — see "Compatibility with DSH releases".
- **The browser's per-domain cookie cap is never reached.** In steady state the jar holds the current
  Host's cookie + the newest `retainOtherCookies` (default 16) foreign cookies (plus at most
  `minStaleCookies - 1` = 2 waiting to be collected = 19 cookies), while the usual caps are 180
  cookies in Chrome/Firefox and about 600 in Safari, so the count limit cannot become the new
  symptom; `test/integration.test.mjs` asserts jar ≤ 19 on every one of 300 launches.

### Development

```bash
npm test        # dependency-free unit + integration + package-manifest tests (57 cases)
```

`test/purge.test.mjs` covers the helpers, the generated-name and `issuedAt` parsing, the "keep the newest 16 foreign" superseded rule, and the `writeHead` merge variants;
`test/header-budget.test.mjs` covers raising the budget, restoring it (deleting the property returns
to Node's default) and rejecting invalid values;
`test/budget-state.test.mjs` covers the recorded peak: `DSH_HOME` resolution, corrupt/missing files,
failure-tolerant writes, the 4× growth rule (no ceiling), and a plugin launch that sizes itself
from the stored peak then records a larger one;
`test/recovery.test.mjs` reproduces the whole failure against a real `node:http` server: 150 cookies
(~17.7 KiB) first get `431`, the same request becomes `303` + 134 × `Max-Age=0` (150 minus the 16
retained) once the budget is raised, the next launch carries one cookie, and unloading the plugin puts
the request back to `431`;
`test/integration.test.mjs` runs a real `node:http` server and simulates 300 launches with a fresh
authority each time, asserting the jar stays ≤ 19 cookies (current 1 + 16 retained + at most 2 waiting)
and the header stays < 4096 bytes — then turns a 20-cookie jar into 17 by expiring only the 4
superseded cookies in one response.
`test/package-manifest.test.mjs` validates `cordis.patch.yml` with the same strict parser the plugin
market uses (plain `id`/`name` insert rows only), so a published tarball can never again install as
"installed, but still waiting for a restart".
`test/jar-health.test.mjs` covers the bookkeeping (current, peak, launches-left, authority window);
`test/health-page.test.mjs` covers the verdict thresholds, HTML escaping and CSP shape, and the
bounded repair expiries;
`test/health-routes.test.mjs` runs a real `node:http` server through the plugin and asserts the three
routes: `401` unauthenticated, `200` for the page and JSON, `303` + foreign expiries (current cookie
kept) for repair, `405` on a wrong method, and routes gone after disposal.

Live check performed against DeepSeek Harness `0.2.2-rc.1` through `0.2.2-rc.5` and `0.3.0-rc.4` (Host on a
fixed port, real `dsh-host-webserver`; every 1.4.0 result below comes from one complete run on `0.3.0-rc.4`):

| Request | Result |
| --- | --- |
| valid `?token=` (no foreign cookies) | `303` + the freshly minted `dsh-auth-*` cookie |
| unauthenticated health request | Host's `401` (`auth: "required"` route policy, same as its other pages) |
| authenticated `GET /auth-cookie-sweep` | `200`, self-contained HTML with CSP, current count / budget / launches left |
| authenticated `GET /auth-cookie-sweep/health.json` (stored peak 4 MiB) | `200`, `version` = 1.4.0, `headerBudget` = 16777216 (4× the peak), `current.cookies` = 1, `verdict` = healthy |
| authenticated `POST /auth-cookie-sweep/repair` with current cookie + 22 generated-format foreign cookies | `303` + `x-dsh-auth-cookie-sweep: 6` + 6 `Max-Age=0` (newest 16 kept) |
| same with only 16 foreign cookies | `303` + `x-dsh-auth-cookie-sweep: 0`, no expiries (retention set untouched) |
| `GET /auth-cookie-sweep/repair` (wrong method) | `405` + `allow: POST` |
| 3,000 generated-format cookies (far over 16 KiB) + current cookie | `200` + 256 × `Max-Age=0` (`maxDeletions` cap), current cookie kept; the default 128 KiB budget rejects this with `431` first |
| authenticated follow-up | `200` |
| request with 25,000 cookies (`Cookie` header 4,699,998 bytes) | `401` (unauthenticated, as expected) + 256 × `Max-Age=0`; `stateFile`'s `peakHeaderBytes` moved from 4194304 to 4699998 |

The old `0.2.2`-line cases (sweep at 3 foreign cookies, all 150 expired, all 20 foreign expired, …) have
different numbers under 1.4.0 because of the retention rule: 150 cookies now expire 134 and keep the
newest 16; `retainOtherCookies: 0` restores the old behaviour.

### License

MIT
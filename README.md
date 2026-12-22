# proxy.ohtoai.top · 反向代理与路由管理

部署在 Cloudflare Workers 上的多域名反向代理：把 `cos.ohtoai.top`、`con.xcon.ohtoai.top` 等访问域名按路由表转发到各自的源站。路由不再需要每次手动改环境变量——管理后台挂在 `proxy.ohtoai.top`，通过 **ohtoai SSO** 登录后即可在线增删改查，配置保存在 Cloudflare KV，保存后立即生效。

- 按访问域名（Host）匹配源站，支持 `http://host:port` 与带路径前缀的源站
- `/favicon.ico` 优先透传源站图标，源站没有时回退到项目内置的真实 ICO，不再把 COS 的 XML 错误页或 SPA 的 HTML 当图标返回
- 自动修正同源重定向 `Location`、剥离响应 Cookie 的 `Domain`、规范化纯 XML 响应的字符集
- `proxy.ohtoai.top` 管理后台：SSO 登录保护、路由搜索、新增 / 编辑 / 删除、源站连通性测试、恢复到环境变量默认配置
- 兼容旧版 `ROUTES` 环境变量：KV 没有保存过配置时回退到 `ROUTES`；后台「恢复默认」会删除 KV 覆盖
- 路由表在每个 Worker isolate 内存中缓存 60 秒，代理请求不再逐次读取 KV（KV 读消耗降低 99% 以上）；后台保存 / 重置会立即刷新当前 isolate 缓存
- 可选自动绑定自定义域名：配置 `CF_API_TOKEN` 后，在后台新增 / 修改域名会自动调用 Cloudflare API 把域名绑定到 `proxy` Worker；删除路由、重命名域名或恢复默认时自动解绑旧域名；遇到已有 DNS 记录或其他 Worker 的域名时会弹窗确认是否覆盖
- 后端零第三方运行时依赖，前端零构建步骤；`node --test` 覆盖代理、SSO、管理 API 与 favicon 逻辑
- `workers_dev` 与预览地址关闭，只通过自定义域名访问

---

## 架构

```text
                    ┌───────────────────────────────┐
  proxy.ohtoai.top  │  Worker: proxy                │
  ────────────────► │                               │
                    │  /admin, /auth/*, /api/admin/* │──► ohtoai SSO (Service Binding)
                    │  /favicon.ico, /admin.css ...  │──► ASSETS（public/）
                    │  /api/admin/routes             │──► ROUTES_KV（routes:v1）
                    └───────────────────────────────┘

  cos.ohtoai.top              ┐
  con.xcon.ohtoai.top         │
  file.xcon.ohtoai.top        ├──► 同一个 Worker，按 Host 查路由表 ──► 各源站
  beiklive.ohtoai.top         │
  （其他绑定到 proxy 的域名）  ┘
```

- **管理域名**（`ADMIN_HOST`，默认 `proxy.ohtoai.top`）只处理管理后台、SSO 回调、静态资源与健康检查，不会被当作代理路由。
- **其他域名**按 Host 在路由表中查找源站并转发；未配置的域名返回 `404 未配置的域名: <host>`。
- 路由表来源优先级：KV 中的 `routes:v1`（管理后台保存过） > 环境变量 `ROUTES`（首次部署或「恢复默认」后）。
- KV 中的路由表在每个 isolate 内存中缓存 60 秒（`ROUTE_CACHE_TTL_MS`）：代理请求通常不再读 KV；管理后台保存 / 重置会立即刷新当前 isolate 的缓存，其他边缘节点最迟约 60 秒看到更新（KV 本身也是最终一致的）。KV 读取失败（例如额度耗尽）时会回退到 `ROUTES` 环境变量并缓存 60 秒，反向代理继续可用。

---

## 目录结构

```text
.
├── src/
│   ├── index.js              # Worker 入口：管理后台、SSO 路由、管理 API、反向代理、favicon
│   ├── routes.js             # 路由表校验、ROUTES 解析、KV 读写
│   └── sso.js                # 移植自 @ohtoai/sso-client 的 OAuth 2.1 / OIDC 客户端
├── public/
│   ├── admin.html            # /admin 管理页面
│   ├── admin.css             # 深 / 浅主题与响应式样式
│   ├── admin.js              # 路由列表、新增编辑对话框、连通性测试
│   ├── theme.js              # 首屏主题初始化（避免闪烁）
│   ├── favicon.svg           # 站点图标（SVG）
│   └── favicon.ico           # 16 / 32 / 64 多尺寸真实 ICO（由脚本生成）
├── scripts/
│   └── build-favicon.mjs     # 纯 Node 生成 favicon.ico
├── test/
│   └── worker.test.js        # node:test 测试
├── .github/workflows/ci.yml  # 推送到 main / PR 时运行 npm test
├── wrangler.jsonc            # Worker 配置、KV / Service Binding 与环境变量
├── package.json
└── .dev.vars.example         # 本地开发环境变量模板
```

---

## 一、部署（首次接入 SSO）

以下步骤在 `proxy.ohtoai.top` 仓库根目录执行，需要 Node.js 22+、已执行 `npx wrangler login`，且 `sso.ohtoai.top`（`sso-auth` Worker）已经部署。

### 1. KV 命名空间

仓库的 `wrangler.jsonc` 已绑定本项目创建好的 `ROUTES_KV`：

```jsonc
"kv_namespaces": [
  { "binding": "ROUTES_KV", "id": "a49410b0fd5746e3bc2082d723eda1cd" }
]
```

这个 KV 同时保存管理后台的路由配置（`routes:v1`）与 SSO 会话（`sso_session:*` / `sso_state:*`），key 前缀不同，互不冲突。

如果换账户或重新部署到别处，先创建一个新的 KV 并替换 id：

```bash
npx wrangler kv namespace create ROUTES_KV
```

### 2. 注册 SSO 客户端

参考 `sso.ohtoai.top/docs/integrate.md`。在 `../sso.ohtoai.top` 中执行（需要生产 SSO 的 `ADMIN_TOKEN`）：

```bash
cd ../sso.ohtoai.top
SSO_ADMIN_TOKEN=... npm run register-client -- \
  --origin https://sso.ohtoai.top \
  --client-id proxy \
  --name "反向代理管理" \
  --redirect-uri https://proxy.ohtoai.top/auth/callback \
  --redirect-uri http://127.0.0.1:8787/auth/callback \
  --scope "openid profile email offline_access" \
  --trusted \
  --rotate-secret
```

- 输出的 `client_secret` 只显示一次，下一步写入 `OAUTH_CLIENT_SECRET`。
- `--trusted` 让第一方应用跳过 Consent 页，首次登录后直接回到后台。
- 同时登记了生产回调和本地开发回调；两个地址必须逐字符一致。
- 客户端已存在时省略 `--rotate-secret` 可保留原 secret。

### 3. 写入机密

回到本项目根目录：

```bash
npx wrangler secret put OAUTH_CLIENT_SECRET   # 上一步返回的 client_secret
npx wrangler secret put INTERNAL_SECRET       # 与 sso.ohtoai.top 的 sso-auth 中 INTERNAL_SECRET 相同
```

### 4. 部署

```bash
npm install
npm run deploy
```

`wrangler.jsonc` 中的关键配置：

- `name: "proxy"` 与现有 Worker 名称一致，部署会更新原来的 Worker 及其 `ROUTES` 变量。
- **自定义域名不在 `wrangler.jsonc` 的 `routes` 中声明**。`wrangler deploy` 的 `routes` / `custom_domain` 是**全量替换**语义：一旦在配置里列出自定义域名，部署时就会把 Worker 上未列出的域名解绑（管理后台自动绑定的域名也会被覆盖掉）。因此域名统一在管理后台或 Cloudflare 控制台维护，`npm run deploy` 不会改动现有绑定。
  - 首次从零部署时，先在 Cloudflare 控制台 **Workers & Pages → proxy → Settings → Domains & Routes** 添加 `proxy.ohtoai.top`（以及需要代理的域名），或者临时在 `wrangler.jsonc` 写出完整域名列表后立即部署，再移除。
  - **以后在管理后台新增域名路由时，还需要把该域名作为自定义域名绑定到 `proxy` Worker**，否则流量不会到达 Worker。两种方式：
    - **自动绑定（推荐）**：一次性配置 `CF_API_TOKEN`（见下文「自动绑定自定义域名」），之后在后台新增路由会自动绑定，且绑定新域名时会保留该 Worker 已有的全部域名；
    - **手动绑定**：在 Cloudflare 控制台 Workers & Pages → proxy → Settings → Domains & Routes 中添加。
- `services` 绑定 `AUTH → sso-auth`，`/token` 与 `/internal/validate` 走内部 Service Binding。
- `vars.ROUTES` 保留了原有的 4 条路由作为默认配置；管理后台首次保存后会写入 KV 并优先使用 KV。

部署后打开 <https://proxy.ohtoai.top>，应重定向到 `sso.ohtoai.top` 登录页，登录后回到 `/admin`。

### 5. 验证

```bash
curl -s https://proxy.ohtoai.top/healthz        # ok
curl -sI https://cos.ohtoai.top/favicon.ico     # image/x-icon（源站没有图标时回退到内置 ICO）
curl -sI https://con.xcon.ohtoai.top/           # 透传源站响应
```

---

## 二、本地开发

```bash
npm install
cp .dev.vars.example .dev.vars   # Windows 可用 copy
```

编辑 `.dev.vars`，填入 `OAUTH_CLIENT_SECRET` 与 `INTERNAL_SECRET`。`.dev.vars` 已被 `.gitignore` 忽略，不会被提交或部署。

```bash
npm run dev
# 打开 http://127.0.0.1:8787
```

说明：

- `.dev.vars` 中把 `ADMIN_HOST` 覆盖为 `127.0.0.1`，本地访问 `http://127.0.0.1:8787` 时管理后台才能命中；生产环境使用 `wrangler.jsonc` 中默认的 `proxy.ohtoai.top`。
- `.dev.vars` 中 `OAUTH_REDIRECT_URI` 改为 `http://127.0.0.1:8787/auth/callback`，与注册客户端时的本地回调一致。
- 本地没有运行 `sso-auth` 时，Service Binding 处于 `not connected` 状态；`SSO_ALLOW_PUBLIC_FALLBACK=true` 允许回退到公网 `https://sso.ohtoai.top` 完成 OAuth。
- `.dev.vars` 中的 `ALLOWED_ORIGINS=http://127.0.0.1:8787` 是写接口的同源白名单，保证本地 `Origin` 可以通过校验；生产环境不设置该变量。
- 本地 KV（路由配置与会话）由 Wrangler 模拟，不会读写线上数据。
- 也可以只跑测试：

  ```bash
  npm test
  ```

---

## 三、管理后台（/admin）

访问 `https://proxy.ohtoai.top/admin`（`/` 会跳转过去）：

- **登录**：未登录时服务端直接 302 到 `/auth/login` → `https://sso.ohtoai.top/authorize`，回调 `https://proxy.ohtoai.top/auth/callback` 后签发本站 `proxy_session` HttpOnly Cookie，返回 `/admin`。
- **配置概况**：顶部显示路由数量、配置来源（`KV 存储` / `环境变量 ROUTES` / `空`）和最近保存时间。
- **路由列表**：按域名排序，展示访问域名（可点击新窗口打开）与源站地址；支持搜索过滤域名或源站。
- **新增 / 编辑**：填写访问域名与源站地址后立即写入 KV；编辑时可以同时改域名（重命名）或源站。域名不能是管理后台域名，也不能重复。
- **自定义域名绑定状态**：配置 `CF_API_TOKEN` 后，每条路由会显示 `已绑定` / `未绑定` 徽标；未绑定的域名可以点「绑定」，已绑定的可以点「解绑」。新增或改域名的路由保存后会自动尝试绑定：没有 DNS 记录时直接绑定；已有 DNS 记录或已绑定到其他 Worker 时会弹出确认，确认后覆盖并绑定。删除路由、重命名域名、恢复默认配置时会自动解绑不再使用的域名。未配置 Token 时页面顶部会提示需手动绑定。
- **测试**：对已保存的路由发起一次服务端 `GET` 探测（8 秒超时，仅能测试路由表中已存在的域名），显示 `HTTP 状态码 + 耗时`。
- **复制**：一键复制源站地址。
- **删除**：确认后从 KV 路由表移除；访问该域名将返回 404。
- **恢复默认**：删除 KV 中的在线配置，回退到 `wrangler.jsonc` 的 `vars.ROUTES`。
- **只读模式**：如果没有绑定 `ROUTES_KV`，页面会显示警告并禁用新增 / 编辑 / 删除，只展示环境变量中的路由。
- **退出登录**：`/auth/logout` 清除本站会话并显示退出页；SSO 全局会话仍在时再点「使用 SSO 重新登录」会静默登录。要退出全部应用，请前往 <https://sso.ohtoai.top/account>。

也可以直接调用管理 API（需要登录 Cookie 或 `Authorization: Bearer <access_token>`）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/admin/routes` | 返回当前用户、配置来源、KV 状态、有效路由与 `ROUTES` 默认值 |
| `PUT` | `/api/admin/routes` | 请求体 `{ "routes": { "host": "origin" } }`，全量校验并写入 KV；校验同源 `Origin` |
| `DELETE` | `/api/admin/routes` | 删除 KV 覆盖，回退到 `ROUTES` 环境变量 |
| `POST` | `/api/admin/test` | 请求体 `{ "host": "..." }`，探测该域名路由的源站根路径，返回 `{ ok, status, ms }` |
| `POST` | `/api/admin/bind` | 请求体 `{ "host": "...", "force": false }`，把路由表中的域名绑定为 `proxy` Worker 自定义域名（需要 `CF_API_TOKEN`）；已有 DNS 记录 / 其他 Worker 域名时返回 `409` 与冲突详情，带 `force: true` 才覆盖 |
| `DELETE` | `/api/admin/bind` | 请求体 `{ "host": "..." }`，解绑该域名的 Worker 自定义域名；域名仍在路由表中返回 `409`，管理后台域名返回 `400`，绑定在其他 Worker 上的域名返回 `409` 且不会被修改 |

管理 API 未登录返回 `401 { code: "AUTH_REQUIRED", loginUrl }`，SSO 未配置返回 `503`，跨站写请求返回 `403`。

### 自动绑定自定义域名（可选）

默认不配置时管理后台只管理路由表；配置一个 Cloudflare API Token 后，保存新路由会自动绑定自定义域名，不需要每次去 Cloudflare 控制台手动操作。

1. 在 Cloudflare 控制台 **My Profile → API Tokens → Create Token → Create Custom Token** 创建 Token：

   | 权限 | 资源范围 |
   | --- | --- |
   | `Account` → `Workers Scripts` → `Edit` | 你的账户（OhtoAi） |
   | `Zone` → `Workers Routes` → `Edit` | `ohtoai.top`（或包含所有代理域名的 Zone） |
   | `Zone` → `DNS` → `Edit` | `ohtoai.top` |
   | `Zone` → `Zone` → `Read` | `ohtoai.top` |

   也可以从「Edit Cloudflare Workers」模板开始，再确认包含 Zone 的 `DNS:Edit` 与 `Zone:Read`。

2. 写入 Secret（一次性）：

   ```bash
   npx wrangler secret put CF_API_TOKEN
   ```

   `wrangler.jsonc` 的 `vars` 已配置 `CF_ACCOUNT_ID` 与 `WORKER_NAME`（默认 `proxy`）。

3. 配置完成后刷新管理后台：
   - 每条路由显示 `已绑定` / `未绑定`，未绑定的可点「绑定」。
   - 新增路由或修改域名保存后自动绑定；域名没有 DNS 记录时会自动创建记录与证书。
   - 如果域名已存在 DNS 记录（例如原有的 GitHub Pages CNAME）或绑定在别的 Worker 上，后台会列出冲突记录并弹窗确认，确认后调用 Cloudflare 的覆盖选项绑定。
   - 绑定在别的 Worker 上的域名、已有 DNS 记录不会被静默修改，必须手动确认。
   - 绑定新域名时会带上该 Worker 当前已绑定的全部域名一起提交（`domains/records` 是全量替换接口），不会影响已有域名。
   - 删除路由、重命名域名（修改访问域名）或「恢复默认」移除路由时，会自动调用 Cloudflare Detach Worker Domain API 解绑对应域名；也可以在路由列表里点「解绑」单独解绑。
   - 如果 Worker 上存在已绑定但路由表中没有的域名（例如以前删除路由留下的绑定），后台底部会出现「已绑定但未配置路由的域名」面板，可逐个点击「解绑」清理。
   - 解绑只处理绑定在当前 `proxy` Worker 上的域名；绑定在其他 Worker 上的域名会返回冲突提示，不会被修改；管理后台域名不可解绑。
   - 删除路由时会先保存路由表再解绑域名（解绑接口要求域名已不在路由表中）。解绑后该域名不再路由到本 Worker；如果域名原本覆盖过旧 DNS 记录，Cloudflare 侧的 DNS 记录以控制台实际显示为准，必要时可手动清理。

Zone 通过 Cloudflare API 按域名后缀自动查找（`woplay.ohtoai.top` → `ohtoai.top`），支持多个 Zone，但 Token 需要具备对应 Zone 的读取权限。`GET /api/admin/routes` 即使 Cloudflare API 权限不足也会正常返回路由配置，并在 `cloudflare.error` 中附带错误信息。

---

## 四、反向代理行为

| 行为 | 说明 |
| --- | --- |
| 目标地址 | `源站 + 请求路径 + 查询串`；源站可带路径前缀（如 `https://example.com/base` → `/base/foo`） |
| Host 头 | 改写为源站主机名（含端口，如 `xcon.top:8797`） |
| 请求体 | `GET` / `HEAD` 以外的请求透传请求体与请求头 |
| 重定向 | `Location` 解析后若主机名与源站相同，则改回访客访问的协议和 `Host`（含端口）；第三方重定向保持原样 |
| Set-Cookie | 响应 Cookie 去掉 `Domain=` 属性，使浏览器把 Cookie 作用在当前代理域名上，而不是因域名不匹配被丢弃 |
| XML 响应 | `application/xml` / `text/xml` 统一设为 `application/xml; charset=utf-8`；`image/svg+xml` 与 `application/xhtml+xml` 不受影响 |
| 上游失败 | 返回 `502 Bad Gateway: 无法连接源站。`，并写入 Worker 日志 |
| 未配置域名 | `404 未配置的域名: <host>` |

### `ROUTES` 环境变量

仍然兼容旧版配置格式（JSON 字符串或对象）：

```json
{
  "cos.ohtoai.top": "https://album-1255316209.cos.ap-shanghai.myqcloud.com",
  "con.xcon.ohtoai.top": "http://xcon.top:8797"
}
```

- 只在 KV 中没有 `routes:v1` 记录时生效，作为默认路由。
- 通过管理后台保存后，KV 中的路由表是完整列表（不再与 `ROUTES` 合并）；「恢复默认」会删除 KV 记录重新使用 `ROUTES`。
- 校验规则：域名只能是不含端口 / 路径的主机名；源站必须是 `http://` 或 `https://` 开头的完整地址，不允许带用户名密码、查询串或 `#`；末尾斜杠自动去除；最多 500 条。

---

## 五、favicon.ico 处理

之前直接把 `/favicon.ico` 转发给源站，会遇到：

- 腾讯云 COS 等对象存储返回 `404` + XML 错误体；浏览器控制台报错，`dash.ohtoai.top` 自动抓取图标时也可能失败（它只接受图片内容类型）。
- SPA 站点对任意路径回退 `200 text/html`，浏览器会把 HTML 当作图标。
- `proxy.ohtoai.top` 自己（以及管理后台）没有真实图标。

现在的处理：

1. **管理域名**：`/favicon.ico` 由 `public/favicon.ico` 直出（16 / 32 / 64 三种尺寸的真实 ICO，`Content-Type: image/x-icon`，缓存 1 天）；另有 `favicon.svg` 给现代浏览器。
2. **代理域名** `GET/HEAD /favicon.ico`：
   - 以 5 秒超时向源站的 `/favicon.ico` 发请求；
   - 仅当响应成功、`Content-Type` 为 `image/*`（或 `application/octet-stream`，按 `image/x-icon` 处理）且体积不超过 512 KB 时透传源站图标；
   - 否则（404、XML / HTML 响应、超时、网络错误等）回退返回项目内置的 `public/favicon.ico`（`Cache-Control: public, max-age=3600`）；
   - 没有绑定 `ASSETS` 时返回 `204 No Content`。
3. **重新生成图标**：

   ```bash
   npm run favicon   # scripts/build-favicon.mjs，纯 Node 生成 public/favicon.ico
   ```

   图形与 `public/favicon.svg` 一致（青绿色方块 + 深色双向箭头），修改脚本里的坐标或配色后重新运行即可。

> 如果 `dash.ohtoai.top` 之前已经缓存了失败结果（1 小时），部署修复后需等缓存过期或点手动刷新。

---

## 六、配置参考

### `wrangler.jsonc` 变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_HOST` | `proxy.ohtoai.top` | 管理后台域名（只填主机名，不含端口 / 协议）；本地开发不要覆盖 |
| `AUTH_ORIGIN` | `https://sso.ohtoai.top` | SSO 授权服务器 origin，必须与 `sso-auth` 的 `ISSUER` 一致 |
| `OAUTH_CLIENT_ID` | `proxy` | 在 SSO 注册的客户端 ID |
| `OAUTH_REDIRECT_URI` | `https://proxy.ohtoai.top/auth/callback` | 与注册的 `redirect_uri` 逐字符一致；本地在 `.dev.vars` 覆盖 |
| `OAUTH_SCOPES` | `openid profile email offline_access` | 请求的 scope；`offline_access` 用于刷新令牌 |
| `ROUTES` | 见 `wrangler.jsonc` | 默认路由表（JSON 字符串或对象）；KV 无记录时生效 |
| `CF_ACCOUNT_ID` | `56b7a606dea43d8763922a42d711c0b3` | Cloudflare 账户 ID；与 `CF_API_TOKEN` 一起启用自动绑定 |
| `WORKER_NAME` | `proxy` | 自动绑定自定义域名时使用的 Worker 名称 |

### Secrets

```bash
npx wrangler secret put OAUTH_CLIENT_SECRET   # SSO 客户端 secret
npx wrangler secret put INTERNAL_SECRET       # 与 sso-auth 的 INTERNAL_SECRET 相同
npx wrangler secret put CF_API_TOKEN          # 可选：自动绑定自定义域名（见上文权限）
```

### 仅本地 `.dev.vars`

| 变量 | 说明 |
| --- | --- |
| `SSO_ALLOW_PUBLIC_FALLBACK` | 设为 `true` 时，Service Binding 不可用（本地 `not connected` 或 503）会回退到公网 `AUTH_ORIGIN`；生产不要设置 |
| `ALLOWED_ORIGINS` | 逗号分隔的额外同源白名单（如 `http://127.0.0.1:8787`），用于本地 `wrangler dev` 下管理 API 写操作；生产不要设置 |

### 路由与端点总览

| 路径 | 鉴权 | 说明 |
| --- | --- | --- |
| 管理域名 `/` | 否 | 302 → `/admin` |
| 管理域名 `/admin`、`/admin/`、`/admin.html` | SSO 会话 | 管理页面；未登录 302 → `/auth/login?return_to=...` |
| `GET /auth/login` | 否 | 生成 state + PKCE，跳转 SSO `/authorize` |
| `GET /auth/callback` | 否 | 校验 state、换取令牌、调用 `/internal/validate`、签发 `proxy_session` |
| `GET/POST /auth/logout` | 否 | 删除本地会话并清除 Cookie，显示退出页 |
| `GET /healthz` | 否 | 存活探针，返回 `ok` |
| `GET /favicon.ico`、`/favicon.svg` | 否 | 管理站点图标 |
| 其他域名任意路径 | 否 | 按路由表反向代理 |

---

## 七、安全说明

- 浏览器只保存 `proxy_session` 随机 ID（`HttpOnly`、`SameSite=Lax`，HTTPS 下带 `Secure`，默认 7 天）；OAuth 访问令牌、刷新令牌与用户信息只保存在服务端 `ROUTES_KV`。
- `/token` 与 `/internal/validate` 通过 Service Binding 调用 `sso-auth`，生产环境不回退公网；访问令牌每 30 秒到期前自动刷新并轮换刷新令牌，SSO 撤销/重置密码后下次请求即失效。
- 管理 API 的写操作（`PUT` / `DELETE` / `POST`）校验同源 `Origin`；Cookie 为 `SameSite=Lax`。
- 管理页面与动态响应带严格 CSP、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy` 与 `X-Robots-Tag: noindex, nofollow`。
- 关闭 `workers_dev` 与预览地址，避免绕过仅绑定在自定义域名上的访问控制。
- 源站地址由已登录 SSO 的管理员维护，`/api/admin/test` 只能测试路由表中已有的域名，不接受任意 URL。
- 机密只通过 `wrangler secret` / `.dev.vars` 配置；`.dev.vars` 已被忽略。

---

## 八、故障排查

| 现象 | 排查 |
| --- | --- |
| 打开 `/admin` 显示「管理后台尚未配置」 | 按提示补齐缺失项：`OAUTH_CLIENT_SECRET`、`INTERNAL_SECRET` 用 `wrangler secret put` 设置；`ROUTES_KV` / `AUTH` 检查 `wrangler.jsonc` 绑定后重新部署 |
| 回调提示 `invalid_client` | `OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET` 与 SSO 注册结果不一致，或客户端 secret 被轮换 |
| 回调提示 `invalid_grant` / 重定向错误页 | `OAUTH_REDIRECT_URI` 与注册的 `redirect_uri` 不完全一致（协议、端口、路径） |
| 登录后回到 `/admin` 又跳登录 | 检查浏览器是否允许 Cookie、系统时间是否准确；本地开发确认访问的是 `127.0.0.1:8787` 且 `.dev.vars` 回调一致 |
| API 返回 `503 SSO_UNAVAILABLE` | `sso-auth` 不可用或 `INTERNAL_SECRET` 不一致；查看 `npm run tail` 日志 |
| 管理页面显示「尚未绑定 KV，只读模式」/ 保存返回 503 | 创建 KV 并确认 `wrangler.jsonc` 的 `ROUTES_KV` id 正确后重新部署 |
| 保存路由后访问新域名仍 404 | 该域名还没有作为自定义域名绑定到 `proxy` Worker：在管理后台点「绑定」（需配置 `CF_API_TOKEN`），或在 Cloudflare 控制台 Workers & Pages → proxy → Settings → Domains & Routes 添加 |
| 后台提示「自动绑定自定义域名未启用」 | 设置 Secret `CF_API_TOKEN`：`npx wrangler secret put CF_API_TOKEN`；`CF_ACCOUNT_ID` 与 `WORKER_NAME` 已在 `wrangler.jsonc` 中配置 |
| 绑定时报 `CF_AUTH_ERROR` / 权限不足 | API Token 缺少权限或 Zone 范围不对：参考「自动绑定自定义域名」表格补齐 `Workers Scripts:Edit`、`Workers Routes:Edit`、`DNS:Edit`、`Zone:Read`，并包含对应 Zone |
| 绑定弹窗提示已有 DNS 记录或已绑定其他 Worker | 域名已有 DNS 记录（如 GitHub Pages CNAME）或属于其他 Worker；确认覆盖后会自动替换并绑定，取消则保持原状 |
| 删除路由后域名绑定还在 | 确认已配置 `CF_API_TOKEN`；配置后删除路由 / 重命名 / 恢复默认会自动解绑，列表里也可以点「解绑」。未配置时需到 Cloudflare 控制台删除自定义域名 |
| 新域名返回 `404 未配置的域名: xxx` | Worker 收到了请求但路由表里没有这个域名：在管理后台添加并保存 |
| 修改路由后部分边缘节点短时间仍旧值 | Cloudflare KV 是最终一致的，通常很快同步 |
| 访问代理域名 `/favicon.ico` 拿到的是通用箭头图标 | 源站没有可用图标（404 / HTML / XML / 超时），已回退到内置图标；如源站有图标请检查其 `/favicon.ico` 是否返回图片类型 |
| `dash.ohtoai.top` 仍显示地球图标 | dash 会缓存失败结果 1 小时，等过期或在 dash 页面手动刷新 |
| 本地 `npm run dev` 访问 `/admin` 返回 404 | 检查是否在 `.dev.vars` 覆盖了 `ADMIN_HOST=127.0.0.1`；删除该行即可 |
| 本地登录提示无法连接 SSO | `.dev.vars` 中设置 `SSO_ALLOW_PUBLIC_FALLBACK=true`，并确认网络能访问 `sso.ohtoai.top` |

查看线上实时日志：

```bash
npm run tail
```

---

## 九、测试与 CI

```bash
npm test
```

`test/worker.test.js` 使用 `node:test` 与 `node:assert/strict`（只依赖 Node 内置模块），通过内存 KV、模拟 `ASSETS`、模拟 `AUTH` Service Binding 与 mock `fetch` 覆盖：

- 路由表校验与 `ROUTES` 解析
- 管理域名分流、静态资源、`/healthz`、未配置 SSO 时的 503 提示
- SSO 登录（PKCE / state / 一次性 state / issuer 校验 / 回调错误）、会话 Cookie、Bearer 鉴权、退出登录、认证服务不可用时的 503
- 管理 API 鉴权、同源校验、路由增删改查、KV 持久化与回退、空路由保存、连通性测试
- 路由配置的 60 秒 isolate 缓存（重复代理请求不重复读 KV，保存 / 重置后立即刷新）
- Cloudflare 自动绑定：新增域名、已存在 DNS 记录时的 409 冲突与 `force` 覆盖、已绑定跳过、Zone 未找到、权限错误降级展示
- Cloudflare 自动解绑：删除路由后 Detach、重复解绑幂等、仍在路由表 / 管理后台域名 / 其他 Worker 域名的保护
- 反向代理的路径 / 查询 / 请求体转发、Host 改写、Location 改写、Set-Cookie Domain 剥离、XML Content-Type 规范化、上游 502
- `/favicon.ico` 透传、octet-stream 处理、源站缺失 / HTML / 异常时回退内置 ICO、HEAD、无 ASSETS 时的 204
- `public/favicon.ico` 的 16 / 32 / 64 多尺寸 ICO 格式自检

`.github/workflows/ci.yml` 在推送到 `main` 与 Pull Request 时运行 `npm test`。

---

## 十、迁移与说明

- 原先是控制台直接新建的 `proxy` Worker，通过环境变量 `ROUTES` 配置路由；现在 `wrangler.jsonc` 的 `name` 与 `vars.ROUTES` 保持与原部署一致，`npm run deploy` 会平滑更新同一个 Worker。
- 自定义域名（`proxy.ohtoai.top`、`cos.ohtoai.top` 等）在 Cloudflare 中绑定和管理，不再写入 `wrangler.jsonc` 的 `routes`，避免部署时全量替换导致解绑。
- 原代码对 `content-type` 包含 `xml` 的响应一律改写，会误伤 `image/svg+xml` 等图片；现在只处理 `application/xml` 与 `text/xml`。
- 原代码只改写 `Location` 的 hostname 并清空端口；现在按访客访问的完整 `host`（含本地端口）重写。
- 管理后台的 SSO 客户端注册需要在部署前手动执行一次（见上文「部署」第 2 步）。

## License

[MIT](LICENSE)

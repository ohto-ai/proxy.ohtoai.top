import {
  CloudflareError,
  bindHost,
  cloudflareConfigured,
  listBoundHosts,
  unbindHost,
  workerNameFor,
} from "./cloudflare.js";
import {
  RouteConfigError,
  getRouteConfig,
  normalizeHost,
  parseEnvRoutes,
  resetRouteConfig,
  saveRouteConfig,
} from "./routes.js";
import { SsoClient, isLoopbackOrigin, normalizeOrigin, normalizeReturnTo } from "./sso.js";

const DEFAULT_ADMIN_HOST = "proxy.ohtoai.top";
const SESSION_COOKIE_NAME = "proxy_session";
const ROUTE_TEST_TIMEOUT_MS = 8_000;
const FAVICON_TIMEOUT_MS = 5_000;
const FAVICON_MAX_BYTES = 512 * 1024;
const USER_AGENT = "ohtoai-proxy/1.0 (+https://proxy.ohtoai.top)";

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' data: https://avatar.ohtoai.top; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const ASSET_TYPES = {
  "/admin.html": "text/html; charset=utf-8",
  "/admin.css": "text/css; charset=utf-8",
  "/admin.js": "text/javascript; charset=utf-8",
  "/theme.js": "text/javascript; charset=utf-8",
  "/favicon.ico": "image/x-icon",
  "/favicon.svg": "image/svg+xml",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const adminHost = adminHostFor(env);
    const host = normalizeHost(url.hostname);

    // Admin console lives on its own domain (proxy.ohtoai.top by default).
    if (host && host === adminHost) {
      return handleAdminHost(request, env, url);
    }

    return handleProxy(request, env, url, host);
  },
};

/* ------------------------------------------------------------------ */
/* Admin host                                                          */
/* ------------------------------------------------------------------ */

async function handleAdminHost(request, env, url) {
  const path = url.pathname;

  if (path === "/favicon.ico") {
    return serveAsset(request, env, "/favicon.ico", {
      cacheControl: "public, max-age=86400",
      contentType: "image/x-icon",
    });
  }
  if (path === "/favicon.svg") {
    return serveAsset(request, env, "/favicon.svg", {
      cacheControl: "public, max-age=86400",
      contentType: "image/svg+xml",
    });
  }
  if (path === "/healthz") {
    return text("ok\n", 200, { "cache-control": "no-store" });
  }
  if (path === "/") {
    return redirect("/admin", 302);
  }
  if (path === "/admin" || path === "/admin/" || path === "/admin.html") {
    return handleAdminPage(request, env, url);
  }
  if (path === "/admin.css" || path === "/admin.js" || path === "/theme.js") {
    return serveAsset(request, env, path, {
      cacheControl: "no-cache",
    });
  }
  if (path === "/auth/login") {
    return handleLogin(request, env, url);
  }
  if (path === "/auth/callback") {
    return handleCallback(request, env);
  }
  if (path === "/auth/logout") {
    return handleLogout(request, env);
  }
  if (path.startsWith("/api/admin/")) {
    return handleAdminApi(request, env, url);
  }
  if (path.startsWith("/api/")) {
    return json({ error: "接口不存在。" }, 404);
  }

  return text("Not found\n", 404, { "cache-control": "no-store" });
}

async function handleAdminPage(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return methodNotAllowed("GET, HEAD");
  }

  const missing = missingSsoConfig(env);
  if (missing.length > 0) {
    return configErrorPage(missing);
  }

  let auth;
  try {
    auth = await ssoFor(env).authenticate(request);
  } catch (error) {
    console.error("SSO 认证失败:", errorMessage(error));
    return htmlPage({
      title: "认证服务暂时不可用",
      heading: "认证服务暂时不可用",
      message: "无法连接 ohtoai SSO 完成登录校验，请稍后重试。",
      status: 503,
      links: [{ href: "/admin", label: "重试", primary: true }],
    });
  }

  if (!auth) {
    const returnTo = encodeURIComponent(`${url.pathname}${url.search}`);
    return redirect(`/auth/login?return_to=${returnTo}`, 302);
  }

  const requiredPermission = `${env.OAUTH_CLIENT_ID}:admin:access`;
  let allowed = false;
  try {
    allowed = await ssoFor(env).checkPermission(auth.accessToken, requiredPermission);
  } catch (error) {
    console.error("SSO 权限校验失败:", errorMessage(error));
    return htmlPage({
      title: "认证服务暂时不可用",
      heading: "认证服务暂时不可用",
      message: "无法向 ohtoai SSO 校验管理权限，请稍后重试。",
      status: 503,
      links: [{ href: "/admin", label: "重试", primary: true }],
    });
  }
  if (!allowed) {
    const response = htmlPage({
      title: "无权访问",
      heading: "无权访问管理后台",
      message: `当前账户${auth.user.email ? `（${auth.user.email}）` : ""}已登录，但没有管理后台权限，请联系管理员分配权限组。`,
      status: 403,
      links: [
        { href: "/auth/logout", label: "退出本地会话", primary: true },
        { href: `${normalizeOrigin(env.AUTH_ORIGIN)}/account`, label: "管理 SSO 账户", external: true },
      ],
    });
    return appendSetCookie(response, auth.setCookie);
  }

  const response = await serveAsset(request, env, "/admin.html", {
    cacheControl: "no-store",
    contentType: "text/html; charset=utf-8",
  });
  return appendSetCookie(response, auth.setCookie);
}

async function handleLogin(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return methodNotAllowed("GET, HEAD");
  }
  const missing = missingSsoConfig(env);
  if (missing.length > 0) return configErrorPage(missing);

  const returnTo = normalizeReturnTo(url.searchParams.get("return_to"), "/admin");
  try {
    return await ssoFor(env).beginLogin(returnTo);
  } catch (error) {
    console.error("发起 SSO 登录失败:", errorMessage(error));
    return htmlPage({
      title: "无法开始登录",
      heading: "无法开始登录",
      message: "SSO 服务暂时不可用，请稍后重试。",
      status: 503,
      links: [{ href: "/admin", label: "返回", primary: true }],
    });
  }
}

async function handleCallback(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return methodNotAllowed("GET, HEAD");
  }
  const missing = missingSsoConfig(env);
  if (missing.length > 0) return configErrorPage(missing);

  let result;
  try {
    result = await ssoFor(env).completeLogin(request);
  } catch (error) {
    console.error("SSO 回调处理失败:", errorMessage(error));
    return htmlPage({
      title: "登录失败",
      heading: "登录失败",
      message: "无法连接 SSO 授权服务器完成登录，请稍后重试。",
      status: 503,
      links: [
        { href: "/auth/login?return_to=%2Fadmin", label: "重新登录", primary: true },
      ],
    });
  }

  if (!result.ok) {
    const detail = result.description
      ? `${result.error}：${result.description}`
      : result.error;
    const response = htmlPage({
      title: "登录失败",
      heading: "登录失败",
      message: `登录未能完成（${detail}）。`,
      status: 400,
      links: [
        { href: "/auth/login?return_to=%2Fadmin", label: "重新登录", primary: true },
      ],
    });
    return withCookies(response, result.setCookies);
  }

  const headers = new Headers({ "cache-control": "no-store" });
  headers.set("location", normalizeReturnTo(result.returnTo, "/admin"));
  for (const cookie of result.setCookies || []) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

async function handleLogout(request, env) {
  if (request.method !== "GET" && request.method !== "POST") {
    return methodNotAllowed("GET, POST");
  }
  const missing = missingSsoConfig(env);
  if (missing.length > 0) return configErrorPage(missing);

  let cookie;
  try {
    cookie = await ssoFor(env).logout(request);
  } catch (error) {
    console.error("退出登录失败:", errorMessage(error));
    return htmlPage({
      title: "退出失败",
      heading: "退出失败",
      message: "无法清除本地会话，请稍后重试。",
      status: 503,
      links: [{ href: "/admin", label: "返回", primary: true }],
    });
  }

  const issuer = normalizeOrigin(env.AUTH_ORIGIN);
  const response = htmlPage({
    title: "已退出登录",
    heading: "已退出登录",
    message:
      "proxy.ohtoai.top 的本地会话已清除。认证中心 sso.ohtoai.top 的全局会话可能仍然有效，如需退出全部应用请前往 SSO 账户中心。",
    status: 200,
    links: [
      { href: "/auth/login?return_to=%2Fadmin", label: "使用 SSO 重新登录", primary: true },
      { href: `${issuer}/account`, label: "管理 SSO 账户", external: true },
    ],
  });
  return appendSetCookie(response, cookie);
}

/* ------------------------------------------------------------------ */
/* Admin API                                                           */
/* ------------------------------------------------------------------ */

async function handleAdminApi(request, env, url) {
  const missing = missingSsoConfig(env);
  if (missing.length > 0) {
    return json(
      {
        error: "SSO 尚未配置，无法使用管理后台。",
        code: "SSO_NOT_CONFIGURED",
        missing,
      },
      503,
    );
  }

  let auth;
  try {
    auth = await ssoFor(env).authenticate(request);
  } catch (error) {
    console.error("SSO 认证失败:", errorMessage(error));
    return json(
      { error: "认证服务暂时不可用，请稍后重试。", code: "SSO_UNAVAILABLE" },
      503,
    );
  }

  if (!auth) {
    return json(
      {
        error: "需要 ohtoai SSO 登录。",
        code: "AUTH_REQUIRED",
        loginUrl: "/auth/login?return_to=%2Fadmin",
      },
      401,
    );
  }

  const requiredPermission = `${env.OAUTH_CLIENT_ID}:admin:access`;
  let allowed = false;
  try {
    allowed = await ssoFor(env).checkPermission(auth.accessToken, requiredPermission);
  } catch (error) {
    console.error("SSO 权限校验失败:", errorMessage(error));
    return json(
      { error: "认证服务暂时不可用，请稍后重试。", code: "SSO_UNAVAILABLE" },
      503,
    );
  }
  if (!allowed) {
    return json(
      {
        error: `当前账户${auth.user.email ? `（${auth.user.email}）` : ""}已登录，但没有管理后台权限，请联系管理员分配权限组。`,
        code: "FORBIDDEN",
      },
      403,
    );
  }

  let response;
  if (url.pathname === "/api/admin/routes") {
    response = await handleRoutesApi(request, env, url, auth.user);
  } else if (url.pathname === "/api/admin/test") {
    response = await handleTestApi(request, env, url);
  } else if (url.pathname === "/api/admin/bind") {
    response = await handleBindApi(request, env, url);
  } else {
    response = json({ error: "接口不存在。" }, 404);
  }

  return appendSetCookie(response, auth.setCookie);
}

async function handleRoutesApi(request, env, url, user) {
  if (request.method === "GET" || request.method === "HEAD") {
    const state = await getRouteConfig(env);
    return json(await adminStatePayload(env, state, user));
  }

  if (request.method !== "PUT" && request.method !== "DELETE") {
    return json(
      { error: "仅支持 GET、PUT 和 DELETE 请求。" },
      405,
      { allow: "GET, HEAD, PUT, DELETE" },
    );
  }

  const originError = sameOriginCheck(request, url, env);
  if (originError) return originError;

  if (request.method === "DELETE") {
    try {
      await resetRouteConfig(env);
    } catch (error) {
      return routeErrorResponse(error);
    }
    const defaults = parseEnvRoutes(env.ROUTES);
    const hasDefaults = Object.keys(defaults).length > 0;
    return json(
      await adminStatePayload(
        env,
        {
          routes: defaults,
          updatedAt: null,
          source: hasDefaults ? "env" : "none",
          defaults,
          kvBound: Boolean(env.ROUTES_KV),
          kvError: false,
        },
        user,
      ),
    );
  }

  let body;
  try {
    const raw = await request.text();
    if (raw.length > 256 * 1024) {
      return json({ error: "请求内容过大。" }, 413);
    }
    body = JSON.parse(raw);
  } catch {
    return json({ error: "请求内容不是有效的 JSON。" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body) || !("routes" in body)) {
    return json({ error: "请求体必须是包含 routes 字段的 JSON 对象。" }, 400);
  }

  let record;
  try {
    record = await saveRouteConfig(env, body.routes, adminHostFor(env));
  } catch (error) {
    return routeErrorResponse(error);
  }

  return json(
    await adminStatePayload(
      env,
      {
        routes: record.routes,
        updatedAt: record.updatedAt,
        source: "kv",
        defaults: parseEnvRoutes(env.ROUTES),
        kvBound: true,
        kvError: false,
      },
      user,
    ),
  );
}

async function handleBindApi(request, env, url) {
  if (request.method !== "POST" && request.method !== "DELETE") {
    return json({ error: "仅支持 POST 和 DELETE 请求。" }, 405, {
      allow: "POST, DELETE",
    });
  }

  const originError = sameOriginCheck(request, url, env);
  if (originError) return originError;

  if (!cloudflareConfigured(env)) {
    return json(
      {
        error: "未配置 CF_API_TOKEN 与 CF_ACCOUNT_ID，无法自动绑定/解绑域名。",
        code: "CF_NOT_CONFIGURED",
      },
      503,
    );
  }

  let body;
  try {
    const raw = await request.text();
    if (raw.length > 4096) return json({ error: "请求内容过大。" }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: "请求内容不是有效的 JSON。" }, 400);
  }

  const host = normalizeHost(body && body.host);
  if (!host) return json({ error: "缺少有效的 host 参数。" }, 400);

  const config = await getRouteConfig(env);

  if (request.method === "DELETE") {
    if (host === adminHostFor(env)) {
      return json({ error: "不能解绑管理后台域名。" }, 400);
    }
    if (config.routes[host]) {
      return json({ error: "该域名仍在路由表中，请先删除对应路由。" }, 409);
    }
    try {
      const result = await unbindHost(env, host);
      if (result.conflict) {
        return json({ error: result.message, ...result }, 409);
      }
      return json(result);
    } catch (error) {
      if (error instanceof CloudflareError) {
        return json({ error: error.message, code: error.code }, error.status);
      }
      console.error("解绑自定义域名失败:", errorMessage(error));
      return json({ error: "解绑自定义域名失败，请稍后重试。" }, 500);
    }
  }

  if (!config.routes[host]) {
    return json({ error: "未找到该域名的路由，请先保存路由。" }, 404);
  }

  try {
    const result = await bindHost(env, host, {
      force: Boolean(body && body.force === true),
    });
    if (result.conflict) {
      return json({ error: result.message, ...result }, 409);
    }
    return json(result);
  } catch (error) {
    if (error instanceof CloudflareError) {
      return json({ error: error.message, code: error.code }, error.status);
    }
    console.error("绑定自定义域名失败:", errorMessage(error));
    return json({ error: "绑定自定义域名失败，请稍后重试。" }, 500);
  }
}

async function handleTestApi(request, env, url) {
  if (request.method !== "POST") {
    return json({ error: "仅支持 POST 请求。" }, 405, { allow: "POST" });
  }

  const originError = sameOriginCheck(request, url, env);
  if (originError) return originError;

  let body;
  try {
    const raw = await request.text();
    if (raw.length > 4096) return json({ error: "请求内容过大。" }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: "请求内容不是有效的 JSON。" }, 400);
  }

  const host = normalizeHost(body && body.host);
  if (!host) return json({ error: "缺少有效的 host 参数。" }, 400);

  const config = await getRouteConfig(env);
  const origin = config.routes[host];
  if (!origin) return json({ error: "未找到该域名的路由，请先保存再测试。" }, 404);

  const result = await probeOrigin(origin);
  return json({ host, origin, ...result });
}

async function probeOrigin(origin) {
  const originUrl = new URL(origin);
  const started = Date.now();
  try {
    const response = await fetch(`${origin}/`, {
      method: "GET",
      headers: {
        Host: originUrl.host,
        Accept: "*/*",
        "User-Agent": USER_AGENT,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(ROUTE_TEST_TIMEOUT_MS),
    });
    await cancelBody(response);
    const ms = Date.now() - started;
    return { ok: response.status < 500, status: response.status, ms };
  } catch (error) {
    const ms = Date.now() - started;
    const timedOut =
      error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ok: false, status: 0, ms, error: timedOut ? "timeout" : "unreachable" };
  }
}

async function adminStatePayload(env, state, user) {
  const payload = {
    user: {
      sub: user.sub || "",
      email: user.email || "",
      name: user.name || "",
    },
    adminHost: adminHostFor(env),
    source: state.source,
    kvBound: Boolean(state.kvBound),
    kvError: Boolean(state.kvError),
    updatedAt: state.updatedAt || null,
    routes: state.routes,
    defaults: state.defaults,
    cloudflare: {
      configured: cloudflareConfigured(env),
      workerName: workerNameFor(env),
      boundHosts: [],
      error: null,
    },
  };

  if (payload.cloudflare.configured) {
    try {
      payload.cloudflare.boundHosts = await listBoundHosts(env);
    } catch (error) {
      payload.cloudflare.error = errorMessage(error);
      console.error("读取 Cloudflare 自定义域名失败:", payload.cloudflare.error);
    }
  }

  return payload;
}

function routeErrorResponse(error) {
  if (error instanceof RouteConfigError) {
    return json({ error: error.message }, error.status);
  }
  console.error("路由配置操作失败:", errorMessage(error));
  return json({ error: "操作失败，请稍后重试。" }, 500);
}

function sameOriginCheck(request, url, env) {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.origin === url.origin) return null;
    // Local development: wrangler dev rewrites request.url to the route's
    // custom domain while the browser still sends Origin: http://127.0.0.1:8787.
    const allowed = String(env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (allowed.includes(parsed.origin)) return null;
  } catch {
    // Fall through to rejection.
  }
  return json({ error: "跨站请求被拒绝。" }, 403);
}

/* ------------------------------------------------------------------ */
/* Reverse proxy                                                       */
/* ------------------------------------------------------------------ */

async function handleProxy(request, env, url, host) {
  const config = await getRouteConfig(env);
  const origin = host ? config.routes[host] : undefined;

  if (!origin) {
    return text(`未配置的域名: ${host || url.hostname}`, 404, {
      "cache-control": "no-store",
    });
  }

  // Browsers (and dash.ohtoai.top's icon fetcher) always probe /favicon.ico.
  // Prefer the origin's real icon; otherwise fall back to proxy's own ICO
  // instead of leaking a 404/XML/HTML error body.
  if (
    url.pathname === "/favicon.ico" &&
    (request.method === "GET" || request.method === "HEAD")
  ) {
    return handleProxyFavicon(request, env, origin);
  }

  try {
    return await proxyRequest(request, url, origin);
  } catch (error) {
    console.error("代理请求失败:", host, url.pathname, errorMessage(error));
    return text("Bad Gateway: 无法连接源站。\n", 502, {
      "cache-control": "no-store",
    });
  }
}

async function proxyRequest(request, url, origin) {
  const targetUrl = origin + url.pathname + url.search;
  const originUrl = new URL(origin);

  const headers = new Headers(request.headers);
  headers.set("Host", originUrl.host);

  const init = {
    method: request.method,
    headers,
    redirect: "manual",
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }

  const response = await fetch(targetUrl, init);
  const respHeaders = new Headers(response.headers);

  // Rewrite redirects that point at the origin back to the proxy hostname.
  const location = respHeaders.get("location");
  if (location) {
    try {
      const locUrl = new URL(location, targetUrl);
      if (locUrl.hostname === originUrl.hostname) {
        locUrl.protocol = url.protocol;
        locUrl.host = url.host;
        respHeaders.set("location", locUrl.toString());
      }
    } catch {
      // Non-URL Location values are passed through unchanged.
    }
  }

  // Origin cookies use the origin's Domain; strip Domain so the browser
  // scopes them to the proxy hostname instead of rejecting them.
  rewriteResponseCookies(respHeaders);

  // Normalise XML responses (e.g. COS error pages) to UTF-8, but leave
  // image/svg+xml and application/xhtml+xml untouched.
  const contentType = respHeaders.get("content-type");
  if (isPlainXmlContentType(contentType)) {
    respHeaders.set("content-type", "application/xml; charset=utf-8");
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: respHeaders,
  });
}

async function handleProxyFavicon(request, env, origin) {
  const originUrl = new URL(origin);
  let response = null;

  try {
    response = await fetch(`${origin}/favicon.ico`, {
      method: "GET",
      headers: {
        Host: originUrl.host,
        Accept: "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.2",
        "User-Agent": request.headers.get("user-agent") || USER_AGENT,
      },
      redirect: "follow",
      signal: AbortSignal.timeout(FAVICON_TIMEOUT_MS),
    });
  } catch {
    response = null;
  }

  if (response) {
    const rawType = (response.headers.get("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    let contentType = rawType;
    if (!contentType.startsWith("image/") && contentType === "application/octet-stream") {
      contentType = "image/x-icon";
    }

    const declaredLength = Number(response.headers.get("content-length"));
    const withinLimit =
      !Number.isFinite(declaredLength) || declaredLength <= FAVICON_MAX_BYTES;

    if (response.ok && contentType.startsWith("image/") && withinLimit) {
      const outHeaders = new Headers({
        "content-type": contentType,
        "cache-control":
          response.headers.get("cache-control") || "public, max-age=86400",
        "x-content-type-options": "nosniff",
      });
      const length = response.headers.get("content-length");
      if (length) outHeaders.set("content-length", length);

      if (request.method === "HEAD") {
        await cancelBody(response);
        return new Response(null, { status: response.status, headers: outHeaders });
      }
      return new Response(response.body, {
        status: response.status,
        headers: outHeaders,
      });
    }
    await cancelBody(response);
  }

  return fallbackFavicon(request, env);
}

async function fallbackFavicon(request, env) {
  if (env.ASSETS) {
    try {
      const assetUrl = new URL("/favicon.ico", request.url);
      const assetRequest = new Request(assetUrl.toString(), {
        method: request.method === "HEAD" ? "HEAD" : "GET",
      });
      const asset = await env.ASSETS.fetch(assetRequest);
      if (asset.ok) {
        const headers = new Headers({
          "content-type": "image/x-icon",
          "cache-control": "public, max-age=3600",
          "x-content-type-options": "nosniff",
        });
        const length = asset.headers.get("content-length");
        if (length) headers.set("content-length", length);
        return new Response(request.method === "HEAD" ? null : asset.body, {
          status: 200,
          headers,
        });
      }
      await cancelBody(asset);
    } catch (error) {
      console.error("读取默认 favicon 失败:", errorMessage(error));
    }
  }
  return new Response(null, {
    status: 204,
    headers: { "cache-control": "public, max-age=300" },
  });
}

function rewriteResponseCookies(headers) {
  const cookies =
    typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  if (!cookies || cookies.length === 0) return;

  headers.delete("set-cookie");
  for (const cookie of cookies) {
    const parts = cookie.split(";");
    const kept = [parts[0]];
    for (const part of parts.slice(1)) {
      const name = part.split("=")[0].trim().toLowerCase();
      if (name === "domain") continue;
      kept.push(part);
    }
    headers.append("set-cookie", kept.join(";"));
  }
}

function isPlainXmlContentType(value) {
  if (!value) return false;
  const mime = value.split(";")[0].trim().toLowerCase();
  return mime === "application/xml" || mime === "text/xml";
}

/* ------------------------------------------------------------------ */
/* SSO helpers                                                         */
/* ------------------------------------------------------------------ */

function adminHostFor(env) {
  return normalizeHost(env.ADMIN_HOST) || DEFAULT_ADMIN_HOST;
}

function ssoFor(env) {
  return new SsoClient(
    {
      SESSIONS: env.ROUTES_KV,
      AUTH: env.AUTH ? { fetch: (request) => env.AUTH.fetch(request) } : undefined,
      INTERNAL_SECRET: env.INTERNAL_SECRET,
    },
    {
      issuer: env.AUTH_ORIGIN,
      clientId: env.OAUTH_CLIENT_ID,
      clientSecret: env.OAUTH_CLIENT_SECRET,
      redirectUri: env.OAUTH_REDIRECT_URI,
      scopes: (env.OAUTH_SCOPES || "openid profile email offline_access")
        .split(/\s+/)
        .filter(Boolean),
      sessionCookieName: SESSION_COOKIE_NAME,
      allowPublicFallback: env.SSO_ALLOW_PUBLIC_FALLBACK === "true",
    },
  );
}

function missingSsoConfig(env) {
  const missing = [];
  if (!env.AUTH_ORIGIN) missing.push("AUTH_ORIGIN");
  if (!env.OAUTH_CLIENT_ID) missing.push("OAUTH_CLIENT_ID");
  if (!env.OAUTH_CLIENT_SECRET) missing.push("OAUTH_CLIENT_SECRET");
  if (!env.OAUTH_REDIRECT_URI) missing.push("OAUTH_REDIRECT_URI");
  if (!env.INTERNAL_SECRET) missing.push("INTERNAL_SECRET");
  if (!env.ROUTES_KV) missing.push("ROUTES_KV (KV binding)");

  const allowFallback =
    env.SSO_ALLOW_PUBLIC_FALLBACK === "true" || isLoopbackOrigin(env.AUTH_ORIGIN);
  if (!env.AUTH && !allowFallback) missing.push("AUTH (Service Binding → sso-auth)");
  return missing;
}

/* ------------------------------------------------------------------ */
/* Assets & response helpers                                           */
/* ------------------------------------------------------------------ */

async function serveAsset(request, env, assetPath, options = {}) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return methodNotAllowed("GET, HEAD");
  }
  if (!env.ASSETS) {
    return text("Not found\n", 404, { "cache-control": "no-store" });
  }

  const headers = new Headers();
  for (const name of ["if-none-match", "if-modified-since"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  const assetUrl = new URL(assetPath, request.url);
  let response;
  try {
    response = await env.ASSETS.fetch(
      new Request(assetUrl.toString(), { method: request.method, headers }),
    );
  } catch (error) {
    console.error("读取静态资源失败:", assetPath, errorMessage(error));
    return text("Internal Server Error\n", 500, { "cache-control": "no-store" });
  }

  const outHeaders = new Headers(response.headers);
  outHeaders.set(
    "content-type",
    options.contentType || ASSET_TYPES[assetPath] || "application/octet-stream",
  );
  if (options.cacheControl) outHeaders.set("cache-control", options.cacheControl);
  if (options.security !== false) applySecurityHeaders(outHeaders);

  return new Response(request.method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: outHeaders,
  });
}

function json(body, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  for (const [name, value] of Object.entries(extraHeaders)) {
    headers.set(name, value);
  }
  applySecurityHeaders(headers);
  return new Response(JSON.stringify(body), { status, headers });
}

function text(body, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    "content-type": "text/plain; charset=utf-8",
    ...extraHeaders,
  });
  return new Response(body, { status, headers });
}

function redirect(location, status = 302) {
  return new Response(null, {
    status,
    headers: { location, "cache-control": "no-store" },
  });
}

function methodNotAllowed(allow) {
  return text("Method Not Allowed\n", 405, {
    allow,
    "cache-control": "no-store",
  });
}

function applySecurityHeaders(headers) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
}

function appendSetCookie(response, cookie) {
  if (!cookie) return response;
  const headers = new Headers(response.headers);
  headers.append("set-cookie", cookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function withCookies(response, cookies) {
  if (!cookies || cookies.length === 0) return response;
  const headers = new Headers(response.headers);
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function htmlPage({ title, heading, message, status = 200, links = [] }) {
  const linkHtml = links
    .map((link) => {
      const external = link.external
        ? ' target="_blank" rel="noopener noreferrer"'
        : "";
      const className = link.primary ? ' class="primary"' : "";
      return `<a${className} href="${escapeHtml(link.href)}"${external}>${escapeHtml(link.label)}</a>`;
    })
    .join("");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} · OhtoAi Proxy</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#07090c;color:#eef1f6;font:15px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}
main{width:min(540px,100%);padding:32px;border:1px solid rgba(255,255,255,.12);background:rgba(12,15,21,.86)}
h1{margin:0 0 12px;font-size:24px;letter-spacing:-.02em}
p{margin:0;color:#a4adbb}
nav{display:flex;flex-wrap:wrap;gap:10px;margin-top:22px}
a{display:inline-flex;align-items:center;padding:9px 16px;border:1px solid rgba(255,255,255,.18);color:inherit;text-decoration:none;font-size:13px}
a.primary{border-color:#5eead4;background:#5eead4;color:#042f2e;font-weight:600}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(heading)}</h1>
<p>${escapeHtml(message)}</p>
${linkHtml ? `<nav>${linkHtml}</nav>` : ""}
</main>
</body>
</html>`;

  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  applySecurityHeaders(headers);
  // Inline <style> in this tiny standalone page needs 'unsafe-inline'.
  headers.set(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  return new Response(html, { status, headers });
}

function configErrorPage(missing) {
  return htmlPage({
    title: "管理后台尚未配置",
    heading: "管理后台尚未配置",
    message: `缺少以下配置：${missing.join("、")}。请按 README 的 SSO 接入步骤完成后重新部署。`,
    status: 503,
    links: [{ href: "/healthz", label: "健康检查" }],
  });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation failures.
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

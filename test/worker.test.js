import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import worker from "../src/index.js";
import { clearCloudflareCache } from "../src/cloudflare.js";
import {
  ROUTES_KEY,
  clearRouteCache,
  normalizeHost,
  normalizeOrigin,
  parseEnvRoutes,
  validateRouteMap,
} from "../src/routes.js";

const FAVICON_BYTES = readFileSync(new URL("../public/favicon.ico", import.meta.url));
const ADMIN_HOST = "proxy.ohtoai.top";
const AUTH_ORIGIN = "https://sso.ohtoai.top";

class MemoryKV {
  constructor() {
    this.store = new Map();
  }
  async get(key) {
    return this.store.has(key) ? this.store.get(key) : null;
  }
  async put(key, value) {
    this.store.set(key, String(value));
  }
  async delete(key) {
    this.store.delete(key);
  }
}

const ASSET_FILES = new Map([
  ["/admin.html", { type: "text/html; charset=utf-8", body: Buffer.from("<!doctype html><html><body>admin</body></html>") }],
  ["/admin.css", { type: "text/css; charset=utf-8", body: Buffer.from("body{}") }],
  ["/admin.js", { type: "text/javascript; charset=utf-8", body: Buffer.from("console.log(1);") }],
  ["/theme.js", { type: "text/javascript; charset=utf-8", body: Buffer.from("") }],
  ["/favicon.ico", { type: "image/x-icon", body: FAVICON_BYTES }],
  ["/favicon.svg", { type: "image/svg+xml", body: Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"/>") }],
]);

function createAssets() {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      const file = ASSET_FILES.get(url.pathname);
      if (!file) return new Response("Not Found\n", { status: 404 });
      const etag = `"v-${url.pathname}"`;
      const headers = new Headers({
        "content-type": file.type,
        "content-length": String(file.body.length),
        etag,
      });
      if (request.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(request.method === "HEAD" ? null : file.body, {
        status: 200,
        headers,
      });
    },
  };
}

function createAuthBinding(env, options = {}) {
  const calls = [];
  const accessToken = options.accessToken || "access-1";

  return {
    calls,
    async fetch(request) {
      const url = new URL(request.url);
      calls.push({ path: url.pathname, method: request.method, request });

      if (url.pathname === "/token") {
        if (options.tokenStatus && options.tokenStatus !== 200) {
          return Response.json({ error: "server_error" }, { status: options.tokenStatus });
        }
        const body = new URLSearchParams(await request.text());
        if (body.get("grant_type") !== "authorization_code") {
          return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
        }
        if (body.get("code") !== "good-code") {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        if (body.get("client_secret") !== env.OAUTH_CLIENT_SECRET) {
          return Response.json({ error: "invalid_client" }, { status: 401 });
        }
        if (body.get("redirect_uri") !== env.OAUTH_REDIRECT_URI) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        if (!body.get("code_verifier")) {
          return Response.json({ error: "invalid_request" }, { status: 400 });
        }
        return Response.json({
          access_token: accessToken,
          refresh_token: "refresh-1",
          token_type: "Bearer",
          expires_in: 900,
          scope: env.OAUTH_SCOPES,
        });
      }

      if (url.pathname === "/internal/validate") {
        if (options.validateError) throw new Error("auth service down");
        if (request.headers.get("x-internal-secret") !== env.INTERNAL_SECRET) {
          return Response.json({ active: false }, { status: 403 });
        }
        if (request.headers.get("authorization") !== `Bearer ${accessToken}`) {
          return Response.json({ active: false }, { status: 401 });
        }
        return Response.json({
          active: true,
          sub: "sub-1",
          email: "me@ohtoai.top",
          name: "OhtoAi",
          scope: env.OAUTH_SCOPES,
          permissions:
            options.permissionAllowed === false
              ? []
              : [`${env.OAUTH_CLIENT_ID}:admin:access`],
          exp: Math.floor(Date.now() / 1000) + 900,
        });
      }

      if (url.pathname === "/internal/check-permission") {
        if (options.checkError) throw new Error("auth service down");
        if (request.headers.get("x-internal-secret") !== env.INTERNAL_SECRET) {
          return Response.json({ active: false, allowed: false }, { status: 403 });
        }
        if (request.headers.get("authorization") !== `Bearer ${accessToken}`) {
          return Response.json({ active: false, allowed: false }, { status: 401 });
        }
        const body = await request.json().catch(() => ({}));
        const required = `${env.OAUTH_CLIENT_ID}:admin:access`;
        const allowed = options.permissionAllowed !== false && body.permission === required;
        return Response.json({
          active: true,
          allowed,
          sub: "sub-1",
          permissions: allowed ? [required] : [],
        });
      }

      return new Response("Not Found", { status: 404 });
    },
  };
}

function createEnv(overrides = {}, authOptions = {}) {
  clearRouteCache();
  clearCloudflareCache();
  const kv = new MemoryKV();
  const assets = createAssets();
  const env = {
    ADMIN_HOST,
    ROUTES: JSON.stringify({
      "cos.ohtoai.top": "https://album-1255316209.cos.ap-shanghai.myqcloud.com",
      "con.xcon.ohtoai.top": "http://xcon.top:8797",
    }),
    ROUTES_KV: kv,
    ASSETS: assets,
    AUTH_ORIGIN,
    OAUTH_CLIENT_ID: "proxy",
    OAUTH_CLIENT_SECRET: "client-secret",
    OAUTH_REDIRECT_URI: "https://proxy.ohtoai.top/auth/callback",
    OAUTH_SCOPES: "openid profile email offline_access",
    INTERNAL_SECRET: "internal-secret",
    ...overrides,
  };
  if (!Object.prototype.hasOwnProperty.call(overrides, "AUTH")) {
    env.AUTH = createAuthBinding(env, authOptions);
  }
  return { env, kv, assets };
}

function adminRequest(path, init = {}, host = ADMIN_HOST) {
  return new Request(`https://${host}${path}`, init);
}

function hostRequest(host, path, init = {}) {
  return new Request(`https://${host}${path}`, init);
}

function withCookie(request, cookie) {
  const headers = new Headers(request.headers);
  if (cookie) headers.set("cookie", cookie);
  return new Request(request, { headers });
}

async function login(env) {
  const loginRes = await worker.fetch(
    adminRequest("/auth/login?return_to=%2Fadmin"),
    env,
  );
  assert.equal(loginRes.status, 302);
  const authorizeUrl = new URL(loginRes.headers.get("location"));
  assert.equal(authorizeUrl.origin, AUTH_ORIGIN);
  const state = authorizeUrl.searchParams.get("state");
  const stateCookie = loginRes.headers
    .getSetCookie()
    .find((value) => value.startsWith("proxy_session_state="))
    .split(";")[0];

  const callbackRes = await worker.fetch(
    adminRequest(
      `/auth/callback?code=good-code&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(AUTH_ORIGIN)}`,
      { headers: { cookie: stateCookie } },
    ),
    env,
  );
  assert.equal(callbackRes.status, 303);
  const sessionCookie = callbackRes.headers
    .getSetCookie()
    .find((value) => value.startsWith("proxy_session="))
    .split(";")[0];

  return {
    authorizeUrl,
    callbackRes,
    sessionCookie,
    state,
    stateCookie,
    loginRes,
  };
}

function mockGlobalFetch(t, handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push({ url, init, headers: new Headers(init.headers || {}) });
    return handler(url, init, calls.length - 1);
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

/* ------------------------------------------------------------------ */
/* Route config helpers                                                */
/* ------------------------------------------------------------------ */

test("normalizeHost / normalizeOrigin", () => {
  assert.equal(normalizeHost("  COS.OhtoAi.Top. "), "cos.ohtoai.top");
  assert.equal(normalizeHost("bad host"), "");
  assert.equal(normalizeHost("host:8080"), "");
  assert.equal(normalizeHost("https://a.com"), "");

  assert.equal(normalizeOrigin("http://xcon.top:8797"), "http://xcon.top:8797");
  assert.equal(normalizeOrigin("https://example.com/"), "https://example.com");
  assert.equal(normalizeOrigin("https://example.com/base/"), "https://example.com/base");
  assert.equal(normalizeOrigin("ftp://example.com"), "");
  assert.equal(normalizeOrigin("https://user:pass@example.com"), "");
  assert.equal(normalizeOrigin("https://example.com/?q=1"), "");
  assert.equal(normalizeOrigin("https://example.com/#top"), "");
  assert.equal(normalizeOrigin("not a url"), "");
});

test("parseEnvRoutes accepts JSON strings, objects, and drops invalid entries", () => {
  assert.deepEqual(
    parseEnvRoutes('{"A.example.com":"https://a.example.com/","bad host":"https://x"}'),
    { "a.example.com": "https://a.example.com" },
  );
  assert.deepEqual(
    parseEnvRoutes({ "b.example.com": "http://b.example.com:8080" }),
    { "b.example.com": "http://b.example.com:8080" },
  );
  assert.deepEqual(parseEnvRoutes(""), {});
  assert.deepEqual(parseEnvRoutes("{not json"), {});
  assert.deepEqual(parseEnvRoutes(["nope"]), {});
});

test("validateRouteMap rejects invalid input", () => {
  assert.match(
    validateRouteMap({ "proxy.ohtoai.top": "https://example.com" }, ADMIN_HOST).error,
    /管理后台/,
  );
  assert.match(
    validateRouteMap({ "a.example.com": "ftp://example.com" }).error,
    /源站地址无效/,
  );
  assert.match(
    validateRouteMap({ "bad host": "https://example.com" }).error,
    /域名无效/,
  );
  assert.match(
    validateRouteMap({ "a.example.com": "https://a.example.com", "A.example.com": "https://b.example.com" }).error,
    /域名重复/,
  );
  assert.match(validateRouteMap([]).error, /JSON 对象/);

  assert.deepEqual(
    validateRouteMap(
      { "a.example.com": " https://a.example.com/ " },
      ADMIN_HOST,
    ),
    { routes: { "a.example.com": "https://a.example.com" } },
  );
});

/* ------------------------------------------------------------------ */
/* Admin host basics                                                   */
/* ------------------------------------------------------------------ */

test("admin host redirects / to /admin and serves /healthz", async () => {
  const { env } = createEnv();
  const root = await worker.fetch(adminRequest("/"), env);
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/admin");

  const health = await worker.fetch(adminRequest("/healthz"), env);
  assert.equal(health.status, 200);
  assert.equal(await health.text(), "ok\n");
});

test("admin favicon and static assets are served with correct types", async () => {
  const { env } = createEnv();
  const favicon = await worker.fetch(adminRequest("/favicon.ico"), env);
  assert.equal(favicon.status, 200);
  assert.equal(favicon.headers.get("content-type"), "image/x-icon");
  assert.equal(favicon.headers.get("cache-control"), "public, max-age=86400");
  const bytes = new Uint8Array(await favicon.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [0, 0, 1, 0]);

  const css = await worker.fetch(adminRequest("/admin.css"), env);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");

  const head = await worker.fetch(adminRequest("/favicon.ico", { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  assert.equal(head.body, null);

  const post = await worker.fetch(adminRequest("/favicon.ico", { method: "POST" }), env);
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
});

test("unauthenticated /admin redirects to SSO login; other admin paths 404", async () => {
  const { env } = createEnv();

  const page = await worker.fetch(adminRequest("/admin"), env);
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/auth/login?return_to=%2Fadmin");

  const pageWithQuery = await worker.fetch(adminRequest("/admin?tab=routes"), env);
  assert.equal(
    pageWithQuery.headers.get("location"),
    "/auth/login?return_to=%2Fadmin%3Ftab%3Droutes",
  );

  const unknown = await worker.fetch(adminRequest("/nope"), env);
  assert.equal(unknown.status, 404);

  const api = await worker.fetch(adminRequest("/api/nope"), env);
  assert.equal(api.status, 404);
  assert.equal(api.headers.get("content-type"), "application/json; charset=utf-8");
});

test("admin page reports missing SSO configuration instead of redirecting", async () => {
  const { env } = createEnv({ OAUTH_CLIENT_SECRET: "", INTERNAL_SECRET: "" });

  const page = await worker.fetch(adminRequest("/admin"), env);
  assert.equal(page.status, 503);
  const html = await page.text();
  assert.match(html, /OAUTH_CLIENT_SECRET/);
  assert.match(html, /INTERNAL_SECRET/);

  const api = await worker.fetch(adminRequest("/api/admin/routes"), env);
  assert.equal(api.status, 503);
  const payload = await api.json();
  assert.equal(payload.code, "SSO_NOT_CONFIGURED");
  assert.ok(payload.missing.includes("OAUTH_CLIENT_SECRET"));
});

test("missing AUTH service binding requires explicit local fallback", async () => {
  const { env } = createEnv({ AUTH: undefined });

  const page = await worker.fetch(adminRequest("/admin"), env);
  assert.equal(page.status, 503);
  assert.match(await page.text(), /AUTH/);
});

/* ------------------------------------------------------------------ */
/* SSO login / logout                                                  */
/* ------------------------------------------------------------------ */

test("SSO login flow: authorize redirect, PKCE callback, session cookie, logout", async (t) => {
  const { env, kv } = createEnv();
  const { authorizeUrl, callbackRes, sessionCookie, loginRes } = await login(env);

  assert.equal(authorizeUrl.searchParams.get("client_id"), "proxy");
  assert.equal(
    authorizeUrl.searchParams.get("redirect_uri"),
    "https://proxy.ohtoai.top/auth/callback",
  );
  assert.equal(authorizeUrl.searchParams.get("response_type"), "code");
  assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
  assert.ok((authorizeUrl.searchParams.get("code_challenge") || "").length > 20);
  assert.match(authorizeUrl.searchParams.get("scope"), /offline_access/);

  const stateSetCookie = loginRes.headers.getSetCookie()[0];
  assert.match(stateSetCookie, /HttpOnly/);
  assert.match(stateSetCookie, /SameSite=Lax/);
  assert.match(stateSetCookie, /Secure/);
  assert.match(stateSetCookie, /Max-Age=600/);

  assert.equal(callbackRes.headers.get("location"), "/admin");
  const cookies = callbackRes.headers.getSetCookie();
  const sessionSetCookie = cookies.find((value) => value.startsWith("proxy_session="));
  assert.match(sessionSetCookie, /HttpOnly/);
  assert.match(sessionSetCookie, /SameSite=Lax/);
  assert.match(sessionSetCookie, /Secure/);
  assert.match(sessionSetCookie, /Max-Age=604800/);
  assert.ok(
    cookies.some((value) => value.startsWith("proxy_session_state=") && /Max-Age=0/.test(value)),
    "state cookie should be cleared",
  );

  // One-time state is removed and a session is stored in KV.
  const keys = [...kv.store.keys()];
  assert.ok(keys.some((key) => key.startsWith("sso_session:")));
  assert.ok(!keys.some((key) => key.startsWith("sso_state:")));

  const authCalls = env.AUTH.calls.map((call) => call.path);
  assert.ok(authCalls.includes("/token"));
  assert.ok(authCalls.includes("/internal/validate"));

  // Authenticated admin page renders the shell with security headers.
  const page = await worker.fetch(
    withCookie(adminRequest("/admin"), sessionCookie),
    env,
  );
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.match(await page.text(), /admin/);

  // API works with the session cookie.
  const api = await worker.fetch(
    withCookie(adminRequest("/api/admin/routes"), sessionCookie),
    env,
  );
  assert.equal(api.status, 200);
  const state = await api.json();
  assert.equal(state.user.email, "me@ohtoai.top");
  assert.equal(state.user.name, "OhtoAi");
  assert.equal(state.source, "env");
  assert.equal(state.kvBound, true);
  assert.deepEqual(Object.keys(state.routes).sort(), ["con.xcon.ohtoai.top", "cos.ohtoai.top"]);

  // Logout clears the cookie and deletes the server-side session.
  const logout = await worker.fetch(
    withCookie(adminRequest("/auth/logout"), sessionCookie),
    env,
  );
  assert.equal(logout.status, 200);
  assert.match(await logout.text(), /已退出登录/);
  const cleared = logout.headers.getSetCookie().find((value) => value.startsWith("proxy_session="));
  assert.match(cleared, /Max-Age=0/);
  assert.ok(![...kv.store.keys()].some((key) => key.startsWith("sso_session:")));

  const afterLogout = await worker.fetch(
    withCookie(adminRequest("/api/admin/routes"), sessionCookie),
    env,
  );
  assert.equal(afterLogout.status, 401);
});

test("SSO callback rejects invalid state and OAuth errors", async () => {
  const { env } = createEnv();

  async function startLogin() {
    const loginRes = await worker.fetch(adminRequest("/auth/login"), env);
    const state = new URL(loginRes.headers.get("location")).searchParams.get("state");
    const stateCookie = loginRes.headers
      .getSetCookie()
      .find((value) => value.startsWith("proxy_session_state="))
      .split(";")[0];
    return { state, stateCookie };
  }

  const first = await startLogin();
  const badState = await worker.fetch(
    adminRequest(`/auth/callback?code=good-code&state=wrong`, {
      headers: { cookie: first.stateCookie },
    }),
    env,
  );
  assert.equal(badState.status, 400);
  assert.match(await badState.text(), /invalid_state/);

  const noCookie = await worker.fetch(
    adminRequest(`/auth/callback?code=good-code&state=${encodeURIComponent(first.state)}`),
    env,
  );
  assert.equal(noCookie.status, 400);

  // Each callback that passes the state check consumes the one-time state,
  // so every remaining case starts a fresh login.
  const second = await startLogin();
  const badIssuer = await worker.fetch(
    adminRequest(`/auth/callback?code=good-code&state=${encodeURIComponent(second.state)}&iss=${encodeURIComponent("https://evil.example")}`, {
      headers: { cookie: second.stateCookie },
    }),
    env,
  );
  assert.equal(badIssuer.status, 400);
  assert.match(await badIssuer.text(), /invalid_issuer/);

  const third = await startLogin();
  const oauthError = await worker.fetch(
    adminRequest(`/auth/callback?error=access_denied&error_description=nope&state=${encodeURIComponent(third.state)}`, {
      headers: { cookie: third.stateCookie },
    }),
    env,
  );
  assert.equal(oauthError.status, 400);
  assert.match(await oauthError.text(), /access_denied/);
});

test("SSO unavailable returns 503 instead of redirect loop", async () => {
  const { env } = createEnv({}, { validateError: true });

  // A stored session whose validation endpoint is down yields 503.
  await env.ROUTES_KV.put(
    "sso_session:known-session",
    JSON.stringify({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Math.floor(Date.now() / 1000) + 900,
      user: { sub: "sub-1", email: "me@ohtoai.top", scope: "openid" },
      createdAt: Date.now(),
    }),
  );

  const page = await worker.fetch(
    adminRequest("/admin", { headers: { cookie: "proxy_session=known-session" } }),
    env,
  );
  assert.equal(page.status, 503);
  assert.match(await page.text(), /认证服务暂时不可用/);

  const api = await worker.fetch(
    adminRequest("/api/admin/routes", {
      headers: { cookie: "proxy_session=known-session" },
    }),
    env,
  );
  assert.equal(api.status, 503);
  assert.equal((await api.json()).code, "SSO_UNAVAILABLE");
});

test("Bearer token authentication is supported for API clients", async () => {
  const { env } = createEnv();
  const api = await worker.fetch(
    adminRequest("/api/admin/routes", {
      headers: { authorization: "Bearer access-1" },
    }),
    env,
  );
  assert.equal(api.status, 200);
  assert.equal((await api.json()).user.email, "me@ohtoai.top");
});

test("return_to is restricted to same-origin paths", async () => {
  const { env } = createEnv();
  const external = await worker.fetch(
    adminRequest(`/auth/login?return_to=${encodeURIComponent("https://evil.example/")}`),
    env,
  );
  assert.equal(external.status, 302);
  assert.equal(
    new URL(external.headers.get("location")).searchParams.get("redirect_uri"),
    "https://proxy.ohtoai.top/auth/callback",
  );

  // Complete login and verify returnTo falls back to /admin.
  const authorizeUrl = new URL(external.headers.get("location"));
  const state = authorizeUrl.searchParams.get("state");
  const stateCookie = external.headers
    .getSetCookie()
    .find((value) => value.startsWith("proxy_session_state="))
    .split(";")[0];
  const callback = await worker.fetch(
    adminRequest(`/auth/callback?code=good-code&state=${encodeURIComponent(state)}`, {
      headers: { cookie: stateCookie },
    }),
    env,
  );
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get("location"), "/admin");
});

/* ------------------------------------------------------------------ */
/* Admin routes API                                                    */
/* ------------------------------------------------------------------ */

test("admin routes API requires authentication", async () => {
  const { env } = createEnv();
  const res = await worker.fetch(adminRequest("/api/admin/routes"), env);
  assert.equal(res.status, 401);
  const payload = await res.json();
  assert.equal(payload.code, "AUTH_REQUIRED");
  assert.equal(payload.loginUrl, "/auth/login?return_to=%2Fadmin");
});

test("admin routes API: GET, PUT, validation, reset", async () => {
  const { env, kv } = createEnv();
  const { sessionCookie } = await login(env);

  const put = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          origin: "https://proxy.ohtoai.top",
        },
        body: JSON.stringify({
          routes: {
            "cos.ohtoai.top": "https://new-origin.example/base/",
            "new.ohtoai.top": "http://new-origin.example:8080",
          },
        }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(put.status, 200);
  const state = await put.json();
  assert.equal(state.source, "kv");
  assert.deepEqual(state.routes, {
    "cos.ohtoai.top": "https://new-origin.example/base",
    "new.ohtoai.top": "http://new-origin.example:8080",
  });
  assert.equal(state.defaults["con.xcon.ohtoai.top"], "http://xcon.top:8797");
  assert.ok(state.updatedAt);

  const stored = JSON.parse(kv.store.get(ROUTES_KEY));
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.routes, state.routes);

  const get = await worker.fetch(
    withCookie(adminRequest("/api/admin/routes"), sessionCookie),
    env,
  );
  const reloaded = await get.json();
  assert.equal(reloaded.source, "kv");
  assert.deepEqual(reloaded.routes, state.routes);

  const crossOrigin = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        headers: { origin: "https://evil.example" },
        body: JSON.stringify({ routes: {} }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(crossOrigin.status, 403);

  const invalid = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        body: JSON.stringify({ routes: { "bad host": "https://x.example" } }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /域名无效/);

  const adminHost = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        body: JSON.stringify({ routes: { "proxy.ohtoai.top": "https://x.example" } }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(adminHost.status, 400);
  assert.match((await adminHost.json()).error, /管理后台/);

  const badBody = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        body: "not-json",
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(badBody.status, 400);

  const missingField = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        body: JSON.stringify({ other: {} }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(missingField.status, 400);

  const method = await worker.fetch(
    withCookie(adminRequest("/api/admin/routes", { method: "POST" }), sessionCookie),
    env,
  );
  assert.equal(method.status, 405);
  assert.match(method.headers.get("allow"), /PUT/);

  // DELETE restores the environment defaults.
  const reset = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "DELETE",
        headers: { origin: "https://proxy.ohtoai.top" },
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(reset.status, 200);
  const resetState = await reset.json();
  assert.equal(resetState.source, "env");
  assert.equal(resetState.updatedAt, null);
  assert.deepEqual(resetState.routes, resetState.defaults);
  assert.ok(!kv.store.has(ROUTES_KEY));
});

test("saving an empty route map is preserved as a KV config", async () => {
  const { env } = createEnv();
  const { sessionCookie } = await login(env);
  const put = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        body: JSON.stringify({ routes: {} }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(put.status, 200);
  const state = await put.json();
  assert.equal(state.source, "kv");
  assert.deepEqual(state.routes, {});

  const get = await worker.fetch(
    withCookie(adminRequest("/api/admin/routes"), sessionCookie),
    env,
  );
  assert.equal((await get.json()).source, "kv");
});

test("admin routes API returns 503 when KV is not bound", async () => {
  const { env } = createEnv({ ROUTES_KV: undefined });
  // Even without KV we cannot hold an SSO session, so the route config is
  // reported as missing config on the admin API.
  const res = await worker.fetch(adminRequest("/api/admin/routes"), env);
  assert.equal(res.status, 503);
  const payload = await res.json();
  assert.equal(payload.code, "SSO_NOT_CONFIGURED");
  assert.ok(payload.missing.some((item) => item.includes("ROUTES_KV")));
});

test("ALLOWED_ORIGINS permits the local development origin", async () => {
  const { env } = createEnv({ ALLOWED_ORIGINS: "http://127.0.0.1:8787" });
  const { sessionCookie } = await login(env);

  const local = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        headers: { origin: "http://127.0.0.1:8787" },
        body: JSON.stringify({ routes: { "a.example.com": "https://a.example.com" } }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(local.status, 200);

  const other = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        headers: { origin: "http://127.0.0.1:9999" },
        body: JSON.stringify({ routes: {} }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(other.status, 403);
});

test("admin test endpoint probes only configured hosts", async (t) => {
  const { env } = createEnv();
  const { sessionCookie } = await login(env);
  const calls = mockGlobalFetch(t, async () => new Response("ok", { status: 200 }));

  const res = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/test", {
        method: "POST",
        headers: { origin: "https://proxy.ohtoai.top" },
        body: JSON.stringify({ host: "con.xcon.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.status, 200);
  assert.equal(typeof payload.ms, "number");
  assert.equal(calls[0].url, "http://xcon.top:8797/");
  assert.equal(calls[0].headers.get("host"), "xcon.top:8797");

  const unknown = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/test", {
        method: "POST",
        body: JSON.stringify({ host: "unknown.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(unknown.status, 404);

  const crossOrigin = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/test", {
        method: "POST",
        headers: { origin: "https://evil.example" },
        body: JSON.stringify({ host: "con.xcon.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(crossOrigin.status, 403);

  const unauthorized = await worker.fetch(
    adminRequest("/api/admin/test", {
      method: "POST",
      body: JSON.stringify({ host: "con.xcon.ohtoai.top" }),
    }),
    env,
  );
  assert.equal(unauthorized.status, 401);

  const badBody = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/test", { method: "POST", body: "{}" }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(badBody.status, 400);
});

/* ------------------------------------------------------------------ */
/* Cloudflare custom domain auto-binding                               */
/* ------------------------------------------------------------------ */

test("admin routes state reports cloudflare auto-binding as disabled without a token", async () => {
  const { env } = createEnv();
  const { sessionCookie } = await login(env);

  const stateRes = await worker.fetch(
    withCookie(adminRequest("/api/admin/routes"), sessionCookie),
    env,
  );
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.deepEqual(state.cloudflare, {
    configured: false,
    workerName: "proxy",
    boundHosts: [],
    error: null,
  });

  const bind = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "POST",
        body: JSON.stringify({ host: "cos.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(bind.status, 503);
  assert.equal((await bind.json()).code, "CF_NOT_CONFIGURED");
});

test("admin bind endpoint attaches domains and handles DNS conflicts", async (t) => {
  const { env } = createEnv({ CF_API_TOKEN: "cf-token", CF_ACCOUNT_ID: "acct-1" });
  const { sessionCookie } = await login(env);

  const domains = [{ hostname: "cos.ohtoai.top", service: "proxy", environment: "production" }];
  const dnsByHost = {
    "conflict.ohtoai.top": [
      {
        id: "rec-1",
        name: "conflict.ohtoai.top",
        type: "CNAME",
        content: "someone.github.io",
        proxied: true,
        ttl: 1,
      },
    ],
  };
  const requests = [];
  const originPuts = [];

  mockGlobalFetch(t, async (url, init = {}) => {
    const parsed = new URL(url);
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({
      method,
      path: parsed.pathname,
      search: parsed.search,
      body,
      authorization: new Headers(init.headers || {}).get("authorization"),
    });

    if (parsed.pathname === "/client/v4/accounts/acct-1/workers/domains" && method === "GET") {
      return Response.json({ success: true, result: domains });
    }
    if (parsed.pathname === "/client/v4/zones" && method === "GET") {
      const name = parsed.searchParams.get("name");
      return Response.json({
        success: true,
        result: name === "ohtoai.top" ? [{ id: "zone-1", name: "ohtoai.top" }] : [],
      });
    }
    if (parsed.pathname === "/client/v4/zones/zone-1/dns_records" && method === "GET") {
      return Response.json({ success: true, result: dnsByHost[parsed.searchParams.get("name")] || [] });
    }
    if (
      parsed.pathname === "/client/v4/accounts/acct-1/workers/scripts/proxy/domains/records" &&
      method === "PUT"
    ) {
      originPuts.push(body);
      for (const origin of body.origins) {
        if (!domains.some((domain) => domain.hostname === origin.hostname)) {
          domains.push({ hostname: origin.hostname, service: "proxy", environment: "production" });
        }
      }
      return Response.json({ success: true, result: null });
    }
    return Response.json(
      { success: false, errors: [{ message: `unexpected ${method} ${parsed.pathname}` }] },
      { status: 404 },
    );
  });

  // Save routes (the PUT response includes the Cloudflare binding snapshot).
  const put = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        body: JSON.stringify({
          routes: {
            "cos.ohtoai.top": "https://album.example.com",
            "new.ohtoai.top": "https://new.example.com",
            "conflict.ohtoai.top": "https://conflict.example.com",
            "other.example": "https://other.example.com",
          },
        }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(put.status, 200);
  const savedState = await put.json();
  assert.equal(savedState.cloudflare.configured, true);
  assert.deepEqual(savedState.cloudflare.boundHosts, ["cos.ohtoai.top"]);
  assert.ok(requests.some((item) => item.authorization === "Bearer cf-token"));

  // 1. Brand-new host: no DNS records -> attach directly.
  const bindNew = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "POST",
        body: JSON.stringify({ host: "new.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(bindNew.status, 200);
  const newPayload = await bindNew.json();
  assert.equal(newPayload.ok, true);
  assert.equal(newPayload.alreadyBound, false);
  assert.ok(newPayload.boundHosts.includes("new.ohtoai.top"));
  assert.equal(originPuts.length, 1);
  // Existing domains of this Worker must be preserved in the full list.
  assert.deepEqual(originPuts[0].origins, [
    { hostname: "cos.ohtoai.top", zone_name: "ohtoai.top" },
    { hostname: "new.ohtoai.top", zone_name: "ohtoai.top" },
  ]);
  assert.equal(originPuts[0].override_existing_dns_record, false);
  assert.equal(originPuts[0].override_existing_origin, false);

  // 2. Existing DNS record without force -> 409 with record details, no PUT.
  const bindConflict = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "POST",
        body: JSON.stringify({ host: "conflict.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(bindConflict.status, 409);
  const conflictPayload = await bindConflict.json();
  assert.equal(conflictPayload.conflict, true);
  assert.equal(conflictPayload.reason, "dns");
  assert.equal(conflictPayload.records[0].type, "CNAME");
  assert.equal(conflictPayload.records[0].content, "someone.github.io");
  assert.equal(originPuts.length, 1);

  // 3. Same host with force -> override existing DNS record.
  const bindForce = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "POST",
        body: JSON.stringify({ host: "conflict.ohtoai.top", force: true }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(bindForce.status, 200);
  assert.equal(originPuts.length, 2);
  assert.equal(originPuts[1].override_existing_dns_record, true);
  assert.deepEqual(
    originPuts[1].origins.map((origin) => origin.hostname),
    ["cos.ohtoai.top", "new.ohtoai.top", "conflict.ohtoai.top"],
  );

  // 4. Already bound to this Worker -> no API mutation.
  const bindAgain = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "POST",
        body: JSON.stringify({ host: "cos.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(bindAgain.status, 200);
  assert.equal((await bindAgain.json()).alreadyBound, true);
  assert.equal(originPuts.length, 2);

  // 5. Host not in the route table -> 404.
  const notInRoutes = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "POST",
        body: JSON.stringify({ host: "unknown.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(notInRoutes.status, 404);

  // 6. No zone found for the host -> 400.
  const noZone = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "POST",
        body: JSON.stringify({ host: "other.example" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(noZone.status, 400);
  assert.match((await noZone.json()).error, /Zone/);

  // 7. CSRF / auth checks.
  const crossOrigin = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "POST",
        headers: { origin: "https://evil.example" },
        body: JSON.stringify({ host: "new.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(crossOrigin.status, 403);

  const unauthorized = await worker.fetch(
    adminRequest("/api/admin/bind", {
      method: "POST",
      body: JSON.stringify({ host: "new.ohtoai.top" }),
    }),
    env,
  );
  assert.equal(unauthorized.status, 401);
});

test("admin unbind endpoint detaches domains with safety guards", async (t) => {
  const { env } = createEnv({ CF_API_TOKEN: "cf-token", CF_ACCOUNT_ID: "acct-1" });
  const { sessionCookie } = await login(env);

  let domains = [
    {
      id: "dom-1",
      hostname: "cos.ohtoai.top",
      service: "proxy",
      zone_id: "zone-1",
      zone_name: "ohtoai.top",
      environment: "production",
    },
    {
      id: "dom-2",
      hostname: "other.ohtoai.top",
      service: "xi-mail",
      zone_id: "zone-1",
      zone_name: "ohtoai.top",
      environment: "production",
    },
  ];
  const deleteCalls = [];

  mockGlobalFetch(t, async (url, init = {}) => {
    const parsed = new URL(url);
    const method = init.method || "GET";
    if (parsed.pathname === "/client/v4/accounts/acct-1/workers/domains" && method === "GET") {
      return Response.json({ success: true, result: domains });
    }
    if (
      parsed.pathname === "/client/v4/accounts/acct-1/workers/domains/dom-1" &&
      method === "DELETE"
    ) {
      deleteCalls.push(parsed.pathname);
      domains = domains.filter((domain) => domain.id !== "dom-1");
      return Response.json({ success: true, result: null });
    }
    return Response.json(
      { success: false, errors: [{ message: `unexpected ${method} ${parsed.pathname}` }] },
      { status: 404 },
    );
  });

  // Cannot unbind the admin domain or a host that is still in the route table.
  const adminHost = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "DELETE",
        body: JSON.stringify({ host: "proxy.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(adminHost.status, 400);

  const stillRouted = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "DELETE",
        body: JSON.stringify({ host: "cos.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(stillRouted.status, 409);
  assert.match((await stillRouted.json()).error, /仍在路由表/);
  assert.equal(deleteCalls.length, 0);

  // Remove the route first, then detach the custom domain.
  const put = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        body: JSON.stringify({
          routes: { "con.xcon.ohtoai.top": "http://xcon.top:8797" },
        }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(put.status, 200);

  const unbind = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "DELETE",
        body: JSON.stringify({ host: "cos.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(unbind.status, 200);
  const payload = await unbind.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.removed, true);
  assert.equal(payload.alreadyUnbound, false);
  assert.deepEqual(payload.boundHosts, []);
  assert.deepEqual(deleteCalls, ["/client/v4/accounts/acct-1/workers/domains/dom-1"]);

  // Repeating the unbind is a no-op.
  const again = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "DELETE",
        body: JSON.stringify({ host: "cos.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(again.status, 200);
  const againPayload = await again.json();
  assert.equal(againPayload.alreadyUnbound, true);
  assert.equal(againPayload.removed, false);
  assert.equal(deleteCalls.length, 1);

  // A domain owned by another Worker is never detached.
  const otherWorker = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/bind", {
        method: "DELETE",
        body: JSON.stringify({ host: "other.ohtoai.top" }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(otherWorker.status, 409);
  const conflict = await otherWorker.json();
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.existingService, "xi-mail");
  assert.equal(deleteCalls.length, 1);
});

test("admin routes state surfaces Cloudflare API permission errors without failing", async (t) => {
  const { env } = createEnv({ CF_API_TOKEN: "bad-token", CF_ACCOUNT_ID: "acct-1" });
  const { sessionCookie } = await login(env);

  mockGlobalFetch(t, async () =>
    Response.json(
      { success: false, errors: [{ message: "Authentication error" }] },
      { status: 403 },
    ),
  );

  const res = await worker.fetch(
    withCookie(adminRequest("/api/admin/routes"), sessionCookie),
    env,
  );
  assert.equal(res.status, 200);
  const state = await res.json();
  assert.equal(state.cloudflare.configured, true);
  assert.deepEqual(state.cloudflare.boundHosts, []);
  assert.match(state.cloudflare.error, /权限不足/);
});

/* ------------------------------------------------------------------ */
/* Reverse proxy                                                       */
/* ------------------------------------------------------------------ */

test("unconfigured host returns 404", async () => {
  const { env } = createEnv();
  const res = await worker.fetch(hostRequest("nope.ohtoai.top", "/"), env);
  assert.equal(res.status, 404);
  assert.equal(await res.text(), "未配置的域名: nope.ohtoai.top");
});

test("proxy forwards method, path, query, headers, and rewrites Host", async (t) => {
  const { env } = createEnv();
  const calls = mockGlobalFetch(t, async () => {
    const headers = new Headers({ "content-type": "text/plain" });
    headers.append("set-cookie", "a=1; Domain=album-1255316209.cos.ap-shanghai.myqcloud.com; Path=/; HttpOnly; Secure");
    headers.append("set-cookie", "b=2; Path=/");
    return new Response("proxied", {
      status: 201,
      headers,
    });
  });

  const res = await worker.fetch(
    hostRequest("cos.ohtoai.top", "/a/b?x=1&y=two", {
      headers: { "x-custom": "yes" },
    }),
    env,
  );
  assert.equal(res.status, 201);
  assert.equal(await res.text(), "proxied");
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://album-1255316209.cos.ap-shanghai.myqcloud.com/a/b?x=1&y=two",
  );
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].headers.get("host"), "album-1255316209.cos.ap-shanghai.myqcloud.com");
  assert.equal(calls[0].headers.get("x-custom"), "yes");

  const cookies = res.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.equal(cookies[0], "a=1; Path=/; HttpOnly; Secure");
  assert.equal(cookies[1], "b=2; Path=/");
});

test("proxy forwards request bodies for non-GET methods", async (t) => {
  const { env } = createEnv();
  const calls = mockGlobalFetch(t, async () => new Response("ok", { status: 200 }));

  const res = await worker.fetch(
    hostRequest("cos.ohtoai.top", "/upload", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(calls[0].init.method, "POST");
  assert.ok(calls[0].init.body !== undefined && calls[0].init.body !== null);
  assert.equal(calls[0].headers.get("content-type"), "text/plain");
});

test("proxy rewrites same-origin Location headers and keeps external ones", async (t) => {
  const { env } = createEnv();
  let nextLocation = "/login?next=%2F";
  mockGlobalFetch(t, async () => new Response(null, { status: 302, headers: { location: nextLocation } }));

  const relative = await worker.fetch(hostRequest("cos.ohtoai.top", "/page"), env);
  assert.equal(relative.status, 302);
  assert.equal(relative.headers.get("location"), "https://cos.ohtoai.top/login?next=%2F");

  nextLocation = "http://album-1255316209.cos.ap-shanghai.myqcloud.com/admin";
  const absolute = await worker.fetch(hostRequest("cos.ohtoai.top", "/page"), env);
  assert.equal(absolute.headers.get("location"), "https://cos.ohtoai.top/admin");

  nextLocation = "https://other.example/elsewhere";
  const external = await worker.fetch(hostRequest("cos.ohtoai.top", "/page"), env);
  assert.equal(external.headers.get("location"), "https://other.example/elsewhere");
});

test("proxy normalises plain XML content types only", async (t) => {
  const { env } = createEnv();
  let contentType = "application/xml";
  mockGlobalFetch(t, async () =>
    new Response("<x/>", { status: 200, headers: { "content-type": contentType } }),
  );

  const xml = await worker.fetch(hostRequest("cos.ohtoai.top", "/x"), env);
  assert.equal(xml.headers.get("content-type"), "application/xml; charset=utf-8");

  contentType = "text/xml; charset=gbk";
  const textXml = await worker.fetch(hostRequest("cos.ohtoai.top", "/x"), env);
  assert.equal(textXml.headers.get("content-type"), "application/xml; charset=utf-8");

  contentType = "image/svg+xml";
  const svg = await worker.fetch(hostRequest("cos.ohtoai.top", "/x.svg"), env);
  assert.equal(svg.headers.get("content-type"), "image/svg+xml");

  contentType = "application/xhtml+xml";
  const xhtml = await worker.fetch(hostRequest("cos.ohtoai.top", "/x.html"), env);
  assert.equal(xhtml.headers.get("content-type"), "application/xhtml+xml");
});

test("proxy returns 502 when the origin is unreachable", async (t) => {
  const { env } = createEnv();
  mockGlobalFetch(t, async () => {
    throw new Error("connection refused");
  });
  const res = await worker.fetch(hostRequest("cos.ohtoai.top", "/x"), env);
  assert.equal(res.status, 502);
  assert.match(await res.text(), /Bad Gateway/);
});

test("KV route config overrides the ROUTES environment variable", async (t) => {
  const { env, kv } = createEnv();
  await kv.put(
    ROUTES_KEY,
    JSON.stringify({
      version: 1,
      updatedAt: "2026-12-23T00:00:00.000Z",
      routes: { "cos.ohtoai.top": "https://kv-origin.example/base" },
    }),
  );
  const calls = mockGlobalFetch(t, async () => new Response("from kv", { status: 200 }));

  const res = await worker.fetch(hostRequest("cos.ohtoai.top", "/file.txt"), env);
  assert.equal(await res.text(), "from kv");
  assert.equal(calls[0].url, "https://kv-origin.example/base/file.txt");

  // Hosts only present in the environment defaults are no longer served once
  // a KV config exists (the KV record is the full route map).
  const missing = await worker.fetch(hostRequest("con.xcon.ohtoai.top", "/"), env);
  assert.equal(missing.status, 404);
});

test("KV read failures fall back to the ROUTES environment variable", async (t) => {
  const { env } = createEnv({
    ROUTES_KV: {
      async get() {
        throw new Error("kv down");
      },
      async put() {
        throw new Error("kv down");
      },
      async delete() {
        throw new Error("kv down");
      },
    },
  });
  mockGlobalFetch(t, async () => new Response("env fallback", { status: 200 }));
  const res = await worker.fetch(hostRequest("cos.ohtoai.top", "/"), env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "env fallback");
});

test("route config is cached in isolate memory for 60 seconds", async (t) => {
  const { env, kv } = createEnv();
  const { sessionCookie } = await login(env);
  const calls = mockGlobalFetch(t, async () => new Response("ok", { status: 200 }));

  let gets = 0;
  let puts = 0;
  const originalGet = kv.get.bind(kv);
  const originalPut = kv.put.bind(kv);
  kv.get = async (key) => {
    gets += 1;
    return originalGet(key);
  };
  kv.put = async (key, value) => {
    puts += 1;
    return originalPut(key, value);
  };

  // Repeated proxy requests hit the isolate cache after the first KV read.
  await worker.fetch(hostRequest("cos.ohtoai.top", "/a"), env);
  await worker.fetch(hostRequest("cos.ohtoai.top", "/b"), env);
  assert.equal(gets, 1);
  assert.equal(calls[0].url, "https://album-1255316209.cos.ap-shanghai.myqcloud.com/a");
  assert.equal(calls[1].url, "https://album-1255316209.cos.ap-shanghai.myqcloud.com/b");

  // Saving through the admin API writes KV once and refreshes the cache.
  const put = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", {
        method: "PUT",
        body: JSON.stringify({
          routes: { "cos.ohtoai.top": "https://updated-origin.example" },
        }),
      }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(put.status, 200);
  assert.equal(puts, 1);
  const getsAfterSave = gets;
  await worker.fetch(hostRequest("cos.ohtoai.top", "/c"), env);
  assert.equal(calls[2].url, "https://updated-origin.example/c");
  assert.equal(gets, getsAfterSave);

  // Deleting the KV override also refreshes the cache to the ROUTES defaults.
  const reset = await worker.fetch(
    withCookie(
      adminRequest("/api/admin/routes", { method: "DELETE" }),
      sessionCookie,
    ),
    env,
  );
  assert.equal(reset.status, 200);
  const getsAfterReset = gets;
  await worker.fetch(hostRequest("con.xcon.ohtoai.top", "/"), env);
  assert.equal(calls[3].url, "http://xcon.top:8797/");
  assert.equal(gets, getsAfterReset);
});

/* ------------------------------------------------------------------ */
/* favicon handling                                                    */
/* ------------------------------------------------------------------ */

test("/favicon.ico passes through a valid origin icon", async (t) => {
  const { env } = createEnv();
  const calls = mockGlobalFetch(t, async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: {
        "content-type": "image/png",
        "cache-control": "public, max-age=60",
      },
    }),
  );

  const res = await worker.fetch(hostRequest("cos.ohtoai.top", "/favicon.ico"), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("cache-control"), "public, max-age=60");
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3]);
  assert.equal(calls[0].url, "https://album-1255316209.cos.ap-shanghai.myqcloud.com/favicon.ico");
  assert.equal(calls[0].headers.get("host"), "album-1255316209.cos.ap-shanghai.myqcloud.com");
});

test("/favicon.ico treats octet-stream as an icon", async (t) => {
  const { env } = createEnv();
  mockGlobalFetch(t, async () =>
    new Response(new Uint8Array([0, 0, 1, 0]), {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    }),
  );
  const res = await worker.fetch(hostRequest("cos.ohtoai.top", "/favicon.ico"), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/x-icon");
});

test("/favicon.ico falls back to the local ICO when origin has none", async (t) => {
  const { env } = createEnv();
  let originResponse = () =>
    new Response("<Error><Code>NoSuchKey</Code></Error>", {
      status: 404,
      headers: { "content-type": "application/xml" },
    });
  mockGlobalFetch(t, async () => originResponse());

  const res = await worker.fetch(hostRequest("cos.ohtoai.top", "/favicon.ico"), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/x-icon");
  assert.equal(res.headers.get("cache-control"), "public, max-age=3600");
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [0, 0, 1, 0]);
  assert.equal(bytes.length, FAVICON_BYTES.length);

  // SPA-style HTML fallback is not an icon either.
  originResponse = () =>
    new Response("<!doctype html><title>app</title>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  const html = await worker.fetch(hostRequest("cos.ohtoai.top", "/favicon.ico"), env);
  assert.equal(html.status, 200);
  assert.equal(html.headers.get("content-type"), "image/x-icon");

  // Origin timeout / network errors also fall back.
  originResponse = () => {
    throw new Error("timeout");
  };
  const failed = await worker.fetch(hostRequest("cos.ohtoai.top", "/favicon.ico"), env);
  assert.equal(failed.status, 200);
  assert.equal(failed.headers.get("content-type"), "image/x-icon");
});

test("/favicon.ico HEAD returns headers without a body", async (t) => {
  const { env } = createEnv();
  mockGlobalFetch(t, async () => new Response("nope", { status: 404 }));
  const res = await worker.fetch(
    hostRequest("cos.ohtoai.top", "/favicon.ico", { method: "HEAD" }),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/x-icon");
  assert.equal(res.body, null);
});

test("/favicon.ico falls back with 204 when no ASSETS binding exists", async (t) => {
  const { env } = createEnv({ ASSETS: undefined });
  mockGlobalFetch(t, async () => new Response("nope", { status: 404 }));
  const res = await worker.fetch(hostRequest("cos.ohtoai.top", "/favicon.ico"), env);
  assert.equal(res.status, 204);
});

/* ------------------------------------------------------------------ */
/* Assets                                                              */
/* ------------------------------------------------------------------ */

test("public/favicon.ico is a valid 16/32/64 multi-size ICO", () => {
  assert.equal(FAVICON_BYTES.readUInt16LE(0), 0);
  assert.equal(FAVICON_BYTES.readUInt16LE(2), 1);
  assert.equal(FAVICON_BYTES.readUInt16LE(4), 3);

  const sizes = [];
  for (let index = 0; index < 3; index += 1) {
    const entry = 6 + index * 16;
    const width = FAVICON_BYTES[entry] || 256;
    const height = FAVICON_BYTES[entry + 1] || 256;
    const length = FAVICON_BYTES.readUInt32LE(entry + 8);
    const offset = FAVICON_BYTES.readUInt32LE(entry + 12);
    assert.equal(width, height);
    sizes.push(width);
    const png = FAVICON_BYTES.subarray(offset, offset + length);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
  assert.deepEqual(sizes, [16, 32, 64]);
});

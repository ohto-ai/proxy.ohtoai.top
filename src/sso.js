/**
 * Minimal OAuth 2.1 / OIDC client for Cloudflare Workers.
 *
 * Ported to plain JavaScript from `@ohtoai/sso-client`
 * (sso.ohtoai.top/packages/sso-client/src/index.ts). It implements the
 * browser-facing authorization-code + PKCE flow, keeps the resulting tokens
 * in KV behind an opaque session cookie, validates access tokens through the
 * auth Worker (preferably via a Service Binding), and refreshes rotated
 * tokens transparently.
 */

export class SsoClient {
  constructor(env, config) {
    this.env = env;
    this.issuer = normalizeOrigin(config.issuer);
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret || undefined;
    this.redirectUri = config.redirectUri;
    this.scopes = config.scopes?.length
      ? config.scopes
      : ["openid", "profile", "email", "offline_access"];
    this.sessionCookieName = config.sessionCookieName || "sso_session";
    this.sessionStateCookieName = `${this.sessionCookieName}_state`;
    this.sessionTtlSeconds =
      config.sessionTtlSeconds || 7 * 24 * 60 * 60;
    this.allowPublicFallback = Boolean(config.allowPublicFallback);
    this.secureCookies = this.issuer.startsWith("https://");

    if (!this.issuer.startsWith("http://") && !this.issuer.startsWith("https://")) {
      throw new Error("SSO issuer must be an absolute http(s) origin");
    }
    if (!this.clientId) throw new Error("SSO clientId is required");
    if (!this.redirectUri) throw new Error("SSO redirectUri is required");
  }

  /**
   * Start the authorization-code flow. Returns a redirect response that also
   * pins the OAuth `state` to this browser via an HttpOnly cookie.
   */
  async beginLogin(returnTo = "/") {
    const safeReturnTo = normalizeReturnTo(returnTo);
    const state = randomToken(32);
    const verifier = randomToken(32);
    const challenge = await sha256Base64Url(verifier);

    const record = {
      verifier,
      returnTo: safeReturnTo,
      createdAt: Date.now(),
    };
    await this.env.SESSIONS.put(stateKey(state), JSON.stringify(record), {
      expirationTtl: STATE_TTL_SECONDS,
    });

    const url = new URL("/authorize", this.issuer);
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", this.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", this.scopes.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");

    const headers = new Headers({ Location: url.toString() });
    headers.append(
      "Set-Cookie",
      serializeCookie(this.sessionStateCookieName, state, {
        maxAge: STATE_TTL_SECONDS,
        secure: this.secureCookies,
      }),
    );
    return new Response(null, { status: 302, headers });
  }

  /**
   * Handle the OAuth callback: verify state, exchange the code, validate the
   * new access token, and create a server-side session.
   */
  async completeLogin(request) {
    const url = new URL(request.url);
    const state = url.searchParams.get("state") || "";
    const cookieState = parseCookie(
      request.headers.get("Cookie"),
      this.sessionStateCookieName,
    );
    const clearStateCookie = serializeCookie(this.sessionStateCookieName, "", {
      maxAge: 0,
      secure: this.secureCookies,
    });

    if (!state || !cookieState || !timingSafeEqual(state, cookieState)) {
      return {
        ok: false,
        error: "invalid_state",
        description: "OAuth state 不匹配或已丢失，请重新登录。",
        setCookies: [clearStateCookie],
      };
    }

    const stored = await this.env.SESSIONS.get(stateKey(state));
    await this.env.SESSIONS.delete(stateKey(state));
    if (!stored) {
      return {
        ok: false,
        error: "invalid_state",
        description: "登录请求已过期，请重新发起登录。",
        setCookies: [clearStateCookie],
      };
    }

    let record;
    try {
      record = JSON.parse(stored);
    } catch {
      return {
        ok: false,
        error: "invalid_state",
        description: "登录请求数据损坏，请重新发起登录。",
        setCookies: [clearStateCookie],
      };
    }

    const issuerParam = url.searchParams.get("iss");
    if (issuerParam && normalizeOrigin(issuerParam) !== this.issuer) {
      return {
        ok: false,
        error: "invalid_issuer",
        description: "授权服务器的 issuer 与当前配置不一致。",
        setCookies: [clearStateCookie],
      };
    }

    const oauthError = url.searchParams.get("error");
    if (oauthError) {
      return {
        ok: false,
        error: oauthError,
        description: url.searchParams.get("error_description") || undefined,
        setCookies: [clearStateCookie],
      };
    }

    const code = url.searchParams.get("code");
    if (!code) {
      return {
        ok: false,
        error: "missing_code",
        description: "回调地址中没有授权码。",
        setCookies: [clearStateCookie],
      };
    }

    const tokens = await this.exchangeCode(code, record.verifier);
    if (!tokens) {
      return {
        ok: false,
        error: "token_exchange_failed",
        description: "无法用授权码换取令牌，请重新登录。",
        setCookies: [clearStateCookie],
      };
    }

    const validated = await this.validateToken(tokens.access_token);
    if (!validated) {
      return {
        ok: false,
        error: "invalid_token",
        description: "授权服务器拒绝了这个访问令牌。",
        setCookies: [clearStateCookie],
      };
    }

    const now = Date.now();
    const session = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: validated.expiresAt,
      user: validated.user,
      createdAt: now,
    };
    const sessionId = randomToken(32);
    await this.env.SESSIONS.put(sessionKey(sessionId), JSON.stringify(session), {
      expirationTtl: this.sessionTtlSeconds,
    });

    const sessionCookie = serializeCookie(this.sessionCookieName, sessionId, {
      maxAge: this.sessionTtlSeconds,
      secure: this.secureCookies,
    });

    return {
      ok: true,
      returnTo: normalizeReturnTo(record.returnTo),
      setCookies: [sessionCookie, clearStateCookie],
    };
  }

  /**
   * Authenticate a request using a Bearer token or the session cookie.
   * Returns `null` when the request has no valid identity.
   */
  async authenticate(request) {
    const authorization = request.headers.get("Authorization") || "";
    if (authorization.toLowerCase().startsWith("bearer ")) {
      const bearer = authorization.slice(7).trim();
      if (!bearer) return null;
      const validated = await this.validateToken(bearer);
      if (!validated) return null;
      return {
        user: validated.user,
        accessToken: bearer,
        expiresAt: validated.expiresAt,
      };
    }

    const sessionId = parseCookie(
      request.headers.get("Cookie"),
      this.sessionCookieName,
    );
    if (!sessionId) return null;

    const raw = await this.env.SESSIONS.get(sessionKey(sessionId));
    if (!raw) return null;

    let session;
    try {
      session = JSON.parse(raw);
    } catch {
      await this.env.SESSIONS.delete(sessionKey(sessionId));
      return null;
    }

    if (!session.accessToken || !session.user) {
      await this.env.SESSIONS.delete(sessionKey(sessionId));
      return null;
    }

    if (session.expiresAt <= Math.floor(Date.now() / 1000) + REFRESH_LEEWAY_SECONDS) {
      const refreshed = await this.refreshSession(sessionId, session);
      if (refreshed) {
        return {
          user: refreshed.user,
          accessToken: refreshed.accessToken,
          expiresAt: refreshed.expiresAt,
          setCookie: this.renewSessionCookie(sessionId),
        };
      }
      await this.env.SESSIONS.delete(sessionKey(sessionId));
      return null;
    }

    const validated = await this.validateToken(session.accessToken);
    if (!validated) {
      await this.env.SESSIONS.delete(sessionKey(sessionId));
      return null;
    }

    if (validated.user.sub !== session.user.sub) {
      await this.env.SESSIONS.delete(sessionKey(sessionId));
      return null;
    }

    return {
      user: validated.user,
      accessToken: session.accessToken,
      expiresAt: validated.expiresAt,
    };
  }

  /** Delete the server-side session and return the cookie-clearing header. */
  async logout(request) {
    const sessionId = parseCookie(
      request.headers.get("Cookie"),
      this.sessionCookieName,
    );
    if (sessionId) {
      await this.env.SESSIONS.delete(sessionKey(sessionId));
    }
    return this.clearSessionCookie();
  }

  /** A Set-Cookie header value that removes the browser session cookie. */
  clearSessionCookie() {
    return serializeCookie(this.sessionCookieName, "", {
      maxAge: 0,
      secure: this.secureCookies,
    });
  }

  renewSessionCookie(sessionId) {
    return serializeCookie(this.sessionCookieName, sessionId, {
      maxAge: this.sessionTtlSeconds,
      secure: this.secureCookies,
    });
  }

  async refreshSession(sessionId, session) {
    if (!session.refreshToken) return null;

    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: session.refreshToken,
      client_id: this.clientId,
    });
    if (this.clientSecret) params.set("client_secret", this.clientSecret);

    let response;
    try {
      response = await this.authFetch("/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
    } catch (error) {
      throw new Error(`SSO token refresh failed: ${String(error)}`);
    }

    if (response.status === 400 || response.status === 401) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`SSO token refresh returned HTTP ${response.status}`);
    }

    const tokens = await response.json();
    if (!tokens.access_token || typeof tokens.expires_in !== "number") {
      return null;
    }

    const validated = await this.validateToken(tokens.access_token);
    if (!validated) return null;
    if (validated.user.sub !== session.user.sub) return null;

    const next = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? session.refreshToken,
      expiresAt: validated.expiresAt,
      user: validated.user,
      createdAt: session.createdAt,
    };
    await this.env.SESSIONS.put(sessionKey(sessionId), JSON.stringify(next), {
      expirationTtl: this.sessionTtlSeconds,
    });
    return next;
  }

  async exchangeCode(code, verifier) {
    const params = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.redirectUri,
      client_id: this.clientId,
      code_verifier: verifier,
    });
    if (this.clientSecret) params.set("client_secret", this.clientSecret);

    let response;
    try {
      response = await this.authFetch("/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
    } catch (error) {
      throw new Error(`SSO token exchange failed: ${String(error)}`);
    }

    if (!response.ok) return null;
    const tokens = await response.json();
    if (!tokens.access_token || typeof tokens.expires_in !== "number") {
      return null;
    }
    return tokens;
  }

  async validateToken(accessToken) {
    if (!this.env.INTERNAL_SECRET) {
      throw new Error("INTERNAL_SECRET is not configured");
    }

    const response = await this.authFetch("/internal/validate", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "X-Internal-Secret": this.env.INTERNAL_SECRET,
        "X-Expected-Client-Id": this.clientId,
      },
    });

    if (response.status === 401) return null;
    if (!response.ok) {
      throw new Error(`SSO token validation returned HTTP ${response.status}`);
    }

    const body = await response.json();
    if (!body.active || !body.sub) return null;

    return {
      user: {
        sub: body.sub,
        email: body.email,
        name: body.name,
        scope: body.scope || "",
        permissions: Array.isArray(body.permissions)
          ? body.permissions.filter((item) => typeof item === "string")
          : [],
      },
      expiresAt:
        typeof body.exp === "number"
          ? body.exp
          : Math.floor(Date.now() / 1000) + 300,
    };
  }

  /**
   * Live permission check for sensitive admin routes: resolves the user's
   * current permission group on the auth server instead of trusting the
   * access-token snapshot.
   */
  async checkPermission(accessToken, permission) {
    const normalized = String(permission || "").trim();
    if (!accessToken || !normalized) return false;
    if (!this.env.INTERNAL_SECRET) {
      throw new Error("INTERNAL_SECRET is not configured");
    }
    const response = await this.authFetch("/internal/check-permission", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "X-Internal-Secret": this.env.INTERNAL_SECRET,
        "X-Expected-Client-Id": this.clientId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ permission: normalized }),
    });
    if (response.status === 401 || response.status === 403) return false;
    if (!response.ok) {
      throw new Error(`SSO permission check returned HTTP ${response.status}`);
    }
    const body = await response.json();
    return Boolean(body && body.active && body.allowed);
  }

  /**
   * Use the internal Service Binding. A public fallback is allowed only for
   * loopback issuers, or when explicitly enabled for local development
   * (`SSO_ALLOW_PUBLIC_FALLBACK=true`). Production stays on the private
   * binding so tokens and the internal secret never cross the public network.
   */
  async authFetch(path, init) {
    const url = new URL(path, this.issuer).toString();
    const options = {
      ...init,
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    };
    const allowLocalFallback =
      this.allowPublicFallback || isLoopbackOrigin(this.issuer);

    if (!this.env.AUTH) {
      if (!allowLocalFallback) {
        throw new Error("AUTH Service Binding is required for non-local SSO issuers");
      }
      return fetch(url, options);
    }

    try {
      const response = await this.env.AUTH.fetch(new Request(url, options));
      // wrangler dev reports a disconnected local binding as a synthesized 503.
      if (response.status !== 503 || !allowLocalFallback) return response;
      console.warn(`[sso] Service Binding returned 503, falling back to ${url}`);
    } catch (error) {
      if (!allowLocalFallback) throw error;
      console.warn(`[sso] Service Binding call failed, falling back to ${url}`, error);
    }
    return fetch(url, options);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function normalizeOrigin(value) {
  return String(value || "").replace(/\/+$/, "");
}

export function isLoopbackOrigin(value) {
  try {
    const hostname = new URL(value).hostname;
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "[::1]" ||
      hostname === "::1"
    );
  } catch {
    return false;
  }
}

/** Only allow same-origin absolute paths as post-login destinations. */
export function normalizeReturnTo(value, fallback = "/") {
  if (typeof value !== "string") return fallback;
  const candidate = value.trim();
  if (!candidate.startsWith("/")) return fallback;
  if (candidate.startsWith("//") || candidate.startsWith("/\\")) return fallback;
  try {
    const parsed = new URL(candidate, "https://sso-return.invalid");
    if (parsed.origin !== "https://sso-return.invalid") return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

const STATE_TTL_SECONDS = 600;
const REFRESH_LEEWAY_SECONDS = 30;
const AUTH_TIMEOUT_MS = 10_000;

function stateKey(state) {
  return `sso_state:${state}`;
}

function sessionKey(sessionId) {
  return `sso_session:${sessionId}`;
}

function randomToken(bytes) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return base64UrlEncode(data);
}

async function sha256Base64Url(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return base64UrlEncode(new Uint8Array(digest));
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function timingSafeEqual(a, b) {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  let diff = aBytes.length ^ bBytes.length;
  const length = Math.max(aBytes.length, bBytes.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

function parseCookie(header, name) {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (key !== name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

function serializeCookie(name, value, options) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(options.maxAge))}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

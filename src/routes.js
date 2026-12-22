/**
 * Route configuration for proxy.ohtoai.top.
 *
 * The effective mapping comes from Cloudflare KV (`routes:v1`) when the
 * admin page has saved one, otherwise it falls back to the `ROUTES`
 * environment variable (JSON string or object) for backwards compatibility
 * with manually configured deployments.
 */

export const ROUTES_KEY = "routes:v1";
export const MAX_ROUTES = 500;
export const MAX_ORIGIN_LENGTH = 2048;
// 每个 Worker isolate 在内存中缓存 KV 路由表 60 秒，避免每个代理请求都读一次 KV。
// 后台保存 / 重置会立即刷新当前 isolate 的缓存；其他边缘节点最迟 60 秒生效。
export const ROUTE_CACHE_TTL_MS = 60_000;

// { stored, kvError, expiresAt } | null
let kvCache = null;

/** 清空 isolate 内的路由缓存（测试与重置使用）。 */
export function clearRouteCache() {
  kvCache = null;
}

// 仅允许普通域名 / IPv4 / localhost 形式的主机名，不含端口、路径或协议。
const HOST_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export class RouteConfigError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "RouteConfigError";
    this.status = status;
  }
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizeHost(value) {
  if (typeof value !== "string") return "";
  const host = value.trim().toLowerCase().replace(/\.$/, "");
  if (!HOST_RE.test(host)) return "";
  return host;
}

export function normalizeOrigin(value) {
  if (typeof value !== "string") return "";
  const raw = value.trim();
  if (!raw || raw.length > MAX_ORIGIN_LENGTH) return "";

  let url;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  if (url.username || url.password) return "";
  if (url.search || url.hash) return "";

  let path = url.pathname.replace(/\/+$/, "");
  if (path === "/") path = "";
  return `${url.protocol}//${url.host}${path}`;
}

function sanitizeRouteMap(input) {
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [rawHost, rawOrigin] of Object.entries(input)) {
    const host = normalizeHost(rawHost);
    const origin = normalizeOrigin(rawOrigin);
    if (host && origin) out[host] = origin;
  }
  return out;
}

/** Parse the `ROUTES` environment variable (JSON string or plain object). */
export function parseEnvRoutes(value) {
  if (!value) return {};
  let parsed = value;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return {};
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      console.error("ROUTES 环境变量不是有效的 JSON:", error.message);
      return {};
    }
  }
  return sanitizeRouteMap(parsed);
}

/** Strict validation for routes submitted from the admin page. */
export function validateRouteMap(input, adminHost = "") {
  if (!isPlainObject(input)) {
    return { error: "routes 必须是“域名 → 源站地址”的 JSON 对象。" };
  }

  const entries = Object.entries(input);
  if (entries.length > MAX_ROUTES) {
    return { error: `路由数量不能超过 ${MAX_ROUTES} 条。` };
  }

  const normalizedAdminHost = normalizeHost(adminHost);
  const out = {};
  const errors = [];

  for (const [rawHost, rawOrigin] of entries) {
    const host = normalizeHost(rawHost);
    if (!host) {
      errors.push(`域名无效：${String(rawHost).slice(0, 80)}`);
      continue;
    }
    if (normalizedAdminHost && host === normalizedAdminHost) {
      errors.push(`${host} 是管理后台域名，不能配置为代理路由。`);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(out, host)) {
      errors.push(`域名重复：${host}`);
      continue;
    }
    if (typeof rawOrigin !== "string") {
      errors.push(`${host} 的源站地址必须是字符串。`);
      continue;
    }
    const origin = normalizeOrigin(rawOrigin);
    if (!origin) {
      errors.push(
        `${host} 的源站地址无效：需要 http:// 或 https:// 开头的完整地址（不含查询串或 #）。`,
      );
      continue;
    }
    out[host] = origin;
  }

  if (errors.length > 0) {
    return { error: errors.slice(0, 3).join("；") };
  }
  return { routes: out };
}

async function readKvRoutes(env, now) {
  if (kvCache && kvCache.expiresAt > now) return kvCache;

  let stored = null;
  let kvError = false;
  try {
    const raw = await env.ROUTES_KV.get(ROUTES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed) && isPlainObject(parsed.routes)) {
        stored = {
          routes: sanitizeRouteMap(parsed.routes),
          updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
        };
      }
    }
  } catch (error) {
    kvError = true;
    console.error("读取路由配置 KV 失败:", error instanceof Error ? error.message : error);
  }

  kvCache = { stored, kvError, expiresAt: now + ROUTE_CACHE_TTL_MS };
  return kvCache;
}

/**
 * Load the effective route configuration.
 *
 * Returns `{ routes, source, updatedAt, defaults, kvBound, kvError }` where
 * `source` is "kv" (saved through the admin page), "env" (ROUTES fallback) or
 * "none".
 */
export async function getRouteConfig(env) {
  const defaults = parseEnvRoutes(env.ROUTES);
  const kvBound = Boolean(env.ROUTES_KV);
  let stored = null;
  let kvError = false;

  if (env.ROUTES_KV) {
    const entry = await readKvRoutes(env, Date.now());
    stored = entry.stored;
    kvError = entry.kvError;
  }

  if (stored) {
    return {
      routes: stored.routes,
      updatedAt: stored.updatedAt,
      source: "kv",
      defaults,
      kvBound,
      kvError,
    };
  }

  const hasDefaults = Object.keys(defaults).length > 0;
  return {
    routes: defaults,
    updatedAt: null,
    source: hasDefaults ? "env" : "none",
    defaults,
    kvBound,
    kvError,
  };
}

/** Validate and persist a full route map to KV. Returns the stored record. */
export async function saveRouteConfig(env, rawRoutes, adminHost = "") {
  if (!env.ROUTES_KV) {
    throw new RouteConfigError(
      "未绑定 KV 命名空间 ROUTES_KV，无法保存在线配置。请按 README 创建 KV 并重新部署。",
      503,
    );
  }

  const validated = validateRouteMap(rawRoutes, adminHost);
  if (validated.error) {
    throw new RouteConfigError(validated.error, 400);
  }

  const record = {
    version: 1,
    updatedAt: new Date().toISOString(),
    routes: validated.routes,
  };

  try {
    await env.ROUTES_KV.put(ROUTES_KEY, JSON.stringify(record));
  } catch (error) {
    throw new RouteConfigError(
      `写入 KV 失败：${error instanceof Error ? error.message : String(error)}`,
      500,
    );
  }

  // Make the new routes visible immediately in this isolate.
  kvCache = {
    stored: { routes: record.routes, updatedAt: record.updatedAt },
    kvError: false,
    expiresAt: Date.now() + ROUTE_CACHE_TTL_MS,
  };
  return record;
}

/** Remove the KV override so the ROUTES environment variable takes over. */
export async function resetRouteConfig(env) {
  if (!env.ROUTES_KV) {
    throw new RouteConfigError(
      "未绑定 KV 命名空间 ROUTES_KV，无法重置在线配置。",
      503,
    );
  }
  try {
    await env.ROUTES_KV.delete(ROUTES_KEY);
  } catch (error) {
    throw new RouteConfigError(
      `删除 KV 配置失败：${error instanceof Error ? error.message : String(error)}`,
      500,
    );
  }

  // Next lookup should fall back to ROUTES without re-reading KV immediately.
  kvCache = {
    stored: null,
    kvError: false,
    expiresAt: Date.now() + ROUTE_CACHE_TTL_MS,
  };
}

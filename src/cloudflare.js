/**
 * Optional Cloudflare API integration for binding custom domains to the
 * `proxy` Worker from the admin console.
 *
 * Enabled when both `CF_API_TOKEN` (secret) and `CF_ACCOUNT_ID` (var) are
 * configured. The token should be scoped with:
 *   - Account: Workers Scripts:Edit
 *   - Zone (ohtoai.top): Workers Routes:Edit, DNS:Edit, Zone:Read
 */

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const DEFAULT_WORKER_NAME = "proxy";
const CF_TIMEOUT_MS = 10_000;

// zone lookup cache: `${accountId}:${candidateName}` -> { id, name } | null
const zoneCache = new Map();

export class CloudflareError extends Error {
  constructor(message, status = 502, code = "CLOUDFLARE_ERROR") {
    super(message);
    this.name = "CloudflareError";
    this.status = status;
    this.code = code;
  }
}

export function cloudflareConfigured(env) {
  return Boolean(env.CF_API_TOKEN && env.CF_ACCOUNT_ID);
}

export function workerNameFor(env) {
  return String(env.WORKER_NAME || "").trim() || DEFAULT_WORKER_NAME;
}

/** Clear the isolate-local zone lookup cache (used by tests). */
export function clearCloudflareCache() {
  zoneCache.clear();
}

async function cfFetch(env, path, init = {}) {
  const token = String(env.CF_API_TOKEN || "").trim();
  if (!token) {
    throw new CloudflareError(
      "未配置 CF_API_TOKEN，无法调用 Cloudflare API。",
      503,
      "CF_NOT_CONFIGURED",
    );
  }

  let response;
  try {
    response = await fetch(`${CF_API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(CF_TIMEOUT_MS),
    });
  } catch (error) {
    throw new CloudflareError(
      `无法连接 Cloudflare API：${error instanceof Error ? error.message : String(error)}`,
      502,
      "CF_UNAVAILABLE",
    );
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON responses are reported below.
  }

  if (!response.ok || !payload || payload.success === false) {
    const detail =
      (payload &&
        Array.isArray(payload.errors) &&
        payload.errors
          .map((error) => error && error.message)
          .filter(Boolean)
          .join("；")) ||
      `HTTP ${response.status}`;

    if (response.status === 401 || response.status === 403) {
      throw new CloudflareError(
        `Cloudflare API 认证或权限不足：${detail}`,
        502,
        "CF_AUTH_ERROR",
      );
    }
    throw new CloudflareError(
      `Cloudflare API 请求失败：${detail}`,
      response.status >= 500 ? 502 : 400,
      "CF_API_ERROR",
    );
  }

  return payload.result;
}

/**
 * Find the Cloudflare zone that contains `host` by trying hostname suffixes
 * from most specific to least specific (e.g. woplay.ohtoai.top -> ohtoai.top).
 */
export async function resolveZone(env, host) {
  const accountId = String(env.CF_ACCOUNT_ID || "");
  const parts = host.split(".");

  for (let index = 0; index < parts.length - 1; index += 1) {
    const name = parts.slice(index).join(".");
    const key = `${accountId}:${name}`;
    if (zoneCache.has(key)) {
      const cached = zoneCache.get(key);
      if (cached) return cached;
      continue;
    }

    const zones = await cfFetch(
      env,
      `/zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(accountId)}`,
    );
    const zone = Array.isArray(zones)
      ? zones.find((item) => item && item.name === name)
      : null;
    const value = zone ? { id: zone.id, name: zone.name } : null;
    zoneCache.set(key, value);
    if (value) return value;
  }

  throw new CloudflareError(
    `找不到 ${host} 所属的 Cloudflare Zone，请确认域名在账户下，且 API Token 具备 Zone:Read 权限。`,
    400,
    "ZONE_NOT_FOUND",
  );
}

async function listDnsRecords(env, zoneId, host) {
  const records = await cfFetch(
    env,
    `/zones/${zoneId}/dns_records?name=${encodeURIComponent(host)}&per_page=100`,
  );
  return (Array.isArray(records) ? records : [])
    .filter((record) => record && record.name === host)
    .map((record) => ({
      id: record.id,
      type: record.type,
      content: record.content,
      proxied: Boolean(record.proxied),
      ttl: record.ttl,
    }));
}

async function listWorkerDomains(env) {
  const accountId = String(env.CF_ACCOUNT_ID || "");
  const domains = await cfFetch(env, `/accounts/${accountId}/workers/domains`);
  return Array.isArray(domains) ? domains : [];
}

function boundHostsFrom(domains, workerName) {
  return (Array.isArray(domains) ? domains : [])
    .filter((domain) => domain && domain.service === workerName && domain.hostname)
    .map((domain) => domain.hostname);
}

/** Hostnames currently attached to this Worker as custom domains. */
export async function listBoundHosts(env) {
  const workerName = workerNameFor(env);
  const domains = await listWorkerDomains(env);
  return boundHostsFrom(domains, workerName);
}

/**
 * Detach `host` from this Worker.
 *
 * Returns `{ ok: true, hostname, removed, alreadyUnbound, boundHosts }` or
 * `{ ok: false, conflict: true, ... }` when the domain belongs to another
 * Worker and is left untouched.
 */
export async function unbindHost(env, host) {
  const accountId = String(env.CF_ACCOUNT_ID || "");
  const workerName = workerNameFor(env);
  const domains = await listWorkerDomains(env);
  const existing = domains.find((domain) => domain && domain.hostname === host);

  if (!existing) {
    return {
      ok: true,
      hostname: host,
      removed: false,
      alreadyUnbound: true,
      boundHosts: boundHostsFrom(domains, workerName),
    };
  }

  if (existing.service !== workerName) {
    return {
      ok: false,
      conflict: true,
      reason: "origin",
      hostname: host,
      existingService: existing.service,
      message: `该域名绑定在 Worker "${existing.service}" 上，不会自动解绑。`,
    };
  }

  if (!existing.id) {
    throw new CloudflareError(
      `无法获取 ${host} 的自定义域名 ID，请在 Cloudflare 控制台手动解绑。`,
      502,
      "CF_API_ERROR",
    );
  }

  await cfFetch(
    env,
    `/accounts/${accountId}/workers/domains/${encodeURIComponent(existing.id)}`,
    { method: "DELETE" },
  );

  let nextBound = boundHostsFrom(
    domains.filter((domain) => domain !== existing),
    workerName,
  );
  try {
    nextBound = await listBoundHosts(env);
  } catch {
    // The detach itself succeeded; fall back to the previous snapshot.
  }

  return {
    ok: true,
    hostname: host,
    removed: true,
    alreadyUnbound: false,
    boundHosts: nextBound,
  };
}

/**
 * Attach `host` as a custom domain of this Worker.
 *
 * Returns `{ ok: true, hostname, alreadyBound, boundHosts, ... }` on success,
 * or `{ ok: false, conflict: true, reason, ... }` when existing DNS records or
 * another Worker's domain need explicit confirmation (`force: true`).
 */
export async function bindHost(env, host, { force = false } = {}) {
  const accountId = String(env.CF_ACCOUNT_ID || "");
  const workerName = workerNameFor(env);

  const domains = await listWorkerDomains(env);
  const existing = domains.find((domain) => domain && domain.hostname === host);
  const boundHosts = () => boundHostsFrom(domains, workerName);

  if (existing && existing.service === workerName) {
    return {
      ok: true,
      hostname: host,
      alreadyBound: true,
      boundHosts: boundHosts(),
    };
  }

  const zone = await resolveZone(env, host);
  const records = await listDnsRecords(env, zone.id, host);

  if (existing && existing.service !== workerName && !force) {
    return {
      ok: false,
      conflict: true,
      reason: "origin",
      hostname: host,
      zone: zone.name,
      existingService: existing.service,
      records,
      message: `该域名已绑定到 Worker "${existing.service}"`,
    };
  }

  if (records.length > 0 && !force) {
    return {
      ok: false,
      conflict: true,
      reason: "dns",
      hostname: host,
      zone: zone.name,
      records,
      message: "该域名已存在 DNS 记录",
    };
  }

  // The domains/records endpoint replaces the Worker's whole custom domain
  // list, so every domain already attached to this Worker must be included.
  const existingOrigins = domains
    .filter(
      (domain) =>
        domain && domain.service === workerName && domain.hostname && domain.hostname !== host,
    )
    .map((domain) => {
      const origin = { hostname: domain.hostname };
      if (domain.zone_id) origin.zone_id = domain.zone_id;
      else if (domain.zone_name) origin.zone_name = domain.zone_name;
      else origin.zone_name = zone.name;
      return origin;
    });

  const body = {
    origins: [...existingOrigins, { hostname: host, zone_name: zone.name }],
    override_scope: true,
    override_existing_origin: Boolean(
      force && existing && existing.service !== workerName,
    ),
    override_existing_dns_record: Boolean(force && records.length > 0),
  };

  await cfFetch(
    env,
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/domains/records`,
    { method: "PUT", body: JSON.stringify(body) },
  );

  let nextBound = boundHosts();
  try {
    nextBound = await listBoundHosts(env);
  } catch {
    // The binding itself succeeded; fall back to the previous snapshot.
  }
  if (!nextBound.includes(host)) nextBound = [...nextBound, host];

  return {
    ok: true,
    hostname: host,
    alreadyBound: false,
    zone: zone.name,
    overrodeDns: Boolean(force && records.length > 0),
    replacedService:
      existing && existing.service !== workerName ? existing.service : undefined,
    boundHosts: nextBound,
  };
}

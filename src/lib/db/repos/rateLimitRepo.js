import { getAdapter } from "../driver.js";

const MINUTE = 60000;
const DAY = 86400000;
let lastPruneAt = 0;

function scopeWhere({ provider, model, connectionId }, alias = "") {
  const conditions = [];
  const params = [];
  for (const [key, value] of Object.entries({ provider, model, connectionId })) {
    if (value !== undefined) { conditions.push(`${alias}${key} = ?`); params.push(value); }
  }
  return { sql: conditions.length ? conditions.join(" AND ") : "1=1", params };
}

function usageFor(db, scope, now, wildcardConnection = false) {
  const { connectionId, ...rest } = scope;
  const base = wildcardConnection && connectionId !== undefined ? scopeWhere(rest) : null;
  const where = base
    ? { sql: `${base.sql} AND (connectionId = ? OR connectionId = '')`, params: [...base.params, connectionId] }
    : scopeWhere(scope);
  const row = db.get(
    `SELECT COALESCE(SUM(CASE WHEN kind='request' AND createdAtMs > ? THEN 1 ELSE 0 END),0) AS rpm,
       COALESCE(SUM(CASE WHEN kind='request' THEN 1 ELSE 0 END),0) AS rpd,
       MAX(0,COALESCE(SUM(CASE WHEN createdAtMs > ? THEN tokens ELSE 0 END),0)) AS tpm,
       MIN(CASE WHEN kind='request' AND createdAtMs > ? THEN createdAtMs END) AS minuteStart,
       MIN(CASE WHEN kind='request' THEN createdAtMs END) AS dayStart
     FROM rateLimitUsage WHERE ${where.sql} AND createdAtMs > ? AND createdAtMs <= ?`,
    [now - MINUTE, now - MINUTE, now - MINUTE, ...where.params, now - DAY, now]
  );
  return row;
}

function check(db, { provider, model, connectionId = "", budgets = {}, promptTokens = 0, now }) {
  const cooldown = db.get(
    `SELECT MAX(expiresAtMs) AS untilMs FROM rateLimitCooldowns
     WHERE provider=? AND (model=? OR model='') AND (connectionId=? OR connectionId='') AND expiresAtMs>?`,
    [provider, model, connectionId, now]
  );
  const remaining = { rpm: null, rpd: null, tpm: null };
  let headroom = null;
  let retryAfterMs = cooldown?.untilMs ? cooldown.untilMs - now : 0;
  let reason = retryAfterMs ? "cooldown" : null;
  // Provider caps aggregate all models/accounts. Explicit model caps apply per account.
  const scopes = [
    { scope: { provider }, budget: budgets[provider] },
    { scope: { provider, model, connectionId }, budget: budgets[`${provider}/${model}`], wildcardConnection: true },
  ];
  for (const { scope, budget, wildcardConnection } of scopes) {
    if (!budget || typeof budget !== "object") continue;
    const usage = usageFor(db, scope, now, wildcardConnection);
    for (const kind of ["rpm", "rpd", "tpm"]) {
      const cap = budget[kind];
      if (!Number.isFinite(cap) || cap <= 0) continue;
      const left = Math.max(0, cap - usage[kind]);
      remaining[kind] = remaining[kind] === null ? left : Math.min(left, remaining[kind]);
      const fraction = Math.min(1, left / cap);
      headroom = headroom === null ? fraction : Math.min(headroom, fraction);
      const exceeded = usage[kind] >= cap || (kind === "tpm" && usage[kind] + Math.max(0, promptTokens) > cap);
      if (exceeded) {
        const window = kind === "rpd" ? DAY : MINUTE;
        const start = kind === "rpd" ? usage.dayStart : usage.minuteStart;
        const retry = Math.max(1, (start ?? now) + window - now);
        if (retry >= retryAfterMs) { retryAfterMs = retry; reason = kind; }
      }
    }
  }
  return { allowed: retryAfterMs === 0, remaining, headroom, retryAfterMs, reason };
}

export async function reserveRateLimit({ provider, model, connectionId = "", budgets = {}, promptTokens = 0, now = Date.now() }) {
  const db = await getAdapter();
  return db.transaction(() => {
    const result = check(db, { provider, model, connectionId, budgets, promptTokens, now });
    if (!result.allowed) return result;
    db.run("INSERT INTO rateLimitUsage(provider,model,connectionId,kind,tokens,createdAtMs) VALUES(?,?,?,'request',?,?)",
      [provider, model, connectionId, Math.max(0, Math.trunc(promptTokens)), now]);
    for (const kind of ["rpm", "rpd", "tpm"]) {
      if (result.remaining[kind] !== null) result.remaining[kind] = Math.max(0, result.remaining[kind] - (kind === "tpm" ? promptTokens : 1));
    }
    if (now - lastPruneAt > MINUTE) {
      db.run("DELETE FROM rateLimitUsage WHERE createdAtMs <= ?", [now - 2 * DAY]);
      db.run("DELETE FROM rateLimitCooldowns WHERE expiresAtMs <= ?", [now]);
      lastPruneAt = now;
    }
    return result;
  });
}

export async function recordTokenUsage({ provider, model, connectionId = "", tokens, now = Date.now() }) {
  if (!Number.isFinite(tokens) || !tokens) return;
  const db = await getAdapter();
  db.run("INSERT INTO rateLimitUsage(provider,model,connectionId,kind,tokens,createdAtMs) VALUES(?,?,?,'tokens',?,?)",
    [provider, model, connectionId, Math.trunc(tokens), now]);
}

export async function setCooldown({ provider, model = "", connectionId = "", expiresAtMs, source = "upstream" }) {
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return;
  const db = await getAdapter();
  db.run(`INSERT INTO rateLimitCooldowns(provider,model,connectionId,expiresAtMs,source,setAtMs) VALUES(?,?,?,?,?,?)
    ON CONFLICT(provider,model,connectionId) DO UPDATE SET
    expiresAtMs=MAX(rateLimitCooldowns.expiresAtMs,excluded.expiresAtMs),
    source=CASE WHEN excluded.expiresAtMs >= rateLimitCooldowns.expiresAtMs THEN excluded.source ELSE rateLimitCooldowns.source END,
    setAtMs=excluded.setAtMs`, [provider, model, connectionId, expiresAtMs, source, Date.now()]);
}

export async function clearCooldown({ provider, model, connectionId } = {}) {
  const db = await getAdapter();
  const where = scopeWhere({ provider, model, connectionId });
  db.run(`DELETE FROM rateLimitCooldowns WHERE ${where.sql}`, where.params);
}

export async function getRateLimits({ provider, model, connectionId, budgets = {} } = {}) {
  const db = await getAdapter();
  const now = Date.now();
  const where = scopeWhere({ provider, model, connectionId });
  const usage = db.all(`SELECT provider,model,connectionId,
    SUM(CASE WHEN kind='request' AND createdAtMs>? THEN 1 ELSE 0 END) AS rpm,
    SUM(CASE WHEN kind='request' THEN 1 ELSE 0 END) AS rpd,
    MAX(0,SUM(CASE WHEN createdAtMs>? THEN tokens ELSE 0 END)) AS tpm
    FROM rateLimitUsage WHERE ${where.sql} AND createdAtMs>? AND createdAtMs<=?
    GROUP BY provider,model,connectionId`, [now - MINUTE, now - MINUTE, ...where.params, now - DAY, now]);
  const cooldowns = db.all(`SELECT provider,model,connectionId,expiresAtMs,source FROM rateLimitCooldowns
    WHERE ${where.sql} AND expiresAtMs>? ORDER BY expiresAtMs`, [...where.params, now]);
  return { usage, cooldowns, budgets };
}

export async function getModelAvailability({ provider, model, budgets = {} }) {
  const db = await getAdapter();
  const now = Date.now();
  const connections = db.all("SELECT id FROM providerConnections WHERE provider=? AND isActive=1", [provider]);
  let retryAfterMs = Infinity;
  let available = false;
  let headroom = null;
  let limitedHeadroom = null;
  for (const connection of connections.length ? connections : [{ id: "noauth" }]) {
    const result = check(db, { provider, model, connectionId: connection.id, budgets, now });
    if (result.allowed) {
      available = true;
      if (result.headroom !== null) headroom = Math.max(headroom ?? 0, result.headroom);
    } else {
      if (result.headroom !== null) limitedHeadroom = Math.max(limitedHeadroom ?? 0, result.headroom);
      retryAfterMs = Math.min(retryAfterMs, result.retryAfterMs);
    }
  }
  return { limited: !available, headroom: available ? headroom : limitedHeadroom,
    retryAfterMs: available ? 0 : Number.isFinite(retryAfterMs) ? retryAfterMs : 0 };
}




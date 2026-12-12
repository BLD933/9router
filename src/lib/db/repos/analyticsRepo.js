import { getAdapter } from "../driver.js";
import { AI_PROVIDERS } from "@/shared/constants/providers";

const RANGES = { "24h": 86400000, "7d": 7 * 86400000, "30d": 30 * 86400000 };
const RETENTION_MS = RANGES["30d"];
const ERROR_CATEGORIES = ["rate_limit", "authentication", "timeout", "cancelled", "upstream", "invalid_request", "network", "other"];
// Prefer known HTTP failures; use message heuristics for otherwise unclassified failures.
const ERROR_CATEGORY_SQL = `CASE
  WHEN outcome IN ('success','cache_hit') THEN NULL
  WHEN status=429 THEN 'rate_limit'
  WHEN status IN (401,403) THEN 'authentication'
  WHEN status IN (408,504) THEN 'timeout'
  WHEN status=499 THEN 'cancelled'
  WHEN status>=500 THEN 'upstream'
  WHEN status>=400 THEN 'invalid_request'
  WHEN lower(COALESCE(errorSummary,'')) LIKE '%timeout%' OR lower(COALESCE(errorSummary,'')) LIKE '%timed out%' THEN 'timeout'
  WHEN lower(COALESCE(errorSummary,'')) LIKE '%abort%' OR lower(COALESCE(errorSummary,'')) LIKE '%cancelled%' OR lower(COALESCE(errorSummary,'')) LIKE '%canceled%' THEN 'cancelled'
  WHEN status=0 OR lower(COALESCE(errorSummary,'')) LIKE '%network%' OR lower(COALESCE(errorSummary,'')) LIKE '%fetch failed%' OR lower(COALESCE(errorSummary,'')) LIKE '%econn%' THEN 'network'
  ELSE 'other' END`;
let lastPruneAt = 0;

function boundedNumber(value, fallback = 0) {
  return Number.isFinite(value) ? Math.max(0, value) : fallback;
}

function filters({ range = "24h", provider, model, connectionId } = {}) {
  const now = Date.now();
  const conditions = ["timestamp >= ?", "timestamp <= ?"];
  const params = [new Date(now - (RANGES[range] || RANGES["24h"])).toISOString(), new Date(now).toISOString()];
  if (provider !== undefined) { conditions.push("provider = ?"); params.push(provider); }
  if (model !== undefined) { conditions.push("model = ?"); params.push(model); }
  if (connectionId !== undefined) { conditions.push("COALESCE(connectionId,'') = ?"); params.push(connectionId); }
  return { sql: conditions.join(" AND "), params };
}

export async function recordAttempt({
  requestId, ordinal = 1, provider, model, connectionId = "", outcome, status = 200,
  ttftMs = null, durationMs = 0, promptTokens = 0, completionTokens = 0,
  errorSummary = null, kind = "chat", timestamp = new Date().toISOString(),
}) {
  const db = await getAdapter();
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid attempt timestamp");
  timestamp = date.toISOString();
  const hour = `${timestamp.slice(0, 13)}:00:00.000Z`;
  const duration = boundedNumber(durationMs);
  const ttft = Number.isFinite(ttftMs) && ttftMs >= 0 ? ttftMs : null;
  const input = Math.trunc(boundedNumber(promptTokens));
  const output = Math.trunc(boundedNumber(completionTokens));
  return db.transaction(() => {
    const inserted = db.run(
      `INSERT INTO requestAttempts(requestId,timestamp,ordinal,provider,model,connectionId,outcome,status,kind,ttftMs,durationMs,promptTokens,completionTokens,errorSummary)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [requestId, timestamp, ordinal, provider, model, connectionId, outcome, status, kind, ttft, duration, input, output,
        errorSummary == null ? null : String(errorSummary).slice(0, 1000)]
    );
    // Probes inform routing, but are not user traffic. Cache hits have no upstream latency.
    if (kind !== "probe") {
      const isChat = kind === "chat";
      const success = outcome === "success" ? 1 : 0;
      const cacheHit = outcome === "cache_hit" ? 1 : 0;
      db.run(
        `INSERT INTO requestHourly(hour,provider,model,totalRequests,successCount,errorCount,cacheHitCount,promptTokens,completionTokens,sumLatencyMs,sumTtftMs,ttftCount)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(hour,provider,model) DO UPDATE SET
           totalRequests=totalRequests+excluded.totalRequests, successCount=successCount+excluded.successCount,
           errorCount=errorCount+excluded.errorCount, cacheHitCount=cacheHitCount+excluded.cacheHitCount,
           promptTokens=promptTokens+excluded.promptTokens, completionTokens=completionTokens+excluded.completionTokens,
           sumLatencyMs=sumLatencyMs+excluded.sumLatencyMs, sumTtftMs=sumTtftMs+excluded.sumTtftMs, ttftCount=ttftCount+excluded.ttftCount`,
        [hour, provider, model, isChat ? 1 : 0, isChat ? success : 0, isChat && !success ? 1 : 0, cacheHit,
          isChat ? input : 0, isChat ? output : 0, isChat ? duration : 0, isChat ? ttft ?? 0 : 0, isChat && ttft !== null ? 1 : 0]
      );
    }
    const now = Date.now();
    if (now - lastPruneAt > 3600000) {
      const cutoff = new Date(now - RETENTION_MS).toISOString();
      db.run("DELETE FROM requestAttempts WHERE timestamp < ?", [cutoff]);
      db.run("DELETE FROM requestHourly WHERE hour < ?", [cutoff.slice(0, 13) + ":00:00.000Z"]);
      lastPruneAt = now;
    }
    return Number(inserted.lastInsertRowid);
  });
}

function modelMetrics(db, where, includeProbes = false) {
  return db.all(
    `WITH ranked AS (
      SELECT provider,model,outcome,ttftMs,durationMs,promptTokens,completionTokens,
        ROW_NUMBER() OVER(PARTITION BY provider,model ORDER BY durationMs) AS position,
        COUNT(*) OVER(PARTITION BY provider,model) AS samples
      FROM requestAttempts WHERE ${where.sql} AND ${includeProbes ? "kind IN ('chat','probe')" : "kind='chat'"}
    )
    SELECT provider,model,COUNT(*) AS requests,
      AVG(CASE WHEN outcome='success' THEN 1.0 ELSE 0.0 END) AS successRate,
      SUM(COALESCE(promptTokens,0)) AS promptTokens,SUM(COALESCE(completionTokens,0)) AS completionTokens,
      SUM(COALESCE(promptTokens,0)+COALESCE(completionTokens,0)) AS totalTokens,
      AVG(ttftMs) AS avgTtftMs,AVG(durationMs) AS avgLatencyMs,
      MAX(CASE WHEN position=(samples+1)/2 THEN durationMs END) AS p50LatencyMs,
      MAX(CASE WHEN position=(95*samples+99)/100 THEN durationMs END) AS p95LatencyMs,
      AVG(CASE WHEN outcome='success' AND completionTokens>0 AND ttftMs IS NOT NULL AND durationMs>ttftMs
        THEN completionTokens*1000.0/(durationMs-ttftMs) END) AS avgTokPerSec,
      COALESCE((SELECT MAX(expiresAtMs) FROM rateLimitCooldowns AS cooldown
        WHERE cooldown.provider=ranked.provider AND (cooldown.model=ranked.model OR cooldown.model='') AND expiresAtMs>?),0) AS cooldownUntilMs
    FROM ranked GROUP BY provider,model ORDER BY provider,model`,
    [...where.params, Date.now()]
  );
}

export async function getRoutingMetrics() {
  const db = await getAdapter();
  return modelMetrics(db, filters(), true);
}

function boundedInteger(value, fallback, max) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? Math.min(number, max) : fallback;
}

function getHistory(db, where, options, providerNames) {
  const page = boundedInteger(options.page, 1, 1000);
  const limit = boundedInteger(options.limit, 50, 100);
  const retainedSince = new Date(Date.parse(where.params[1]) - RETENTION_MS).toISOString();
  const conditions = [where.sql, "kind!='probe'"];
  const params = [...where.params];
  const query = typeof options.q === "string" ? options.q.trim().slice(0, 200).toLowerCase() : "";
  if (query) {
    const providers = [...providerNames].filter(([, name]) => name.toLowerCase().includes(query)).map(([id]) => id);
    const fields = ["requestId", "provider", "model", "connectionId", "errorSummary"];
    const search = fields.map(field => `instr(lower(COALESCE(${field},'')),?)>0`);
    params.push(...fields.map(() => query));
    if (providers.length) {
      search.push(`provider IN (${providers.map(() => "?").join(",")})`);
      params.push(...providers);
    }
    conditions.push(`(${search.join(" OR ")})`);
  }
  if (ERROR_CATEGORIES.includes(options.errorCategory)) {
    conditions.push(`(${ERROR_CATEGORY_SQL})=?`);
    params.push(options.errorCategory);
  }
  // Match any attempt, then summarize the complete retained chain, not only the matching provider.
  const cte = `WITH matching AS (
    SELECT DISTINCT requestId FROM requestAttempts WHERE ${conditions.join(" AND ")}
  ), ranked AS (
    SELECT *,ROW_NUMBER() OVER(PARTITION BY requestId ORDER BY ordinal DESC,id DESC) AS finalPosition
    FROM requestAttempts WHERE timestamp>=? AND timestamp<=? AND kind!='probe'
      AND requestId IN (SELECT requestId FROM matching)
  ), requests AS (
    SELECT requestId,MIN(timestamp) AS startedAt,MAX(timestamp) AS timestamp,COUNT(*) AS attemptCount,
      SUM(CASE WHEN kind='chat' THEN 1 ELSE 0 END) AS upstreamAttempts,
      SUM(CASE WHEN kind='chat' AND outcome!='success' THEN 1 ELSE 0 END) AS failedAttempts,
      SUM(CASE WHEN kind='chat' THEN COALESCE(promptTokens,0) ELSE 0 END) AS promptTokens,
      SUM(CASE WHEN kind='chat' THEN COALESCE(completionTokens,0) ELSE 0 END) AS completionTokens,
      SUM(CASE WHEN kind='chat' THEN durationMs ELSE 0 END) AS durationMs,
      MAX(CASE WHEN finalPosition=1 THEN provider END) AS provider,
      MAX(CASE WHEN finalPosition=1 THEN model END) AS model,
      MAX(CASE WHEN finalPosition=1 THEN connectionId END) AS connectionId,
      MAX(CASE WHEN finalPosition=1 THEN outcome END) AS outcome,
      MAX(CASE WHEN finalPosition=1 THEN status END) AS status
    FROM ranked GROUP BY requestId
  )`;
  params.push(retainedSince, where.params[1]);
  const outcome = ["success", "error", "cache_hit"].includes(options.outcome) ? options.outcome : null;
  const resultFilter = outcome === "error" ? " WHERE outcome NOT IN ('success','cache_hit')" : outcome ? " WHERE outcome=?" : "";
  if (outcome && outcome !== "error") params.push(outcome);
  const total = db.get(`${cte} SELECT COUNT(*) AS total FROM requests${resultFilter}`, params).total;
  const requests = db.all(
    `${cte} SELECT * FROM requests${resultFilter} ORDER BY timestamp DESC,requestId LIMIT ? OFFSET ?`,
    [...params, limit, (page - 1) * limit]
  ).map(row => ({ ...row, providerName: providerNames.get(row.provider) || row.provider,
    totalTokens: row.promptTokens + row.completionTokens, failoverCount: Math.max(0, row.upstreamAttempts - 1), attempts: [] }));
  if (requests.length) {
    const byRequest = new Map(requests.map(row => [row.requestId, row]));
    const attempts = db.all(
      `SELECT *,${ERROR_CATEGORY_SQL} AS errorCategory FROM requestAttempts
       WHERE timestamp>=? AND timestamp<=? AND kind!='probe' AND requestId IN (${requests.map(() => "?").join(",")}) ORDER BY ordinal,id`,
      [retainedSince, where.params[1], ...byRequest.keys()]
    );
    for (const attempt of attempts) byRequest.get(attempt.requestId).attempts.push({
      ...attempt, providerName: providerNames.get(attempt.provider) || attempt.provider,
    });
  }
  return { requests, page, limit, total, totalPages: Math.ceil(total / limit), maxPage: 1000 };
}
export async function getAnalytics(options = {}) {
  const db = await getAdapter();
  const where = filters(options);
  const providerNames = new Map();
  for (const provider of Object.values(AI_PROVIDERS)) {
    providerNames.set(provider.id, provider.name || provider.id);
    if (provider.alias) providerNames.set(provider.alias, provider.name || provider.id);
  }
  for (const node of db.all("SELECT id,name FROM providerNodes")) if (node.name) providerNames.set(node.id, node.name);
  const label = row => ({ ...row, providerName: providerNames.get(row.provider) || row.provider });
  const providerOptions = db.all(
    "SELECT DISTINCT provider FROM requestAttempts WHERE timestamp>=? AND timestamp<=? AND kind!='probe' ORDER BY provider", where.params.slice(0, 2)
  ).map(row => ({ id: row.provider, name: providerNames.get(row.provider) || row.provider }));
  const logical = db.get(
    `SELECT COUNT(*) AS totalRequests,COALESCE(SUM(succeeded),0) AS succeeded,COALESCE(SUM(cached),0) AS cached
     FROM (SELECT requestId,MAX(CASE WHEN outcome IN ('success','cache_hit') THEN 1 ELSE 0 END) AS succeeded,
       MAX(CASE WHEN outcome='cache_hit' THEN 1 ELSE 0 END) AS cached
       FROM requestAttempts WHERE ${where.sql} AND kind!='probe' GROUP BY requestId)`, where.params
  );
  const models = modelMetrics(db, where).map(label);
  const totals = db.get(
    `SELECT COUNT(*) AS totalAttempts,COALESCE(SUM(promptTokens),0) AS promptTokens,COALESCE(SUM(completionTokens),0) AS completionTokens,
      AVG(CASE WHEN outcome='success' AND completionTokens>0 AND ttftMs IS NOT NULL AND durationMs>ttftMs
        THEN completionTokens*1000.0/(durationMs-ttftMs) END) AS avgTokPerSec
     FROM requestAttempts WHERE ${where.sql} AND kind='chat'`, where.params
  );
  // Discrete nearest-rank percentiles match the model table, including even sample counts.
  const median = db.get(
    `WITH samples AS (SELECT ttftMs,ROW_NUMBER() OVER(ORDER BY ttftMs) AS position,COUNT(*) OVER() AS samples
      FROM requestAttempts WHERE ${where.sql} AND kind='chat' AND ttftMs IS NOT NULL)
     SELECT ttftMs FROM samples WHERE position=(samples+1)/2`, where.params
  );
  // Aggregate raw bounded timestamps so the first/last partial hours respect the exact range.
  const hourly = db.all(
    `SELECT substr(timestamp,1,13)||':00:00.000Z' AS hour,COUNT(*) AS requests,
      SUM(CASE WHEN outcome='success' THEN 0 ELSE 1 END) AS errors,
      AVG(CASE WHEN outcome='success' THEN 0.0 ELSE 1.0 END) AS errorRate,
      AVG(ttftMs) AS avgTtftMs,AVG(durationMs) AS avgLatencyMs,
      SUM(COALESCE(promptTokens,0)) AS promptTokens,SUM(COALESCE(completionTokens,0)) AS completionTokens,
      SUM(COALESCE(promptTokens,0)+COALESCE(completionTokens,0)) AS totalTokens
     FROM requestAttempts WHERE ${where.sql} AND kind='chat' GROUP BY hour ORDER BY hour`, where.params
  );
  const breakdown = (dimensions, selection = dimensions) => db.all(
    `SELECT ${selection},COUNT(*) AS attempts,COUNT(DISTINCT requestId) AS requests,
      SUM(CASE WHEN outcome='success' THEN 1 ELSE 0 END) AS successes,
      SUM(CASE WHEN outcome='success' THEN 0 ELSE 1 END) AS errors,
      AVG(CASE WHEN outcome='success' THEN 1.0 ELSE 0.0 END) AS successRate,AVG(durationMs) AS avgLatencyMs,
      SUM(COALESCE(promptTokens,0)) AS promptTokens,SUM(COALESCE(completionTokens,0)) AS completionTokens,
      SUM(COALESCE(promptTokens,0)+COALESCE(completionTokens,0)) AS totalTokens
     FROM requestAttempts WHERE ${where.sql} AND kind='chat'
     GROUP BY ${dimensions} ORDER BY attempts DESC,${dimensions}`, where.params
  ).map(label);
  const providers = breakdown("provider");
  const connections = breakdown("provider,COALESCE(connectionId,'')", "provider,COALESCE(connectionId,'') AS connectionId");
  const errorRows = db.all(
    `SELECT substr(timestamp,1,13)||':00:00.000Z' AS hour,${ERROR_CATEGORY_SQL} AS category,
      COUNT(*) AS count FROM requestAttempts WHERE ${where.sql} AND kind='chat' AND outcome!='success'
     GROUP BY hour,category ORDER BY hour,category`, where.params
  );
  const categoryCounts = new Map(ERROR_CATEGORIES.map(category => [category, 0]));
  const errorHours = new Map(hourly.map(row => [row.hour, { hour: row.hour, total: row.errors, ...Object.fromEntries(ERROR_CATEGORIES.map(category => [category, 0])) }]));
  for (const row of errorRows) {
    categoryCounts.set(row.category, (categoryCounts.get(row.category) || 0) + row.count);
    errorHours.get(row.hour)[row.category] = row.count;
  }
  const errors = { total: errorRows.reduce((sum, row) => sum + row.count, 0),
    categories: [...categoryCounts].map(([category, count]) => ({ category, count })), hourly: [...errorHours.values()] };
  const history = getHistory(db, where, options, providerNames);
  return {
    summary: {
      totalRequests: logical.totalRequests,
      totalAttempts: totals.totalAttempts,
      successRate: logical.totalRequests ? logical.succeeded / logical.totalRequests : 0,
      medianTtftMs: median?.ttftMs ?? null,
      avgTokPerSec: totals.avgTokPerSec ?? null,
      cacheHitRate: logical.totalRequests ? logical.cached / logical.totalRequests : 0,
      promptTokens: totals.promptTokens, completionTokens: totals.completionTokens,
      totalTokens: totals.promptTokens + totals.completionTokens,
    },
    models, hourly, traces: history.requests,
    tokens: { promptTokens: totals.promptTokens, completionTokens: totals.completionTokens,
      totalTokens: totals.promptTokens + totals.completionTokens,
      hourly: hourly.map(({ hour, promptTokens, completionTokens, totalTokens }) => ({ hour, promptTokens, completionTokens, totalTokens })) },
    breakdowns: { providers, models, connections }, errors, history, providerOptions,
    providerNames: Object.fromEntries(providerNames),
  };
}

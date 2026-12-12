// ⚠️ AGENT/DEV: Bump this by +1 EVERY TIME you change the schema below
// (add/remove/alter a table, column, or index in TABLES). It drives the
// pre-change safety backup in migrate.js: when the stored version is lower,
// one lightweight DB backup is taken before applying schema changes. Forgetting
// to bump only skips that backup — it does NOT break the additive auto-sync.
export const SCHEMA_VERSION = 4;

export const PRAGMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 30000000;
PRAGMA cache_size = -64000;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`;

// Declarative current schema. Used by syncSchemaFromTables() to
// auto-add missing tables/columns/indexes after versioned migrations.
// For destructive changes (drop/rename/type-change), write a migration file.
export const TABLES = {
  _meta: {
    columns: {
      key: "TEXT PRIMARY KEY",
      value: "TEXT NOT NULL",
    },
  },
  settings: {
    columns: {
      id: "INTEGER PRIMARY KEY CHECK (id = 1)",
      data: "TEXT NOT NULL",
    },
  },
  providerConnections: {
    columns: {
      id: "TEXT PRIMARY KEY",
      provider: "TEXT NOT NULL",
      authType: "TEXT NOT NULL",
      name: "TEXT",
      email: "TEXT",
      priority: "INTEGER",
      isActive: "INTEGER DEFAULT 1",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pc_provider ON providerConnections(provider)",
      "CREATE INDEX IF NOT EXISTS idx_pc_provider_active ON providerConnections(provider, isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pc_priority ON providerConnections(provider, priority)",
    ],
  },
  providerNodes: {
    columns: {
      id: "TEXT PRIMARY KEY",
      type: "TEXT",
      name: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_pn_type ON providerNodes(type)"],
  },
  proxyPools: {
    columns: {
      id: "TEXT PRIMARY KEY",
      isActive: "INTEGER DEFAULT 1",
      testStatus: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pp_active ON proxyPools(isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pp_status ON proxyPools(testStatus)",
    ],
  },
  apiKeys: {
    columns: {
      id: "TEXT PRIMARY KEY",
      key: "TEXT UNIQUE NOT NULL",
      name: "TEXT",
      machineId: "TEXT",
      isActive: "INTEGER DEFAULT 1",
      createdAt: "TEXT NOT NULL",
      // Per-key access control. Additive columns, picked up by
      // syncSchemaFromTables() on boot; existing rows read as unrestricted (0).
      accessRestricted: "INTEGER DEFAULT 0",
      accessAllow: "TEXT",
      note: "TEXT",
      // Per-key usage limit (USD or tokens per reset period) + expiry; null = none.
      limitType: "TEXT",
      limitValue: "REAL",
      limitReset: "TEXT",
      expiresAt: "TEXT",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_ak_key ON apiKeys(key)"],
  },
  combos: {
    columns: {
      id: "TEXT PRIMARY KEY",
      name: "TEXT UNIQUE NOT NULL",
      kind: "TEXT",
      models: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_combo_name ON combos(name)"],
  },
  kv: {
    columns: {
      scope: "TEXT NOT NULL",
      key: "TEXT NOT NULL",
      value: "TEXT NOT NULL",
    },
    primaryKey: "PRIMARY KEY (scope, key)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope)"],
  },
  usageHistory: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      apiKey: "TEXT",
      endpoint: "TEXT",
      promptTokens: "INTEGER DEFAULT 0",
      completionTokens: "INTEGER DEFAULT 0",
      cost: "REAL DEFAULT 0",
      status: "TEXT",
      tokens: "TEXT",
      meta: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_uh_ts ON usageHistory(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_uh_provider ON usageHistory(provider)",
      "CREATE INDEX IF NOT EXISTS idx_uh_model ON usageHistory(model)",
      "CREATE INDEX IF NOT EXISTS idx_uh_conn ON usageHistory(connectionId)",
      "CREATE INDEX IF NOT EXISTS idx_uh_key_ts ON usageHistory(apiKey, timestamp)",
    ],
  },
  usageDaily: {
    columns: {
      dateKey: "TEXT PRIMARY KEY",
      data: "TEXT NOT NULL",
    },
  },
  requestDetails: {
    columns: {
      id: "TEXT PRIMARY KEY",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      status: "TEXT",
      data: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rd_ts ON requestDetails(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd_provider ON requestDetails(provider)",
      "CREATE INDEX IF NOT EXISTS idx_rd_model ON requestDetails(model)",
      "CREATE INDEX IF NOT EXISTS idx_rd_conn ON requestDetails(connectionId)",
    ],
  },
  responseCache: {
    columns: {
      id: "TEXT PRIMARY KEY",
      key: "TEXT UNIQUE NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      cachedAt: "TEXT NOT NULL",
      ttlMs: "INTEGER DEFAULT 300000",
      responseHeaders: "TEXT",
      bodyHash: "TEXT",
      bodyJson: "TEXT NOT NULL DEFAULT ''",
      status: "INTEGER NOT NULL DEFAULT 200",
      expiresAtMs: "INTEGER NOT NULL DEFAULT 0",
      hitCount: "INTEGER NOT NULL DEFAULT 0",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rc_key ON responseCache(key)",
      "CREATE INDEX IF NOT EXISTS idx_rc_cachedAt ON responseCache(cachedAt)",
      "CREATE INDEX IF NOT EXISTS idx_rc_expiry ON responseCache(expiresAtMs)",
    ],
  },
  requestAttempts: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      requestId: "TEXT NOT NULL",
      timestamp: "TEXT NOT NULL",
      ordinal: "INTEGER NOT NULL",
      provider: "TEXT NOT NULL",
      model: "TEXT NOT NULL",
      connectionId: "TEXT NOT NULL DEFAULT ''",
      outcome: "TEXT NOT NULL",
      status: "INTEGER NOT NULL DEFAULT 200",
      kind: "TEXT NOT NULL DEFAULT 'chat'",
      ttftMs: "REAL",
      durationMs: "REAL NOT NULL",
      promptTokens: "INTEGER NOT NULL DEFAULT 0",
      completionTokens: "INTEGER NOT NULL DEFAULT 0",
      errorSummary: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_ra_ts ON requestAttempts(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_ra_model ON requestAttempts(provider, model, timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_ra_request ON requestAttempts(requestId, ordinal)",
    ],
  },
  requestHourly: {
    columns: {
      hour: "TEXT NOT NULL",
      provider: "TEXT NOT NULL",
      model: "TEXT NOT NULL",
      totalRequests: "INTEGER NOT NULL DEFAULT 0",
      successCount: "INTEGER NOT NULL DEFAULT 0",
      errorCount: "INTEGER NOT NULL DEFAULT 0",
      cacheHitCount: "INTEGER NOT NULL DEFAULT 0",
      promptTokens: "INTEGER NOT NULL DEFAULT 0",
      completionTokens: "INTEGER NOT NULL DEFAULT 0",
      sumLatencyMs: "REAL NOT NULL DEFAULT 0",
      sumTtftMs: "REAL NOT NULL DEFAULT 0",
      ttftCount: "INTEGER NOT NULL DEFAULT 0",
    },
    primaryKey: "PRIMARY KEY (hour, provider, model)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_rh_hour ON requestHourly(hour DESC)"],
  },
  rateLimitUsage: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      provider: "TEXT NOT NULL",
      model: "TEXT NOT NULL",
      connectionId: "TEXT NOT NULL",
      kind: "TEXT NOT NULL",
      tokens: "INTEGER NOT NULL DEFAULT 0",
      createdAtMs: "INTEGER NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rlu_scope ON rateLimitUsage(provider, model, connectionId, createdAtMs)",
      "CREATE INDEX IF NOT EXISTS idx_rlu_time ON rateLimitUsage(createdAtMs)",
    ],
  },
  rateLimitCooldowns: {
    columns: {
      provider: "TEXT NOT NULL",
      model: "TEXT NOT NULL",
      connectionId: "TEXT NOT NULL",
      expiresAtMs: "INTEGER NOT NULL",
      source: "TEXT NOT NULL DEFAULT 'upstream'",
      setAtMs: "INTEGER NOT NULL",
    },
    primaryKey: "PRIMARY KEY (provider, model, connectionId)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_rlc_expiry ON rateLimitCooldowns(expiresAtMs)"],
  },
};

export function buildCreateTableSql(name, def) {
  const cols = Object.entries(def.columns).map(([k, v]) => `${k} ${v}`);
  if (def.primaryKey) cols.push(def.primaryKey);
  return `CREATE TABLE IF NOT EXISTS ${name} (${cols.join(", ")})`;
}

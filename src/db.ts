import { createClient, type Client, type InValue } from '@libsql/client';

let sharedClient: Client | null = null;
let sharedInitPromise: Promise<void> | null = null;
let sharedMode: 'turso' | 'memory' = 'memory';

export function isTursoConfigured(): boolean {
  const url = (process.env.TURSO_DATABASE_URL || '').trim();
  return Boolean(url && !url.includes('your_turso'));
}

export function getDbMode(): 'turso' | 'memory' {
  return sharedMode;
}

export function createLibsqlClient(customUrl?: string): Client {
  if (customUrl === ':memory:') {
    return createClient({ url: ':memory:' });
  }

  const url = (customUrl || process.env.TURSO_DATABASE_URL || '').trim();
  const authToken = (process.env.TURSO_AUTH_TOKEN || '').trim();

  if (url && !url.includes('your_turso')) {
    sharedMode = 'turso';
    return createClient({
      url,
      ...(authToken ? { authToken } : {}),
    });
  }

  sharedMode = 'memory';
  return createClient({ url: ':memory:' });
}

export function getDbClient(): Client {
  if (!sharedClient) {
    sharedClient = createLibsqlClient();
    if (sharedMode === 'turso') {
      console.log('[Turso] Cliente libSQL conectado a la nube.');
    } else {
      console.log('[Turso] TURSO_DATABASE_URL no detectada; modo libSQL en memoria activo para desarrollo local.');
    }
  }
  return sharedClient;
}

export const TURSO_SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS _migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS chat_sessions (
    composite_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    title TEXT NOT NULL,
    last_provider TEXT NOT NULL DEFAULT 'Unknown',
    message_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_updated
    ON chat_sessions(user_id, updated_at DESC)`,

  `CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    composite_session_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    message TEXT NOT NULL,
    response TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'Unknown',
    model TEXT NOT NULL DEFAULT '',
    latency_ms REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_chat_messages_user_session
    ON chat_messages(user_id, session_id, id DESC)`,

  `CREATE INDEX IF NOT EXISTS idx_chat_messages_composite
    ON chat_messages(composite_session_id, id DESC)`,

  `CREATE TABLE IF NOT EXISTS knowledge_entries (
    id TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL DEFAULT 1,
    user_id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK(scope IN ('user', 'global')),
    topic_key TEXT NOT NULL,
    statement TEXT NOT NULL,
    keywords TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL CHECK(source_type IN ('user_correction', 'web_verified')),
    confidence REAL NOT NULL,
    corroboration_count INTEGER NOT NULL DEFAULT 0,
    disputed INTEGER NOT NULL DEFAULT 0,
    dispute_context_json TEXT,
    evidence_urls_json TEXT NOT NULL DEFAULT '[]',
    volatility TEXT NOT NULL DEFAULT 'durable',
    embedding_blob BLOB,
    embedding_model TEXT,
    embedding_dim INTEGER,
    superseded_by TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    usage_count INTEGER NOT NULL DEFAULT 0
  )`,

  `CREATE INDEX IF NOT EXISTS idx_knowledge_scope_user
    ON knowledge_entries(scope, user_id, superseded_by)`,

  `CREATE INDEX IF NOT EXISTS idx_knowledge_topic
    ON knowledge_entries(topic_key)`,

  `CREATE INDEX IF NOT EXISTS idx_knowledge_expires
    ON knowledge_entries(expires_at)`,

  `CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
    statement,
    keywords,
    content='knowledge_entries',
    content_rowid='rowid'
  )`,

  `CREATE TRIGGER IF NOT EXISTS knowledge_ai AFTER INSERT ON knowledge_entries BEGIN
    INSERT INTO knowledge_fts(rowid, statement, keywords)
    VALUES (new.rowid, new.statement, new.keywords);
  END`,

  `CREATE TRIGGER IF NOT EXISTS knowledge_ad AFTER DELETE ON knowledge_entries BEGIN
    INSERT INTO knowledge_fts(knowledge_fts, rowid, statement, keywords)
    VALUES ('delete', old.rowid, old.statement, old.keywords);
  END`,

  `CREATE TRIGGER IF NOT EXISTS knowledge_au AFTER UPDATE OF statement, keywords ON knowledge_entries BEGIN
    INSERT INTO knowledge_fts(knowledge_fts, rowid, statement, keywords)
    VALUES ('delete', old.rowid, old.statement, old.keywords);
    INSERT INTO knowledge_fts(rowid, statement, keywords)
    VALUES (new.rowid, new.statement, new.keywords);
  END`,

  `CREATE TABLE IF NOT EXISTS verified_cache (
    cache_key TEXT PRIMARY KEY,
    volatility TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    confidence REAL NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS usage_budgets (
    user_id TEXT NOT NULL,
    budget_date TEXT NOT NULL,
    searches_used INTEGER NOT NULL DEFAULT 0,
    judge_calls_used INTEGER NOT NULL DEFAULT 0,
    corrections_used INTEGER NOT NULL DEFAULT 0,
    distillations_used INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, budget_date)
  )`,

  `CREATE TABLE IF NOT EXISTS turn_evaluations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    query_hash TEXT NOT NULL,
    retrieved_count INTEGER NOT NULL DEFAULT 0,
    confidence REAL NOT NULL,
    source_count INTEGER NOT NULL DEFAULT 0,
    contradiction_count INTEGER NOT NULL DEFAULT 0,
    distilled_count INTEGER NOT NULL DEFAULT 0,
    second_pass_used INTEGER NOT NULL DEFAULT 0,
    second_pass_discarded INTEGER NOT NULL DEFAULT 0,
    cache_hit INTEGER NOT NULL DEFAULT 0,
    latency_ms REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
];

export async function applySchemaToClient(client: Client): Promise<void> {
  for (const sql of TURSO_SCHEMA_STATEMENTS) {
    await client.execute(sql);
  }

  const rowRes = await client.execute('SELECT COALESCE(MAX(version), 0) AS current FROM _migrations');
  const currentVersion = Number(rowRes.rows[0]?.current ?? 0);
  if (currentVersion < 1) {
    await client.execute({
      sql: 'INSERT OR IGNORE INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)',
      args: [1, 'initial_turso_schema', new Date().toISOString()] as InValue[],
    });
  }
}

export async function ensureTursoSchema(): Promise<Client> {
  const client = getDbClient();
  if (!sharedInitPromise) {
    sharedInitPromise = applySchemaToClient(client).catch((err) => {
      sharedInitPromise = null;
      throw err;
    });
  }
  await sharedInitPromise;
  return client;
}

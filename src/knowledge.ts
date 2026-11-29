import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  bufferToFloat32,
  calculateConfidence,
  cosineSimilarity,
  deriveConfidenceLabel,
  extractDomain,
  float32ToBuffer,
  getDomainAuthorityWeight,
  getTtlMs,
  normalizeCacheKey,
  sanitizeExternalSnippet,
  type KnowledgeScope,
  type KnowledgeSourceType,
  type VolatilityCategory,
} from './critical.ts';
import { EMBEDDING_DIM, EMBEDDING_MODEL, generateEmbedding768 } from './embeddings.ts';

export const SCHEMA_VERSION = 1;
export const VECTOR_SCAN_MAX_ENTRIES = 2000;
export const VECTOR_SCAN_WARNING_THRESHOLD = 1600; // 80% de 2,000

export const BUDGET_LIMITS = {
  ANON_SEARCHES_PER_DAY: 10,
  AUTH_SEARCHES_PER_DAY: 20,
  JUDGE_CALLS_PER_DAY: 50,
  CORRECTIONS_PER_DAY: 20,
  DISTILLATIONS_PER_DAY: 40,
};

export interface DisputeContext {
  webClaim: string;
  webSource: string;
  webUrl?: string;
  detectedAt: string;
}

export interface KnowledgeEntry {
  id: string;
  schemaVersion: number;
  userId: string;
  scope: KnowledgeScope;
  topicKey: string;
  statement: string;
  keywords: string[];
  sourceType: KnowledgeSourceType;
  confidence: number;
  corroborationCount: number;
  disputed: boolean;
  disputeContext: DisputeContext | null;
  evidenceUrls: string[];
  volatility: VolatilityCategory;
  supersededBy: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  usageCount: number;
  // Derivado solo al serializar/renderizar (nunca guardado como columna en BD)
  derivedLabel?: string;
  derivedTier?: 'high' | 'medium' | 'low' | 'disputed';
}

export interface BudgetStatus {
  budgetDate: string;
  searchesUsed: number;
  searchesMax: number;
  judgeCallsUsed: number;
  judgeCallsMax: number;
  correctionsUsed: number;
  correctionsMax: number;
  distillationsUsed: number;
  distillationsMax: number;
  allowSecondPass: boolean;
  highConfidenceDistillOnly: boolean;
  searchExhausted: boolean;
  judgeExhausted: boolean;
  correctionExhausted: boolean;
}

export interface KnowledgeListResponse {
  entries: KnowledgeEntry[];
  totalActive: number;
  vectorLimit: number;
  vectorCapacityWarning: boolean;
  vectorPrefiltered: boolean;
  budget: BudgetStatus;
}

interface RawKnowledgeRow {
  rowid?: number;
  id: string;
  schema_version: number;
  user_id: string;
  scope: string;
  topic_key: string;
  statement: string;
  keywords: string;
  source_type: string;
  confidence: number;
  corroboration_count: number;
  disputed: number;
  dispute_context_json: string | null;
  evidence_urls_json: string;
  volatility: string;
  embedding_blob: Uint8Array | null;
  embedding_model: string | null;
  embedding_dim: number | null;
  superseded_by: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
  usage_count: number;
}

function getSupabaseConfig(): { url: string; key: string } | null {
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || '').trim();
  if (!url || !key || url.includes('your_supabase')) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  return { url, key };
}

function resolveSafeDbPath(customPath?: string): string {
  if (customPath === ':memory:') return ':memory:';
  const baseDir = path.resolve(process.cwd(), 'data');
  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
  if (customPath) {
    const resolved = path.resolve(customPath);
    if (resolved.startsWith(baseDir + path.sep)) {
      return resolved;
    }
  }
  return path.join(baseDir, 'nova_knowledge.db');
}

function rowToEntry(row: RawKnowledgeRow): KnowledgeEntry {
  let evidenceUrls: string[] = [];
  try {
    const parsed = JSON.parse(row.evidence_urls_json || '[]');
    if (Array.isArray(parsed)) evidenceUrls = parsed.filter((u) => typeof u === 'string');
  } catch {
    evidenceUrls = [];
  }

  let disputeContext: DisputeContext | null = null;
  if (row.dispute_context_json) {
    try {
      const parsed = JSON.parse(row.dispute_context_json) as DisputeContext;
      if (parsed && typeof parsed.webClaim === 'string') disputeContext = parsed;
    } catch {
      disputeContext = null;
    }
  }

  const sourceType: KnowledgeSourceType =
    row.source_type === 'user_correction' ? 'user_correction' : 'web_verified';
  const disputed = row.disputed === 1;
  const derived = deriveConfidenceLabel(row.confidence, sourceType, disputed);

  return {
    id: row.id,
    schemaVersion: row.schema_version,
    userId: row.user_id,
    scope: row.scope === 'global' ? 'global' : 'user',
    topicKey: row.topic_key,
    statement: row.statement,
    keywords: (row.keywords || '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean),
    sourceType,
    confidence: row.confidence,
    corroborationCount: row.corroboration_count,
    disputed,
    disputeContext,
    evidenceUrls,
    volatility: (row.volatility as VolatilityCategory) || 'durable',
    supersededBy: row.superseded_by,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    usageCount: row.usage_count,
    derivedLabel: derived.label,
    derivedTier: derived.tier,
  };
}

export class KnowledgeStore {
  private db: DatabaseSync;
  private dbPath: string;
  private capacityWarned = false;
  private fetchImpl: typeof fetch;
  private hydratedUsers = new Map<string, number>();
  private globalHydrated = false;

  constructor(
    customPath?: string,
    options?: { fetchImpl?: typeof fetch; skipHydrate?: boolean }
  ) {
    this.dbPath = resolveSafeDbPath(customPath);
    this.fetchImpl = options?.fetchImpl || fetch;
    this.db = new DatabaseSync(this.dbPath);
    this.runMigrations();
    if (this.dbPath !== ':memory:') {
      this.migrateLegacyJsonIfPresent();
      if (!options?.skipHydrate && getSupabaseConfig()) {
        this.scheduleSupabaseSync(() => this.hydrateFromSupabaseAsync());
      }
    }
  }

  private runMigrations(): void {
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const currentRow = this.db
      .prepare('SELECT COALESCE(MAX(version), 0) AS current FROM _migrations')
      .get() as { current: number } | undefined;
    const currentVersion = currentRow?.current ?? 0;

    const migrations: Array<{ version: number; name: string; sql: string }> = [
      {
        version: 1,
        name: 'initial_knowledge_schema',
        sql: `
          CREATE TABLE IF NOT EXISTS knowledge_entries (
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
          );

          CREATE INDEX IF NOT EXISTS idx_knowledge_scope_user
            ON knowledge_entries(scope, user_id, superseded_by);
          CREATE INDEX IF NOT EXISTS idx_knowledge_topic
            ON knowledge_entries(topic_key);
          CREATE INDEX IF NOT EXISTS idx_knowledge_expires
            ON knowledge_entries(expires_at);

          CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
            statement,
            keywords,
            content='knowledge_entries',
            content_rowid='rowid'
          );

          CREATE TRIGGER IF NOT EXISTS knowledge_ai AFTER INSERT ON knowledge_entries BEGIN
            INSERT INTO knowledge_fts(rowid, statement, keywords)
            VALUES (new.rowid, new.statement, new.keywords);
          END;

          CREATE TRIGGER IF NOT EXISTS knowledge_ad AFTER DELETE ON knowledge_entries BEGIN
            INSERT INTO knowledge_fts(knowledge_fts, rowid, statement, keywords)
            VALUES ('delete', old.rowid, old.statement, old.keywords);
          END;

          CREATE TRIGGER IF NOT EXISTS knowledge_au AFTER UPDATE OF statement, keywords ON knowledge_entries BEGIN
            INSERT INTO knowledge_fts(knowledge_fts, rowid, statement, keywords)
            VALUES ('delete', old.rowid, old.statement, old.keywords);
            INSERT INTO knowledge_fts(rowid, statement, keywords)
            VALUES (new.rowid, new.statement, new.keywords);
          END;

          CREATE TABLE IF NOT EXISTS verified_cache (
            cache_key TEXT PRIMARY KEY,
            volatility TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            confidence REAL NOT NULL,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS usage_budgets (
            user_id TEXT NOT NULL,
            budget_date TEXT NOT NULL,
            searches_used INTEGER NOT NULL DEFAULT 0,
            judge_calls_used INTEGER NOT NULL DEFAULT 0,
            corrections_used INTEGER NOT NULL DEFAULT 0,
            distillations_used INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (user_id, budget_date)
          );

          CREATE TABLE IF NOT EXISTS turn_evaluations (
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
          );
        `,
      },
    ];

    for (const mig of migrations) {
      if (mig.version <= currentVersion) continue;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(mig.sql);
        this.db
          .prepare('INSERT INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(mig.version, mig.name, new Date().toISOString());
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  private migrateLegacyJsonIfPresent(): void {
    const legacyPath = path.resolve(process.cwd(), 'data', 'knowledge.json');
    if (!fs.existsSync(legacyPath)) return;
    try {
      const raw = fs.readFileSync(legacyPath, 'utf8');
      const items = JSON.parse(raw);
      if (!Array.isArray(items) || items.length === 0) return;

      const insertStmt = this.db.prepare(`
        INSERT OR IGNORE INTO knowledge_entries (
          id, schema_version, user_id, scope, topic_key, statement, keywords,
          source_type, confidence, corroboration_count, disputed, evidence_urls_json,
          volatility, created_at, updated_at, usage_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      this.db.exec('BEGIN IMMEDIATE');
      try {
        const now = new Date().toISOString();
        for (const item of items) {
          if (!item || typeof item.statement !== 'string') continue;
          const id = typeof item.id === 'string' && item.id ? item.id : randomUUID();
          const keywords = Array.isArray(item.keywords)
            ? item.keywords.join(', ')
            : String(item.keywords || '');
          insertStmt.run(
            id,
            SCHEMA_VERSION,
            typeof item.userId === 'string' ? item.userId : 'anonymous',
            item.scope === 'global' ? 'global' : 'user',
            typeof item.topicKey === 'string' ? item.topicKey : 'legacy_fact',
            item.statement.slice(0, 300),
            keywords,
            item.sourceType === 'user_correction' ? 'user_correction' : 'web_verified',
            typeof item.confidence === 'number' ? item.confidence : 0.6,
            typeof item.corroborationCount === 'number' ? item.corroborationCount : 0,
            0,
            JSON.stringify(Array.isArray(item.evidenceUrls) ? item.evidenceUrls : []),
            typeof item.volatility === 'string' ? item.volatility : 'durable',
            typeof item.createdAt === 'string' ? item.createdAt : now,
            typeof item.updatedAt === 'string' ? item.updatedAt : now,
            0
          );
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
      fs.renameSync(legacyPath, `${legacyPath}.migrated`);
    } catch (err) {
      console.warn('[Knowledge] Fallo migración JSON legado:', err instanceof Error ? err.message : err);
    }
  }

  public getAppliedMigrations(): Array<{ version: number; name: string; applied_at: string }> {
    return this.db
      .prepare('SELECT version, name, applied_at FROM _migrations ORDER BY version ASC')
      .all() as Array<{ version: number; name: string; applied_at: string }>;
  }

  public close(): void {
    this.db.close();
  }

  // ── Presupuestos diarios (Contrato 8) ──────────────────────────────────────

  public getBudgetStatus(userId: string, isAuthenticated = false): BudgetStatus {
    const budgetDate = new Date().toISOString().slice(0, 10);
    const row = this.db
      .prepare(
        `SELECT searches_used, judge_calls_used, corrections_used, distillations_used
         FROM usage_budgets WHERE user_id = ? AND budget_date = ?`
      )
      .get(userId, budgetDate) as
      | {
          searches_used: number;
          judge_calls_used: number;
          corrections_used: number;
          distillations_used: number;
        }
      | undefined;

    const searchesUsed = row?.searches_used ?? 0;
    const judgeCallsUsed = row?.judge_calls_used ?? 0;
    const correctionsUsed = row?.corrections_used ?? 0;
    const distillationsUsed = row?.distillations_used ?? 0;

    const searchesMax = isAuthenticated
      ? BUDGET_LIMITS.AUTH_SEARCHES_PER_DAY
      : BUDGET_LIMITS.ANON_SEARCHES_PER_DAY;
    const judgeCallsMax = BUDGET_LIMITS.JUDGE_CALLS_PER_DAY;
    const correctionsMax = BUDGET_LIMITS.CORRECTIONS_PER_DAY;
    const distillationsMax = BUDGET_LIMITS.DISTILLATIONS_PER_DAY;

    return {
      budgetDate,
      searchesUsed,
      searchesMax,
      judgeCallsUsed,
      judgeCallsMax,
      correctionsUsed,
      correctionsMax,
      distillationsUsed,
      distillationsMax,
      allowSecondPass: searchesUsed < Math.floor(searchesMax * 0.8),
      highConfidenceDistillOnly:
        judgeCallsUsed >= Math.floor(judgeCallsMax * 0.8) ||
        distillationsUsed >= Math.floor(distillationsMax * 0.8),
      searchExhausted: searchesUsed >= searchesMax,
      judgeExhausted: judgeCallsUsed >= judgeCallsMax,
      correctionExhausted: correctionsUsed >= correctionsMax,
    };
  }

  public consumeBudget(
    userId: string,
    field: 'searches_used' | 'judge_calls_used' | 'corrections_used' | 'distillations_used',
    amount = 1
  ): void {
    const budgetDate = new Date().toISOString().slice(0, 10);
    this.db
      .prepare(
        `INSERT INTO usage_budgets (user_id, budget_date, ${field})
         VALUES (?, ?, ?)
         ON CONFLICT(user_id, budget_date)
         DO UPDATE SET ${field} = ${field} + excluded.${field}`
      )
      .run(userId, budgetDate, amount);
  }

  // ── Caché Semántica Verificada (Contrato 7) ───────────────────────────────

  public getCachedVerification<T>(
    rawQuery: string,
    volatility: VolatilityCategory,
    timezone = 'UTC'
  ): { cacheKey: string; payload: T; confidence: number } | null {
    const { cacheKey } = normalizeCacheKey(rawQuery, volatility, timezone);
    const nowIso = new Date().toISOString();
    const row = this.db
      .prepare(
        `SELECT payload_json, confidence, expires_at
         FROM verified_cache WHERE cache_key = ?`
      )
      .get(cacheKey) as { payload_json: string; confidence: number; expires_at: string } | undefined;

    if (!row) return null;
    if (row.expires_at <= nowIso) {
      this.db.prepare('DELETE FROM verified_cache WHERE cache_key = ?').run(cacheKey);
      return null;
    }

    try {
      return {
        cacheKey,
        payload: JSON.parse(row.payload_json) as T,
        confidence: row.confidence,
      };
    } catch {
      return null;
    }
  }

  public setCachedVerification(
    rawQuery: string,
    volatility: VolatilityCategory,
    timezone: string,
    payload: unknown,
    confidence: number
  ): string {
    const { cacheKey } = normalizeCacheKey(rawQuery, volatility, timezone);
    const { cacheTtlMs } = getTtlMs(volatility);
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + cacheTtlMs).toISOString();

    this.db
      .prepare(
        `INSERT INTO verified_cache (cache_key, volatility, payload_json, confidence, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           confidence = excluded.confidence,
           expires_at = excluded.expires_at,
           created_at = excluded.created_at`
      )
      .run(cacheKey, volatility, JSON.stringify(payload), confidence, expiresAt, createdAt);

    return cacheKey;
  }

  // ── Purga & Capacidad Vectorial (Contrato 2) ───────────────────────────────

  public purgeExpiredEphemeral(): number {
    const nowIso = new Date().toISOString();
    const result = this.db
      .prepare(
        `DELETE FROM knowledge_entries
         WHERE expires_at IS NOT NULL AND expires_at <= ?`
      )
      .run(nowIso);
    return Number(result.changes || 0);
  }

  public getActiveCount(userId?: string): number {
    const row = userId
      ? (this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM knowledge_entries
             WHERE superseded_by IS NULL AND (scope = 'global' OR user_id = ?)`
          )
          .get(userId) as { cnt: number })
      : (this.db
          .prepare('SELECT COUNT(*) AS cnt FROM knowledge_entries WHERE superseded_by IS NULL')
          .get() as { cnt: number });
    return row?.cnt ?? 0;
  }

  private checkVectorCapacity(): {
    activeCount: number;
    warning: boolean;
    prefilterRequired: boolean;
  } {
    let activeCount = this.getActiveCount();
    if (activeCount > VECTOR_SCAN_MAX_ENTRIES) {
      this.purgeExpiredEphemeral();
      activeCount = this.getActiveCount();
    }
    const warning = activeCount >= VECTOR_SCAN_WARNING_THRESHOLD;
    if (warning && !this.capacityWarned) {
      this.capacityWarned = true;
      console.warn(
        `[Knowledge] Vector scan al ${Math.round((activeCount / VECTOR_SCAN_MAX_ENTRIES) * 100)}% del límite (${activeCount}/${VECTOR_SCAN_MAX_ENTRIES}).`
      );
    }
    return {
      activeCount,
      warning,
      prefilterRequired: activeCount > VECTOR_SCAN_MAX_ENTRIES,
    };
  }

  // ── Inserción, Deduplicación Semántica y Supersede (Contratos 2, 4, 5) ────

  public async upsertKnowledge(params: {
    userId: string;
    scope: KnowledgeScope;
    topicKey: string;
    statement: string;
    keywords: string[];
    sourceType: KnowledgeSourceType;
    confidence: number;
    evidenceUrls?: string[];
    evidenceDomains?: string[];
    volatility?: VolatilityCategory;
    precomputedEmbedding?: Float32Array | null;
    skipEmbedding?: boolean;
  }): Promise<{ entry: KnowledgeEntry; action: 'inserted' | 'corroborated' | 'superseded' | 'blocked' }> {
    const { cleanText, injectionDetected } = sanitizeExternalSnippet(params.statement);
    if (injectionDetected || cleanText.length < 8) {
      throw new Error('Contenido rechazado por sanitización');
    }

    const volatility: VolatilityCategory = params.volatility || 'durable';
    if (volatility === 'market_price' && params.sourceType === 'web_verified') {
      // Contrato 3D: precios de mercado (TTL 5m) solo van en caché, no se persisten a largo plazo
      const now = new Date().toISOString();
      return {
        entry: {
          id: 'ephemeral-price',
          schemaVersion: SCHEMA_VERSION,
          userId: params.userId,
          scope: params.scope,
          topicKey: params.topicKey,
          statement: cleanText,
          keywords: params.keywords,
          sourceType: params.sourceType,
          confidence: params.confidence,
          corroborationCount: 0,
          disputed: false,
          disputeContext: null,
          evidenceUrls: params.evidenceUrls || [],
          volatility,
          supersededBy: null,
          expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
          createdAt: now,
          updatedAt: now,
          usageCount: 0,
        },
        action: 'blocked',
      };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const { memoryTtlMs } = getTtlMs(volatility);
    const expiresAt = memoryTtlMs ? new Date(nowMs + memoryTtlMs).toISOString() : null;

    const embedding =
      params.precomputedEmbedding !== undefined
        ? params.precomputedEmbedding
        : params.skipEmbedding
        ? null
        : await generateEmbedding768(cleanText);

    const activeRows = (
      params.scope === 'global'
        ? this.db
            .prepare(
              `SELECT * FROM knowledge_entries
               WHERE superseded_by IS NULL AND scope = 'global'
               ORDER BY updated_at DESC
               LIMIT ?`
            )
            .all(VECTOR_SCAN_MAX_ENTRIES)
        : this.db
            .prepare(
              `SELECT * FROM knowledge_entries
               WHERE superseded_by IS NULL AND scope = 'user' AND user_id = ?
               ORDER BY updated_at DESC
               LIMIT ?`
            )
            .all(params.userId, VECTOR_SCAN_MAX_ENTRIES)
    ) as unknown as RawKnowledgeRow[];

    let topicMatchRow: RawKnowledgeRow | null = null;
    let topicMatchSim = 0;
    let semanticMatchRow: RawKnowledgeRow | null = null;
    let semanticMatchSim = 0;

    for (const row of activeRows) {
      let rowSim = 0;
      if (embedding && row.embedding_blob && row.embedding_dim === EMBEDDING_DIM) {
        rowSim = cosineSimilarity(embedding, bufferToFloat32(row.embedding_blob));
      }
      if (row.topic_key === params.topicKey && !topicMatchRow) {
        topicMatchRow = row;
        topicMatchSim = rowSim;
      }
      if (rowSim >= 0.90 && rowSim > semanticMatchSim) {
        semanticMatchSim = rowSim;
        semanticMatchRow = row;
      }
    }

    // Prioriza coincidencia semántica >= 0.90 (incluso con distinto topic_key) y usa topic_key como respaldo
    let matchedRow: RawKnowledgeRow | null = null;
    let matchedVectorSim = 0;
    if (semanticMatchRow) {
      matchedRow = semanticMatchRow;
      matchedVectorSim = semanticMatchSim;
    } else if (topicMatchRow) {
      matchedRow = topicMatchRow;
      matchedVectorSim = topicMatchSim;
    }

    // Si llega un hecho web global, revisar si entra en conflicto o corrobora una corrección del usuario (>= 0.90)
    if (params.scope === 'global' && params.sourceType === 'web_verified' && params.userId) {
      const userCorrRows = this.db
        .prepare(
          `SELECT * FROM knowledge_entries
           WHERE superseded_by IS NULL AND scope = 'user' AND user_id = ? AND source_type = 'user_correction'
           ORDER BY updated_at DESC LIMIT 200`
        )
        .all(params.userId) as unknown as RawKnowledgeRow[];

      const normIncoming = cleanText.toLowerCase().replace(/\s+/g, ' ').trim();
      for (const uRow of userCorrRows) {
        let sim = 0;
        if (embedding && uRow.embedding_blob && uRow.embedding_dim === EMBEDDING_DIM) {
          sim = cosineSimilarity(embedding, bufferToFloat32(uRow.embedding_blob));
        }
        if (uRow.topic_key === params.topicKey || sim >= 0.90) {
          const normUser = uRow.statement.toLowerCase().replace(/\s+/g, ' ').trim();
          if (normUser === normIncoming || sim >= 0.96) {
            this.corroborateEntry(uRow.id, params.confidence);
          } else if (uRow.disputed === 0 && params.confidence >= 0.75) {
            this.markDisputed(uRow.id, {
              webClaim: cleanText,
              webSource: extractDomain((params.evidenceUrls && params.evidenceUrls[0]) || (params.evidenceDomains && params.evidenceDomains[0]) || 'web'),
              webUrl: params.evidenceUrls?.[0],
              detectedAt: nowIso,
            });
          }
          break;
        }
      }
    }

    const keywordsText = params.keywords.map((k) => k.trim()).filter(Boolean).join(', ');
    const evidenceUrlsJson = JSON.stringify((params.evidenceUrls || []).slice(0, 5));

    if (matchedRow) {
      const normExisting = matchedRow.statement.toLowerCase().replace(/\s+/g, ' ').trim();
      const normIncoming = cleanText.toLowerCase().replace(/\s+/g, ' ').trim();
      const sameMeaning =
        normExisting === normIncoming ||
        (matchedVectorSim >= 0.96 && params.sourceType === matchedRow.source_type);

      if (sameMeaning) {
        const newCorroboration = matchedRow.corroboration_count + 1;
        const recalculatedConf =
          matchedRow.source_type === 'user_correction'
            ? calculateConfidence({
                sourceType: 'user_correction',
                corroborationCount: newCorroboration,
                disputed: matchedRow.disputed === 1,
                webConfidence: params.confidence,
              })
            : Math.max(matchedRow.confidence, params.confidence);

        this.db
          .prepare(
            `UPDATE knowledge_entries
             SET corroboration_count = ?, confidence = ?, updated_at = ?, expires_at = COALESCE(?, expires_at)
             WHERE id = ?`
          )
          .run(newCorroboration, recalculatedConf, nowIso, expiresAt, matchedRow.id);

        const updated = this.db
          .prepare('SELECT * FROM knowledge_entries WHERE id = ?')
          .get(matchedRow.id) as unknown as RawKnowledgeRow;
        const entry = rowToEntry(updated);
        this.scheduleSupabaseSync(() => this.replicateToSupabase(entry));
        return { entry, action: 'corroborated' };
      }

      // Contrato 4: proteger hechos con corroboration_count >= 3 frente a supersede débil de 1 sola fuente no oficial
      if (
        matchedRow.corroboration_count >= 3 &&
        params.sourceType === 'web_verified'
      ) {
        const domains = params.evidenceDomains || (params.evidenceUrls || []).map(extractDomain);
        const uniqueDomains = new Set(domains.filter((d) => d && d !== 'unknown'));
        const maxAuth = Math.max(0, ...Array.from(uniqueDomains).map(getDomainAuthorityWeight));
        if (uniqueDomains.size < 2 && maxAuth < 0.85) {
          return { entry: rowToEntry(matchedRow), action: 'blocked' };
        }
      }

      // Supersede transaccional
      const newId = randomUUID();
      const targetTopicKey = matchedRow.topic_key || params.topicKey;

      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db
          .prepare(
            `INSERT INTO knowledge_entries (
              id, schema_version, user_id, scope, topic_key, statement, keywords,
              source_type, confidence, corroboration_count, disputed, evidence_urls_json,
              volatility, embedding_blob, embedding_model, embedding_dim,
              superseded_by, expires_at, created_at, updated_at, usage_count
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0)`
          )
          .run(
            newId,
            SCHEMA_VERSION,
            params.userId,
            params.scope,
            targetTopicKey,
            cleanText,
            keywordsText,
            params.sourceType,
            params.confidence,
            params.sourceType === 'web_verified' ? 1 : 0,
            evidenceUrlsJson,
            volatility,
            embedding ? float32ToBuffer(embedding) : null,
            embedding ? EMBEDDING_MODEL : null,
            embedding ? EMBEDDING_DIM : null,
            expiresAt,
            nowIso,
            nowIso
          );

        this.db
          .prepare('UPDATE knowledge_entries SET superseded_by = ?, updated_at = ? WHERE id = ?')
          .run(newId, nowIso, matchedRow.id);

        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }

      const inserted = this.db
        .prepare('SELECT * FROM knowledge_entries WHERE id = ?')
        .get(newId) as unknown as RawKnowledgeRow;
      const entry = rowToEntry(inserted);
      const supersededOldId = matchedRow.id;
      this.scheduleSupabaseSync(async () => {
        await this.replicateToSupabase(entry);
        await this.patchSupersededInSupabase(supersededOldId, entry.id, nowIso);
      });
      return { entry, action: 'superseded' };
    }

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO knowledge_entries (
          id, schema_version, user_id, scope, topic_key, statement, keywords,
          source_type, confidence, corroboration_count, disputed, evidence_urls_json,
          volatility, embedding_blob, embedding_model, embedding_dim,
          superseded_by, expires_at, created_at, updated_at, usage_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0)`
      )
      .run(
        id,
        SCHEMA_VERSION,
        params.userId,
        params.scope,
        params.topicKey,
        cleanText,
        keywordsText,
        params.sourceType,
        params.confidence,
        params.sourceType === 'web_verified' ? 1 : 0,
        evidenceUrlsJson,
        volatility,
        embedding ? float32ToBuffer(embedding) : null,
        embedding ? EMBEDDING_MODEL : null,
        embedding ? EMBEDDING_DIM : null,
        expiresAt,
        nowIso,
        nowIso
      );

    const inserted = this.db
      .prepare('SELECT * FROM knowledge_entries WHERE id = ?')
      .get(id) as unknown as RawKnowledgeRow;
    const entry = rowToEntry(inserted);
    this.scheduleSupabaseSync(() => this.replicateToSupabase(entry));
    return { entry, action: 'inserted' };
  }

  // ── Retrieval Híbrido (gemini-embedding-2 768d -> FTS5 BM25 fallback) ─────

  public async retrieveRelevant(params: {
    userId: string;
    query: string;
    limit?: number;
    skipEmbedding?: boolean;
  }): Promise<{ entries: KnowledgeEntry[]; prefiltered: boolean; method: 'vector' | 'fts5' | 'empty' }> {
    const { userId, query, limit = 5, skipEmbedding = false } = params;
    this.purgeExpiredEphemeral();
    const { activeCount, prefilterRequired } = this.checkVectorCapacity();
    if (activeCount === 0) {
      return { entries: [], prefiltered: false, method: 'empty' };
    }

    const queryEmbedding = skipEmbedding ? null : await generateEmbedding768(query);
    const ftsQuery = this.buildSafeFtsQuery(query);

    let candidates: RawKnowledgeRow[] = [];

    if (prefilterRequired && ftsQuery) {
      // > 2,000 entradas activas: pre-filtro FTS5 (top 300 BM25) antes de coseno
      candidates = this.db
        .prepare(
          `SELECT ke.* FROM knowledge_fts
           JOIN knowledge_entries ke ON ke.rowid = knowledge_fts.rowid
           WHERE knowledge_fts MATCH ?
             AND ke.superseded_by IS NULL
             AND (ke.scope = 'global' OR ke.user_id = ?)
           ORDER BY bm25(knowledge_fts)
           LIMIT 300`
        )
        .all(ftsQuery, userId) as unknown as RawKnowledgeRow[];
    }

    if (candidates.length === 0) {
      candidates = this.db
        .prepare(
          `SELECT * FROM knowledge_entries
           WHERE superseded_by IS NULL
             AND (scope = 'global' OR user_id = ?)
           ORDER BY updated_at DESC, usage_count DESC
           LIMIT ?`
        )
        .all(userId, VECTOR_SCAN_MAX_ENTRIES) as unknown as RawKnowledgeRow[];
    }

    if (queryEmbedding) {
      const scored = candidates
        .map((row) => {
          let sim = 0;
          if (row.embedding_blob && row.embedding_dim === EMBEDDING_DIM) {
            sim = cosineSimilarity(queryEmbedding, bufferToFloat32(row.embedding_blob));
          } else {
            // Coincidencia léxica parcial si la entrada no tiene vector
            const qTokens = ftsQuery ? ftsQuery.split(' OR ') : [];
            const txt = `${row.statement} ${row.keywords}`.toLowerCase();
            const hits = qTokens.filter((t) => txt.includes(t.replace(/"/g, '').toLowerCase())).length;
            sim = qTokens.length > 0 ? (hits / qTokens.length) * 0.6 : 0;
          }
          return { row, sim };
        })
        .filter((x) => x.sim >= 0.38)
        .sort((a, b) => {
          // Contrato 4: desempate por corroboration_count cuando diferencia < 0.03
          if (Math.abs(b.sim - a.sim) < 0.03) {
            if (b.row.corroboration_count !== a.row.corroboration_count) {
              return b.row.corroboration_count - a.row.corroboration_count;
            }
            return b.row.confidence - a.row.confidence;
          }
          return b.sim - a.sim;
        })
        .slice(0, limit);

      if (scored.length > 0) {
        this.incrementUsage(scored.map((s) => s.row.id));
        return {
          entries: scored.map((s) => rowToEntry(s.row)),
          prefiltered: prefilterRequired,
          method: 'vector',
        };
      }
    }

    // Fallback FTS5 (BM25)
    if (ftsQuery) {
      const ftsRows = this.db
        .prepare(
          `SELECT ke.* FROM knowledge_fts
           JOIN knowledge_entries ke ON ke.rowid = knowledge_fts.rowid
           WHERE knowledge_fts MATCH ?
             AND ke.superseded_by IS NULL
             AND (ke.scope = 'global' OR ke.user_id = ?)
           ORDER BY bm25(knowledge_fts), ke.corroboration_count DESC
           LIMIT ?`
        )
        .all(ftsQuery, userId, limit) as unknown as RawKnowledgeRow[];

      if (ftsRows.length > 0) {
        this.incrementUsage(ftsRows.map((r) => r.id));
        return {
          entries: ftsRows.map(rowToEntry),
          prefiltered: prefilterRequired,
          method: 'fts5',
        };
      }
    }

    return { entries: [], prefiltered: prefilterRequired, method: 'fts5' };
  }

  public searchFtsDirect(ftsExpression: string): KnowledgeEntry[] {
    const rows = this.db
      .prepare(
        `SELECT ke.* FROM knowledge_fts
         JOIN knowledge_entries ke ON ke.rowid = knowledge_fts.rowid
         WHERE knowledge_fts MATCH ?
         ORDER BY bm25(knowledge_fts)`
      )
      .all(ftsExpression) as unknown as RawKnowledgeRow[];
    return rows.map(rowToEntry);
  }

  private buildSafeFtsQuery(raw: string): string {
    const tokens = (raw || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 2)
      .slice(0, 8);
    if (tokens.length === 0) return '';
    return tokens.map((t) => `"${t}"`).join(' OR ');
  }

  private incrementUsage(ids: string[]): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare('UPDATE knowledge_entries SET usage_count = usage_count + 1 WHERE id = ?');
    for (const id of ids) {
      stmt.run(id);
    }
  }

  // ── Corroboración & Disputas (Contratos 4 & 5) ─────────────────────────────

  public corroborateEntry(entryId: string, webConfidence: number): KnowledgeEntry | null {
    const row = this.db
      .prepare('SELECT * FROM knowledge_entries WHERE id = ?')
      .get(entryId) as unknown as RawKnowledgeRow | undefined;
    if (!row) return null;

    const newCount = row.corroboration_count + 1;
    const nextConf =
      row.source_type === 'user_correction'
        ? calculateConfidence({
            sourceType: 'user_correction',
            corroborationCount: newCount,
            disputed: row.disputed === 1,
            webConfidence,
          })
        : Math.max(row.confidence, webConfidence);

    this.db
      .prepare(
        `UPDATE knowledge_entries
         SET corroboration_count = ?, confidence = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(newCount, nextConf, new Date().toISOString(), entryId);

    const updated = this.db
      .prepare('SELECT * FROM knowledge_entries WHERE id = ?')
      .get(entryId) as unknown as RawKnowledgeRow;
    const entry = rowToEntry(updated);
    this.scheduleSupabaseSync(() => this.replicateToSupabase(entry));
    return entry;
  }

  public markDisputed(entryId: string, dispute: DisputeContext): KnowledgeEntry | null {
    const row = this.db
      .prepare('SELECT * FROM knowledge_entries WHERE id = ?')
      .get(entryId) as unknown as RawKnowledgeRow | undefined;
    if (!row) return null;

    this.db
      .prepare(
        `UPDATE knowledge_entries
         SET disputed = 1, confidence = 0.40, dispute_context_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(JSON.stringify(dispute), new Date().toISOString(), entryId);

    const updated = this.db
      .prepare('SELECT * FROM knowledge_entries WHERE id = ?')
      .get(entryId) as unknown as RawKnowledgeRow;
    const entry = rowToEntry(updated);
    this.scheduleSupabaseSync(() => this.replicateToSupabase(entry));
    return entry;
  }

  public async resolveDispute(
    userId: string,
    entryId: string,
    action: 'confirm_user' | 'accept_web'
  ): Promise<KnowledgeEntry | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM knowledge_entries
         WHERE id = ? AND (user_id = ? OR scope = 'global')`
      )
      .get(entryId, userId) as unknown as RawKnowledgeRow | undefined;
    if (!row) return null;

    const nowIso = new Date().toISOString();
    if (action === 'confirm_user') {
      this.db
        .prepare(
          `UPDATE knowledge_entries
           SET disputed = 0, confidence = 0.60, dispute_context_json = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(nowIso, entryId);
      const updated = this.db
        .prepare('SELECT * FROM knowledge_entries WHERE id = ?')
        .get(entryId) as unknown as RawKnowledgeRow;
      const entry = rowToEntry(updated);
      this.scheduleSupabaseSync(() => this.replicateToSupabase(entry));
      return entry;
    }

    // accept_web: supersede con el dato web almacenado en dispute_context_json
    const current = rowToEntry(row);
    const webStatement = current.disputeContext?.webClaim || current.statement;
    const webUrl = current.disputeContext?.webUrl ? [current.disputeContext.webUrl] : current.evidenceUrls;

    const { entry } = await this.upsertKnowledge({
      userId,
      scope: current.scope,
      topicKey: current.topicKey,
      statement: webStatement,
      keywords: current.keywords,
      sourceType: 'web_verified',
      confidence: 0.82,
      evidenceUrls: webUrl,
      volatility: current.volatility,
    });
    return entry;
  }

  // ── API de Gestión para el Usuario ─────────────────────────────────────────

  public listKnowledge(params: {
    userId: string;
    isAuthenticated?: boolean;
    filter?: 'all' | 'web_verified' | 'user_correction' | 'disputed';
    query?: string;
    limit?: number;
  }): KnowledgeListResponse {
    const { userId, isAuthenticated = false, filter = 'all', query = '', limit = 60 } = params;
    this.purgeExpiredEphemeral();
    const cap = this.checkVectorCapacity();

    const conditions = [`superseded_by IS NULL`, `(scope = 'global' OR user_id = ?)`];
    const args: Array<string | number> = [userId];

    if (filter === 'web_verified' || filter === 'user_correction') {
      conditions.push(`source_type = ?`);
      args.push(filter);
    } else if (filter === 'disputed') {
      conditions.push(`disputed = 1`);
    }

    const q = query.trim().toLowerCase();
    if (q) {
      conditions.push(`(LOWER(statement) LIKE ? OR LOWER(keywords) LIKE ? OR LOWER(topic_key) LIKE ?)`);
      const likeArg = `%${q}%`;
      args.push(likeArg, likeArg, likeArg);
    }

    args.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM knowledge_entries
         WHERE ${conditions.join(' AND ')}
         ORDER BY disputed DESC, updated_at DESC
         LIMIT ?`
      )
      .all(...args) as unknown as RawKnowledgeRow[];

    const visibleTotal = this.getActiveCount(userId);

    return {
      entries: rows.map(rowToEntry),
      totalActive: visibleTotal,
      vectorLimit: VECTOR_SCAN_MAX_ENTRIES,
      vectorCapacityWarning: cap.warning,
      vectorPrefiltered: cap.prefilterRequired,
      budget: this.getBudgetStatus(userId, isAuthenticated),
    };
  }

  public deleteEntry(userId: string, entryId: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM knowledge_entries WHERE id = ? AND (user_id = ? OR scope = 'global')`)
      .run(entryId, userId);
    const removed = Number(res.changes || 0) > 0;
    if (removed) {
      this.scheduleSupabaseSync(() => this.deleteEntryFromSupabase(entryId));
    }
    return removed;
  }

  public clearUserEntries(userId: string): number {
    const res = this.db
      .prepare(`DELETE FROM knowledge_entries WHERE user_id = ? AND scope = 'user'`)
      .run(userId);
    const removedCount = Number(res.changes || 0);
    if (removedCount > 0) {
      this.scheduleSupabaseSync(() => this.deleteUserEntriesFromSupabase(userId));
    }
    return removedCount;
  }

  public recordTurnEvaluation(params: {
    userId: string;
    queryHash: string;
    retrievedCount: number;
    confidence: number;
    sourceCount: number;
    contradictionCount: number;
    distilledCount: number;
    secondPassUsed: boolean;
    secondPassDiscarded: boolean;
    cacheHit: boolean;
    latencyMs: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO turn_evaluations (
          user_id, query_hash, retrieved_count, confidence, source_count,
          contradiction_count, distilled_count, second_pass_used, second_pass_discarded,
          cache_hit, latency_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.userId,
        params.queryHash,
        params.retrievedCount,
        params.confidence,
        params.sourceCount,
        params.contradictionCount,
        params.distilledCount,
        params.secondPassUsed ? 1 : 0,
        params.secondPassDiscarded ? 1 : 0,
        params.cacheHit ? 1 : 0,
        params.latencyMs,
        new Date().toISOString()
      );
  }

  // ── Persistencia Híbrida Asíncrona (Supabase opcional, nunca bloqueante) ──

  public scheduleUserHydration(userId: string): void {
    if (!userId || !getSupabaseConfig()) return;
    const now = Date.now();
    const lastSync = this.hydratedUsers.get(userId) ?? 0;
    if (now - lastSync < 5 * 60 * 1000) return;
    this.hydratedUsers.set(userId, now);
    this.scheduleSupabaseSync(() => this.hydrateFromSupabaseAsync(userId));
  }

  private scheduleSupabaseSync(task: () => Promise<void>): void {
    if (!getSupabaseConfig()) return;
    setImmediate(() => {
      void task().catch((err) => {
        console.error(
          '[Supabase] Error en sincronización asíncrona (SQLite local intacto):',
          err instanceof Error ? err.message : String(err)
        );
      });
    });
  }

  private async replicateToSupabase(entry: KnowledgeEntry): Promise<void> {
    const cfg = getSupabaseConfig();
    if (!cfg) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await this.fetchImpl(`${cfg.url}/rest/v1/knowledge_entries`, {
        method: 'POST',
        headers: {
          apikey: cfg.key,
          Authorization: `Bearer ${cfg.key}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        },
        body: JSON.stringify({
          id: entry.id,
          schema_version: entry.schemaVersion,
          user_id: entry.userId,
          scope: entry.scope,
          topic_key: entry.topicKey,
          statement: entry.statement,
          keywords: entry.keywords.join(', '),
          source_type: entry.sourceType,
          confidence: entry.confidence,
          corroboration_count: entry.corroborationCount,
          disputed: entry.disputed,
          dispute_context_json: entry.disputeContext ? JSON.stringify(entry.disputeContext) : null,
          evidence_urls: entry.evidenceUrls,
          volatility: entry.volatility,
          superseded_by: entry.supersededBy,
          expires_at: entry.expiresAt,
          created_at: entry.createdAt,
          updated_at: entry.updatedAt,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error(
          `[Supabase] Error replicando entrada ${entry.id} (HTTP ${res.status}): ${body.slice(0, 160)}`
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async patchSupersededInSupabase(
    oldEntryId: string,
    newEntryId: string,
    updatedAt: string
  ): Promise<void> {
    const cfg = getSupabaseConfig();
    if (!cfg) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await this.fetchImpl(
        `${cfg.url}/rest/v1/knowledge_entries?id=eq.${encodeURIComponent(oldEntryId)}`,
        {
          method: 'PATCH',
          headers: {
            apikey: cfg.key,
            Authorization: `Bearer ${cfg.key}`,
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          },
          body: JSON.stringify({
            superseded_by: newEntryId,
            updated_at: updatedAt,
          }),
          signal: controller.signal,
        }
      );
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error(
          `[Supabase] Error marcando superseded_by en ${oldEntryId} (HTTP ${res.status}): ${body.slice(0, 160)}`
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async deleteEntryFromSupabase(entryId: string): Promise<void> {
    const cfg = getSupabaseConfig();
    if (!cfg) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await this.fetchImpl(
        `${cfg.url}/rest/v1/knowledge_entries?id=eq.${encodeURIComponent(entryId)}`,
        {
          method: 'DELETE',
          headers: {
            apikey: cfg.key,
            Authorization: `Bearer ${cfg.key}`,
            Prefer: 'return=minimal',
          },
          signal: controller.signal,
        }
      );
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error(
          `[Supabase] Error eliminando entrada ${entryId} (HTTP ${res.status}): ${body.slice(0, 160)}`
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async deleteUserEntriesFromSupabase(userId: string): Promise<void> {
    const cfg = getSupabaseConfig();
    if (!cfg) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await this.fetchImpl(
        `${cfg.url}/rest/v1/knowledge_entries?user_id=eq.${encodeURIComponent(userId)}&scope=eq.user`,
        {
          method: 'DELETE',
          headers: {
            apikey: cfg.key,
            Authorization: `Bearer ${cfg.key}`,
            Prefer: 'return=minimal',
          },
          signal: controller.signal,
        }
      );
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error(
          `[Supabase] Error limpiando memoria de usuario ${userId} (HTTP ${res.status}): ${body.slice(0, 160)}`
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async hydrateFromSupabaseAsync(userId?: string): Promise<void> {
    const cfg = getSupabaseConfig();
    if (!cfg) return;
    if (!userId && this.globalHydrated) return;

    const filter = userId
      ? `superseded_by=is.null&or=(scope.eq.global,user_id.eq.${encodeURIComponent(userId)})`
      : `superseded_by=is.null&scope=eq.global`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await this.fetchImpl(
        `${cfg.url}/rest/v1/knowledge_entries?${filter}&order=updated_at.desc&limit=300`,
        {
          method: 'GET',
          headers: {
            apikey: cfg.key,
            Authorization: `Bearer ${cfg.key}`,
            Accept: 'application/json',
          },
          signal: controller.signal,
        }
      );
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error(
          `[Supabase] Error hidratando memoria remota (HTTP ${res.status}): ${body.slice(0, 160)}`
        );
        return;
      }
      const rows = (await res.json()) as Array<Record<string, unknown>>;
      if (!Array.isArray(rows) || rows.length === 0) {
        if (!userId) this.globalHydrated = true;
        return;
      }

      const stmt = this.db.prepare(`
        INSERT OR IGNORE INTO knowledge_entries (
          id, schema_version, user_id, scope, topic_key, statement, keywords,
          source_type, confidence, corroboration_count, disputed, dispute_context_json,
          evidence_urls_json, volatility, superseded_by, expires_at, created_at, updated_at, usage_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      `);

      const nowIso = new Date().toISOString();
      for (const r of rows) {
        if (!r || typeof r.id !== 'string' || typeof r.statement !== 'string') continue;
        const { cleanText, injectionDetected } = sanitizeExternalSnippet(r.statement);
        if (injectionDetected || cleanText.length < 8) continue;

        stmt.run(
          r.id,
          typeof r.schema_version === 'number' ? r.schema_version : SCHEMA_VERSION,
          typeof r.user_id === 'string' ? r.user_id : 'anonymous',
          r.scope === 'global' ? 'global' : 'user',
          typeof r.topic_key === 'string' ? r.topic_key : 'hecho_remoto',
          cleanText,
          typeof r.keywords === 'string' ? r.keywords : '',
          r.source_type === 'user_correction' ? 'user_correction' : 'web_verified',
          typeof r.confidence === 'number' ? r.confidence : 0.75,
          typeof r.corroboration_count === 'number' ? r.corroboration_count : 0,
          r.disputed ? 1 : 0,
          typeof r.dispute_context_json === 'string' ? r.dispute_context_json : null,
          JSON.stringify(Array.isArray(r.evidence_urls) ? r.evidence_urls : []),
          typeof r.volatility === 'string' ? r.volatility : 'durable',
          typeof r.superseded_by === 'string' ? r.superseded_by : null,
          typeof r.expires_at === 'string' ? r.expires_at : null,
          typeof r.created_at === 'string' ? r.created_at : nowIso,
          typeof r.updated_at === 'string' ? r.updated_at : nowIso
        );
      }
      if (!userId) this.globalHydrated = true;
    } finally {
      clearTimeout(timer);
    }
  }
}

let sharedStore: KnowledgeStore | null = null;

export function getKnowledgeStore(): KnowledgeStore {
  if (!sharedStore) {
    sharedStore = new KnowledgeStore();
  }
  return sharedStore;
}

export function initKnowledgeDb(): KnowledgeStore {
  return getKnowledgeStore();
}

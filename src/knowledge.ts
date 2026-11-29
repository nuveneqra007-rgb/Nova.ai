import { randomUUID } from 'node:crypto';
import type { Client, InValue, Row } from '@libsql/client';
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
import { applySchemaToClient, createLibsqlClient, getDbClient } from './db.ts';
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

interface ParsedKnowledgeRow {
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

function toUint8Array(blob: unknown): Uint8Array | null {
  if (!blob) return null;
  if (blob instanceof Uint8Array) return blob;
  if (blob instanceof ArrayBuffer) return new Uint8Array(blob);
  return null;
}

function parseRow(row: Row): ParsedKnowledgeRow {
  return {
    id: String(row.id ?? ''),
    schema_version: Number(row.schema_version ?? 1),
    user_id: String(row.user_id ?? 'anonymous'),
    scope: String(row.scope ?? 'user'),
    topic_key: String(row.topic_key ?? ''),
    statement: String(row.statement ?? ''),
    keywords: String(row.keywords ?? ''),
    source_type: String(row.source_type ?? 'web_verified'),
    confidence: Number(row.confidence ?? 0.5),
    corroboration_count: Number(row.corroboration_count ?? 0),
    disputed: Number(row.disputed ?? 0),
    dispute_context_json: row.dispute_context_json ? String(row.dispute_context_json) : null,
    evidence_urls_json: String(row.evidence_urls_json ?? '[]'),
    volatility: String(row.volatility ?? 'durable'),
    embedding_blob: toUint8Array(row.embedding_blob),
    embedding_model: row.embedding_model ? String(row.embedding_model) : null,
    embedding_dim: row.embedding_dim !== null && row.embedding_dim !== undefined ? Number(row.embedding_dim) : null,
    superseded_by: row.superseded_by ? String(row.superseded_by) : null,
    expires_at: row.expires_at ? String(row.expires_at) : null,
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
    usage_count: Number(row.usage_count ?? 0),
  };
}

function rowToEntry(row: ParsedKnowledgeRow): KnowledgeEntry {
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
  private client: Client;
  private ownsClient: boolean;
  private capacityWarned = false;
  private initPromise: Promise<void> | null = null;

  constructor(customUrl?: string) {
    if (customUrl) {
      this.client = createLibsqlClient(customUrl);
      this.ownsClient = true;
    } else {
      this.client = getDbClient();
      this.ownsClient = false;
    }
  }

  public async ensureReady(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = applySchemaToClient(this.client).catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
  }

  public getClient(): Client {
    return this.client;
  }

  public async getAppliedMigrations(): Promise<Array<{ version: number; name: string; applied_at: string }>> {
    await this.ensureReady();
    const res = await this.client.execute(
      'SELECT version, name, applied_at FROM _migrations ORDER BY version ASC'
    );
    return res.rows.map((r) => ({
      version: Number(r.version ?? 0),
      name: String(r.name ?? ''),
      applied_at: String(r.applied_at ?? ''),
    }));
  }

  public close(): void {
    if (this.ownsClient) {
      this.client.close();
    }
  }

  // ── Presupuestos diarios (Contrato 8) ──────────────────────────────────────

  public async getBudgetStatus(userId: string, isAuthenticated = false): Promise<BudgetStatus> {
    await this.ensureReady();
    const budgetDate = new Date().toISOString().slice(0, 10);
    const res = await this.client.execute({
      sql: `SELECT searches_used, judge_calls_used, corrections_used, distillations_used
            FROM usage_budgets WHERE user_id = ? AND budget_date = ?`,
      args: [userId, budgetDate] as InValue[],
    });

    const row = res.rows[0];
    const searchesUsed = Number(row?.searches_used ?? 0);
    const judgeCallsUsed = Number(row?.judge_calls_used ?? 0);
    const correctionsUsed = Number(row?.corrections_used ?? 0);
    const distillationsUsed = Number(row?.distillations_used ?? 0);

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

  public async consumeBudget(
    userId: string,
    field: 'searches_used' | 'judge_calls_used' | 'corrections_used' | 'distillations_used',
    amount = 1
  ): Promise<void> {
    await this.ensureReady();
    const allowedFields = new Set([
      'searches_used',
      'judge_calls_used',
      'corrections_used',
      'distillations_used',
    ]);
    if (!allowedFields.has(field)) {
      throw new Error('Campo de presupuesto inválido');
    }
    const budgetDate = new Date().toISOString().slice(0, 10);
    await this.client.execute({
      sql: `INSERT INTO usage_budgets (user_id, budget_date, ${field})
            VALUES (?, ?, ?)
            ON CONFLICT(user_id, budget_date)
            DO UPDATE SET ${field} = ${field} + excluded.${field}`,
      args: [userId, budgetDate, amount] as InValue[],
    });
  }

  // ── Caché Semántica Verificada (Contrato 7) ───────────────────────────────

  public async getCachedVerification<T>(
    rawQuery: string,
    volatility: VolatilityCategory,
    timezone = 'UTC'
  ): Promise<{ cacheKey: string; payload: T; confidence: number } | null> {
    await this.ensureReady();
    const { cacheKey } = normalizeCacheKey(rawQuery, volatility, timezone);
    const nowIso = new Date().toISOString();
    const res = await this.client.execute({
      sql: `SELECT payload_json, confidence, expires_at
            FROM verified_cache WHERE cache_key = ?`,
      args: [cacheKey] as InValue[],
    });

    const row = res.rows[0];
    if (!row) return null;
    const expiresAt = String(row.expires_at ?? '');
    if (expiresAt <= nowIso) {
      await this.client.execute({
        sql: 'DELETE FROM verified_cache WHERE cache_key = ?',
        args: [cacheKey] as InValue[],
      });
      return null;
    }

    try {
      return {
        cacheKey,
        payload: JSON.parse(String(row.payload_json ?? '{}')) as T,
        confidence: Number(row.confidence ?? 0.5),
      };
    } catch {
      return null;
    }
  }

  public async setCachedVerification(
    rawQuery: string,
    volatility: VolatilityCategory,
    timezone: string,
    payload: unknown,
    confidence: number
  ): Promise<string> {
    await this.ensureReady();
    const { cacheKey } = normalizeCacheKey(rawQuery, volatility, timezone);
    const { cacheTtlMs } = getTtlMs(volatility);
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + cacheTtlMs).toISOString();

    await this.client.execute({
      sql: `INSERT INTO verified_cache (cache_key, volatility, payload_json, confidence, expires_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
              payload_json = excluded.payload_json,
              confidence = excluded.confidence,
              expires_at = excluded.expires_at,
              created_at = excluded.created_at`,
      args: [cacheKey, volatility, JSON.stringify(payload), confidence, expiresAt, createdAt] as InValue[],
    });

    return cacheKey;
  }

  // ── Purga & Capacidad Vectorial (Contrato 2) ───────────────────────────────

  public async purgeExpiredEphemeral(): Promise<number> {
    await this.ensureReady();
    const nowIso = new Date().toISOString();
    const result = await this.client.execute({
      sql: `DELETE FROM knowledge_entries
            WHERE expires_at IS NOT NULL AND expires_at <= ?`,
      args: [nowIso] as InValue[],
    });
    return Number(result.rowsAffected || 0);
  }

  public async getActiveCount(userId?: string): Promise<number> {
    await this.ensureReady();
    const res = userId
      ? await this.client.execute({
          sql: `SELECT COUNT(*) AS cnt FROM knowledge_entries
                WHERE superseded_by IS NULL AND (scope = 'global' OR user_id = ?)`,
          args: [userId] as InValue[],
        })
      : await this.client.execute(
          'SELECT COUNT(*) AS cnt FROM knowledge_entries WHERE superseded_by IS NULL'
        );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  private async checkVectorCapacity(): Promise<{
    activeCount: number;
    warning: boolean;
    prefilterRequired: boolean;
  }> {
    let activeCount = await this.getActiveCount();
    if (activeCount > VECTOR_SCAN_MAX_ENTRIES) {
      await this.purgeExpiredEphemeral();
      activeCount = await this.getActiveCount();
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
    geminiApiKey?: string;
  }): Promise<{ entry: KnowledgeEntry; action: 'inserted' | 'corroborated' | 'superseded' | 'blocked' }> {
    await this.ensureReady();
    const { cleanText, injectionDetected } = sanitizeExternalSnippet(params.statement);
    if (injectionDetected || cleanText.length < 8) {
      throw new Error('Contenido rechazado por sanitización');
    }

    const volatility: VolatilityCategory = params.volatility || 'durable';
    if (volatility === 'market_price' && params.sourceType === 'web_verified') {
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
        : await generateEmbedding768(cleanText, { apiKey: params.geminiApiKey });

    const activeRes =
      params.scope === 'global'
        ? await this.client.execute({
            sql: `SELECT * FROM knowledge_entries
                  WHERE superseded_by IS NULL AND scope = 'global'
                  ORDER BY updated_at DESC
                  LIMIT ?`,
            args: [VECTOR_SCAN_MAX_ENTRIES] as InValue[],
          })
        : await this.client.execute({
            sql: `SELECT * FROM knowledge_entries
                  WHERE superseded_by IS NULL AND scope = 'user' AND user_id = ?
                  ORDER BY updated_at DESC
                  LIMIT ?`,
            args: [params.userId, VECTOR_SCAN_MAX_ENTRIES] as InValue[],
          });

    const activeRows = activeRes.rows.map(parseRow);

    let topicMatchRow: ParsedKnowledgeRow | null = null;
    let topicMatchSim = 0;
    let semanticMatchRow: ParsedKnowledgeRow | null = null;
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

    let matchedRow: ParsedKnowledgeRow | null = null;
    let matchedVectorSim = 0;
    if (semanticMatchRow) {
      matchedRow = semanticMatchRow;
      matchedVectorSim = semanticMatchSim;
    } else if (topicMatchRow) {
      matchedRow = topicMatchRow;
      matchedVectorSim = topicMatchSim;
    }

    if (params.scope === 'global' && params.sourceType === 'web_verified' && params.userId) {
      const userCorrRes = await this.client.execute({
        sql: `SELECT * FROM knowledge_entries
              WHERE superseded_by IS NULL AND scope = 'user' AND user_id = ? AND source_type = 'user_correction'
              ORDER BY updated_at DESC LIMIT 200`,
        args: [params.userId] as InValue[],
      });
      const userCorrRows = userCorrRes.rows.map(parseRow);

      const normIncoming = cleanText.toLowerCase().replace(/\s+/g, ' ').trim();
      for (const uRow of userCorrRows) {
        let sim = 0;
        if (embedding && uRow.embedding_blob && uRow.embedding_dim === EMBEDDING_DIM) {
          sim = cosineSimilarity(embedding, bufferToFloat32(uRow.embedding_blob));
        }
        if (uRow.topic_key === params.topicKey || sim >= 0.90) {
          const normUser = uRow.statement.toLowerCase().replace(/\s+/g, ' ').trim();
          if (normUser === normIncoming || sim >= 0.96) {
            await this.corroborateEntry(uRow.id, params.confidence);
          } else if (uRow.disputed === 0 && params.confidence >= 0.75) {
            await this.markDisputed(uRow.id, {
              webClaim: cleanText,
              webSource: extractDomain(
                (params.evidenceUrls && params.evidenceUrls[0]) ||
                  (params.evidenceDomains && params.evidenceDomains[0]) ||
                  'web'
              ),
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

        await this.client.execute({
          sql: `UPDATE knowledge_entries
                SET corroboration_count = ?, confidence = ?, updated_at = ?, expires_at = COALESCE(?, expires_at)
                WHERE id = ?`,
          args: [newCorroboration, recalculatedConf, nowIso, expiresAt, matchedRow.id] as InValue[],
        });

        const updatedRes = await this.client.execute({
          sql: 'SELECT * FROM knowledge_entries WHERE id = ?',
          args: [matchedRow.id] as InValue[],
        });
        const entry = rowToEntry(parseRow(updatedRes.rows[0]));
        return { entry, action: 'corroborated' };
      }

      if (matchedRow.corroboration_count >= 3 && params.sourceType === 'web_verified') {
        const domains = params.evidenceDomains || (params.evidenceUrls || []).map(extractDomain);
        const uniqueDomains = new Set(domains.filter((d) => d && d !== 'unknown'));
        const maxAuth = Math.max(0, ...Array.from(uniqueDomains).map(getDomainAuthorityWeight));
        if (uniqueDomains.size < 2 && maxAuth < 0.85) {
          return { entry: rowToEntry(matchedRow), action: 'blocked' };
        }
      }

      const newId = randomUUID();
      const targetTopicKey = matchedRow.topic_key || params.topicKey;

      await this.client.batch(
        [
          {
            sql: `INSERT INTO knowledge_entries (
              id, schema_version, user_id, scope, topic_key, statement, keywords,
              source_type, confidence, corroboration_count, disputed, evidence_urls_json,
              volatility, embedding_blob, embedding_model, embedding_dim,
              superseded_by, expires_at, created_at, updated_at, usage_count
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0)`,
            args: [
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
              nowIso,
            ] as InValue[],
          },
          {
            sql: 'UPDATE knowledge_entries SET superseded_by = ?, updated_at = ? WHERE id = ?',
            args: [newId, nowIso, matchedRow.id] as InValue[],
          },
        ],
        'write'
      );

      const insertedRes = await this.client.execute({
        sql: 'SELECT * FROM knowledge_entries WHERE id = ?',
        args: [newId] as InValue[],
      });
      const entry = rowToEntry(parseRow(insertedRes.rows[0]));
      return { entry, action: 'superseded' };
    }

    const id = randomUUID();
    await this.client.execute({
      sql: `INSERT INTO knowledge_entries (
        id, schema_version, user_id, scope, topic_key, statement, keywords,
        source_type, confidence, corroboration_count, disputed, evidence_urls_json,
        volatility, embedding_blob, embedding_model, embedding_dim,
        superseded_by, expires_at, created_at, updated_at, usage_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0)`,
      args: [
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
        nowIso,
      ] as InValue[],
    });

    const insertedRes = await this.client.execute({
      sql: 'SELECT * FROM knowledge_entries WHERE id = ?',
      args: [id] as InValue[],
    });
    const entry = rowToEntry(parseRow(insertedRes.rows[0]));
    return { entry, action: 'inserted' };
  }

  // ── Retrieval Híbrido (gemini-embedding-2 768d -> FTS5 BM25 fallback) ─────

  public async retrieveRelevant(params: {
    userId: string;
    query: string;
    limit?: number;
    skipEmbedding?: boolean;
    geminiApiKey?: string;
  }): Promise<{ entries: KnowledgeEntry[]; prefiltered: boolean; method: 'vector' | 'fts5' | 'empty' }> {
    await this.ensureReady();
    const { userId, query, limit = 5, skipEmbedding = false, geminiApiKey } = params;
    await this.purgeExpiredEphemeral();
    const { activeCount, prefilterRequired } = await this.checkVectorCapacity();
    if (activeCount === 0) {
      return { entries: [], prefiltered: false, method: 'empty' };
    }

    const queryEmbedding = skipEmbedding
      ? null
      : await generateEmbedding768(query, { apiKey: geminiApiKey });
    const ftsQuery = this.buildSafeFtsQuery(query);

    let candidates: ParsedKnowledgeRow[] = [];

    if (prefilterRequired && ftsQuery) {
      const ftsCandRes = await this.client.execute({
        sql: `SELECT ke.* FROM knowledge_fts
              JOIN knowledge_entries ke ON ke.rowid = knowledge_fts.rowid
              WHERE knowledge_fts MATCH ?
                AND ke.superseded_by IS NULL
                AND (ke.scope = 'global' OR ke.user_id = ?)
              ORDER BY bm25(knowledge_fts)
              LIMIT 300`,
        args: [ftsQuery, userId] as InValue[],
      });
      candidates = ftsCandRes.rows.map(parseRow);
    }

    if (candidates.length === 0) {
      const candRes = await this.client.execute({
        sql: `SELECT * FROM knowledge_entries
              WHERE superseded_by IS NULL
                AND (scope = 'global' OR user_id = ?)
              ORDER BY updated_at DESC, usage_count DESC
              LIMIT ?`,
        args: [userId, VECTOR_SCAN_MAX_ENTRIES] as InValue[],
      });
      candidates = candRes.rows.map(parseRow);
    }

    if (queryEmbedding) {
      const scored = candidates
        .map((row) => {
          let sim = 0;
          if (row.embedding_blob && row.embedding_dim === EMBEDDING_DIM) {
            sim = cosineSimilarity(queryEmbedding, bufferToFloat32(row.embedding_blob));
          } else {
            const qTokens = ftsQuery ? ftsQuery.split(' OR ') : [];
            const txt = `${row.statement} ${row.keywords}`.toLowerCase();
            const hits = qTokens.filter((t) => txt.includes(t.replace(/"/g, '').toLowerCase())).length;
            sim = qTokens.length > 0 ? (hits / qTokens.length) * 0.6 : 0;
          }
          return { row, sim };
        })
        .filter((x) => x.sim >= 0.38)
        .sort((a, b) => {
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
        await this.incrementUsage(scored.map((s) => s.row.id));
        return {
          entries: scored.map((s) => rowToEntry(s.row)),
          prefiltered: prefilterRequired,
          method: 'vector',
        };
      }
    }

    if (ftsQuery) {
      const ftsRes = await this.client.execute({
        sql: `SELECT ke.* FROM knowledge_fts
              JOIN knowledge_entries ke ON ke.rowid = knowledge_fts.rowid
              WHERE knowledge_fts MATCH ?
                AND ke.superseded_by IS NULL
                AND (ke.scope = 'global' OR ke.user_id = ?)
              ORDER BY bm25(knowledge_fts), ke.corroboration_count DESC
              LIMIT ?`,
        args: [ftsQuery, userId, limit] as InValue[],
      });
      const ftsRows = ftsRes.rows.map(parseRow);

      if (ftsRows.length > 0) {
        await this.incrementUsage(ftsRows.map((r) => r.id));
        return {
          entries: ftsRows.map(rowToEntry),
          prefiltered: prefilterRequired,
          method: 'fts5',
        };
      }
    }

    return { entries: [], prefiltered: prefilterRequired, method: 'fts5' };
  }

  public async searchFtsDirect(ftsExpression: string): Promise<KnowledgeEntry[]> {
    await this.ensureReady();
    const res = await this.client.execute({
      sql: `SELECT ke.* FROM knowledge_fts
            JOIN knowledge_entries ke ON ke.rowid = knowledge_fts.rowid
            WHERE knowledge_fts MATCH ?
            ORDER BY bm25(knowledge_fts)`,
      args: [ftsExpression] as InValue[],
    });
    return res.rows.map((r) => rowToEntry(parseRow(r)));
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

  private async incrementUsage(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.client.batch(
      ids.map((id) => ({
        sql: 'UPDATE knowledge_entries SET usage_count = usage_count + 1 WHERE id = ?',
        args: [id] as InValue[],
      })),
      'write'
    );
  }

  // ── Corroboración & Disputas (Contratos 4 & 5) ─────────────────────────────

  public async corroborateEntry(entryId: string, webConfidence: number): Promise<KnowledgeEntry | null> {
    await this.ensureReady();
    const res = await this.client.execute({
      sql: 'SELECT * FROM knowledge_entries WHERE id = ?',
      args: [entryId] as InValue[],
    });
    if (!res.rows[0]) return null;
    const row = parseRow(res.rows[0]);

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

    await this.client.execute({
      sql: `UPDATE knowledge_entries
            SET corroboration_count = ?, confidence = ?, updated_at = ?
            WHERE id = ?`,
      args: [newCount, nextConf, new Date().toISOString(), entryId] as InValue[],
    });

    const updatedRes = await this.client.execute({
      sql: 'SELECT * FROM knowledge_entries WHERE id = ?',
      args: [entryId] as InValue[],
    });
    return rowToEntry(parseRow(updatedRes.rows[0]));
  }

  public async markDisputed(entryId: string, dispute: DisputeContext): Promise<KnowledgeEntry | null> {
    await this.ensureReady();
    const res = await this.client.execute({
      sql: 'SELECT * FROM knowledge_entries WHERE id = ?',
      args: [entryId] as InValue[],
    });
    if (!res.rows[0]) return null;

    await this.client.execute({
      sql: `UPDATE knowledge_entries
            SET disputed = 1, confidence = 0.40, dispute_context_json = ?, updated_at = ?
            WHERE id = ?`,
      args: [JSON.stringify(dispute), new Date().toISOString(), entryId] as InValue[],
    });

    const updatedRes = await this.client.execute({
      sql: 'SELECT * FROM knowledge_entries WHERE id = ?',
      args: [entryId] as InValue[],
    });
    return rowToEntry(parseRow(updatedRes.rows[0]));
  }

  public async resolveDispute(
    userId: string,
    entryId: string,
    action: 'confirm_user' | 'accept_web',
    geminiApiKey?: string
  ): Promise<KnowledgeEntry | null> {
    await this.ensureReady();
    const res = await this.client.execute({
      sql: `SELECT * FROM knowledge_entries
            WHERE id = ? AND (user_id = ? OR scope = 'global')`,
      args: [entryId, userId] as InValue[],
    });
    if (!res.rows[0]) return null;
    const row = parseRow(res.rows[0]);

    const nowIso = new Date().toISOString();
    if (action === 'confirm_user') {
      await this.client.execute({
        sql: `UPDATE knowledge_entries
              SET disputed = 0, confidence = 0.60, dispute_context_json = NULL, updated_at = ?
              WHERE id = ?`,
        args: [nowIso, entryId] as InValue[],
      });
      const updatedRes = await this.client.execute({
        sql: 'SELECT * FROM knowledge_entries WHERE id = ?',
        args: [entryId] as InValue[],
      });
      return rowToEntry(parseRow(updatedRes.rows[0]));
    }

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
      geminiApiKey,
    });
    return entry;
  }

  // ── API de Gestión para el Usuario ─────────────────────────────────────────

  public async listKnowledge(params: {
    userId: string;
    isAuthenticated?: boolean;
    filter?: 'all' | 'web_verified' | 'user_correction' | 'disputed';
    query?: string;
    limit?: number;
  }): Promise<KnowledgeListResponse> {
    await this.ensureReady();
    const { userId, isAuthenticated = false, filter = 'all', query = '', limit = 60 } = params;
    await this.purgeExpiredEphemeral();
    const cap = await this.checkVectorCapacity();

    const conditions = [`superseded_by IS NULL`, `(scope = 'global' OR user_id = ?)`];
    const args: InValue[] = [userId];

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

    const res = await this.client.execute({
      sql: `SELECT * FROM knowledge_entries
            WHERE ${conditions.join(' AND ')}
            ORDER BY disputed DESC, updated_at DESC
            LIMIT ?`,
      args,
    });

    const visibleTotal = await this.getActiveCount(userId);

    return {
      entries: res.rows.map((r) => rowToEntry(parseRow(r))),
      totalActive: visibleTotal,
      vectorLimit: VECTOR_SCAN_MAX_ENTRIES,
      vectorCapacityWarning: cap.warning,
      vectorPrefiltered: cap.prefilterRequired,
      budget: await this.getBudgetStatus(userId, isAuthenticated),
    };
  }

  public async deleteEntry(userId: string, entryId: string): Promise<boolean> {
    await this.ensureReady();
    const res = await this.client.execute({
      sql: `DELETE FROM knowledge_entries WHERE id = ? AND (user_id = ? OR scope = 'global')`,
      args: [entryId, userId] as InValue[],
    });
    return Number(res.rowsAffected || 0) > 0;
  }

  public async clearUserEntries(userId: string): Promise<number> {
    await this.ensureReady();
    const res = await this.client.execute({
      sql: `DELETE FROM knowledge_entries WHERE user_id = ? AND scope = 'user'`,
      args: [userId] as InValue[],
    });
    return Number(res.rowsAffected || 0);
  }

  public async recordTurnEvaluation(params: {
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
  }): Promise<void> {
    await this.ensureReady();
    await this.client.execute({
      sql: `INSERT INTO turn_evaluations (
        user_id, query_hash, retrieved_count, confidence, source_count,
        contradiction_count, distilled_count, second_pass_used, second_pass_discarded,
        cache_hit, latency_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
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
        new Date().toISOString(),
      ] as InValue[],
    });
  }
}

let sharedStore: KnowledgeStore | null = null;

export function getKnowledgeStore(): KnowledgeStore {
  if (!sharedStore) {
    sharedStore = new KnowledgeStore();
  }
  return sharedStore;
}

export async function initKnowledgeDb(): Promise<KnowledgeStore> {
  const store = getKnowledgeStore();
  await store.ensureReady();
  return store;
}

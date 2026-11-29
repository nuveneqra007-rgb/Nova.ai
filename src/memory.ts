import type { InValue } from '@libsql/client';
import { ensureTursoSchema, getDbMode } from './db.ts';

export interface HistoryEntry {
  session_id?: string;
  message: string;
  response: string;
  provider?: string;
  model?: string;
  latency_ms?: number;
  created_at?: string;
}

export interface SessionSummary {
  session_id: string;
  title: string;
  updated_at: string;
  message_count: number;
  last_provider: string;
}

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export function isValidId(value: string): boolean {
  return SAFE_ID_REGEX.test(value);
}

function sanitizeIdPart(value: string, fallback: string, maxLen: number): string {
  const cleaned = (value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, maxLen);
  return cleaned || fallback;
}

export function toCompositeSessionId(userId: string, sessionId: string): string {
  const cleanUser = sanitizeIdPart(userId, 'anonymous', 48);
  let rawSession = (sessionId || 'default').trim();
  if (rawSession.includes('::')) {
    const parts = rawSession.split('::');
    rawSession = parts[parts.length - 1];
  }
  const cleanSession = sanitizeIdPart(rawSession, 'default', 64);
  return `${cleanUser}::${cleanSession}`;
}

export function extractSessionId(compositeId: string): string {
  if (compositeId.includes('::')) {
    const parts = compositeId.split('::');
    return parts[parts.length - 1];
  }
  return compositeId;
}

function buildTitle(message: string): string {
  const normalized = message.replace(/\s+/g, ' ').trim();
  if (!normalized) return 'Consulta sin título';
  return normalized.length > 56 ? `${normalized.slice(0, 56)}…` : normalized;
}

export async function initDb(): Promise<void> {
  await ensureTursoSchema();
  const mode = getDbMode();
  if (mode === 'turso') {
    console.log('[Turso] Persistencia de sesiones e historial conectada.');
  } else {
    console.log('[Memory] Persistencia libSQL en memoria activa (sin TURSO_DATABASE_URL).');
  }
}

export async function saveMessage(params: {
  userId?: string;
  sessionId: string;
  message: string;
  response: string;
  provider?: string;
  model?: string;
  latencyMs?: number;
}): Promise<void> {
  const cleanUser = sanitizeIdPart(params.userId || 'anonymous', 'anonymous', 48);
  const cleanSession = sanitizeIdPart(params.sessionId || 'default', 'default', 64);
  const compositeKey = toCompositeSessionId(cleanUser, cleanSession);
  const nowIso = new Date().toISOString();
  const provider = params.provider || 'Unknown';
  const model = params.model || '';
  const latencyMs = params.latencyMs ?? 0.0;
  const title = buildTitle(params.message);

  const client = await ensureTursoSchema();
  await client.batch(
    [
      {
        sql: `INSERT INTO chat_messages (
          composite_session_id, user_id, session_id, message, response, provider, model, latency_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          compositeKey,
          cleanUser,
          cleanSession,
          params.message,
          params.response,
          provider,
          model,
          latencyMs,
          nowIso,
        ] as InValue[],
      },
      {
        sql: `INSERT INTO chat_sessions (
          composite_id, user_id, session_id, title, last_provider, message_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(composite_id) DO UPDATE SET
          last_provider = excluded.last_provider,
          message_count = chat_sessions.message_count + 1,
          updated_at = excluded.updated_at`,
        args: [compositeKey, cleanUser, cleanSession, title, provider, nowIso, nowIso] as InValue[],
      },
    ],
    'write'
  );
}

export async function getHistory(
  sessionId: string,
  userId = 'anonymous',
  limit = 20
): Promise<HistoryEntry[]> {
  const cleanUser = sanitizeIdPart(userId, 'anonymous', 48);
  const cleanSession = sanitizeIdPart(sessionId, 'default', 64);
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const client = await ensureTursoSchema();

  const res = await client.execute({
    sql: `SELECT composite_session_id, message, response, provider, model, latency_ms, created_at
          FROM chat_messages
          WHERE user_id = ? AND session_id = ?
          ORDER BY id DESC
          LIMIT ?`,
    args: [cleanUser, cleanSession, safeLimit] as InValue[],
  });

  const entries: HistoryEntry[] = res.rows.map((row) => ({
    session_id: String(row.composite_session_id ?? ''),
    message: String(row.message ?? ''),
    response: String(row.response ?? ''),
    provider: String(row.provider ?? 'Unknown'),
    model: String(row.model ?? ''),
    latency_ms: Number(row.latency_ms ?? 0),
    created_at: String(row.created_at ?? ''),
  }));

  entries.reverse();
  return entries;
}

export async function getSessions(
  userId = 'anonymous',
  query = '',
  limit = 40
): Promise<SessionSummary[]> {
  const cleanUser = sanitizeIdPart(userId, 'anonymous', 48);
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const client = await ensureTursoSchema();
  const normalizedQuery = query.trim().toLowerCase();

  const res = normalizedQuery
    ? await client.execute({
        sql: `SELECT session_id, title, updated_at, message_count, last_provider
              FROM chat_sessions
              WHERE user_id = ? AND (LOWER(title) LIKE ? OR LOWER(last_provider) LIKE ?)
              ORDER BY updated_at DESC
              LIMIT ?`,
        args: [cleanUser, `%${normalizedQuery}%`, `%${normalizedQuery}%`, safeLimit] as InValue[],
      })
    : await client.execute({
        sql: `SELECT session_id, title, updated_at, message_count, last_provider
              FROM chat_sessions
              WHERE user_id = ?
              ORDER BY updated_at DESC
              LIMIT ?`,
        args: [cleanUser, safeLimit] as InValue[],
      });

  return res.rows.map((row) => ({
    session_id: String(row.session_id ?? ''),
    title: String(row.title ?? 'Consulta sin título'),
    updated_at: String(row.updated_at ?? new Date().toISOString()),
    message_count: Number(row.message_count ?? 0),
    last_provider: String(row.last_provider ?? 'Unknown'),
  }));
}

export async function deleteSession(userId: string, sessionId: string): Promise<boolean> {
  const cleanUser = sanitizeIdPart(userId, 'anonymous', 48);
  const cleanSession = sanitizeIdPart(sessionId, 'default', 64);
  const client = await ensureTursoSchema();

  await client.batch(
    [
      {
        sql: 'DELETE FROM chat_messages WHERE user_id = ? AND session_id = ?',
        args: [cleanUser, cleanSession] as InValue[],
      },
      {
        sql: 'DELETE FROM chat_sessions WHERE user_id = ? AND session_id = ?',
        args: [cleanUser, cleanSession] as InValue[],
      },
    ],
    'write'
  );

  return true;
}

export async function clearAllUserSessions(userId: string): Promise<boolean> {
  const cleanUser = sanitizeIdPart(userId, 'anonymous', 48);
  const client = await ensureTursoSchema();

  await client.batch(
    [
      {
        sql: 'DELETE FROM chat_messages WHERE user_id = ?',
        args: [cleanUser] as InValue[],
      },
      {
        sql: 'DELETE FROM chat_sessions WHERE user_id = ?',
        args: [cleanUser] as InValue[],
      },
    ],
    'write'
  );

  return true;
}

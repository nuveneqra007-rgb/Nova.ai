import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import cors from 'cors';
import {
  initDb,
  saveMessage,
  getHistory,
  getSessions,
  deleteSession,
  clearAllUserSessions,
  isValidId,
} from './src/memory.ts';
import { routeAndStream, type ByokKeys } from './src/router.ts';
import { isValidTimeZone } from './src/context.ts';
import { getDbMode } from './src/db.ts';
import { getKnowledgeStore, initKnowledgeDb } from './src/knowledge.ts';
import { telemetry } from './src/telemetry.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.DEFAULT_APP_PORT
  ? Number(process.env.DEFAULT_APP_PORT)
  : Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.disable('x-powered-by');
app.set('trust proxy', 1);

// ── Security Headers (Express fallback fuera de Vercel) ──────────────────────
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// ── CORS Estricto ─────────────────────────────────────────────────────────────
const allowedOrigins = new Set<string>([
  'https://novaai-bay.vercel.app',
  'https://nova-ai.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
]);
if (process.env.VERCEL_URL) {
  allowedOrigins.add(`https://${process.env.VERCEL_URL.trim()}`);
}
const extraOrigins = process.env.ALLOWED_ORIGINS || '';
if (extraOrigins) {
  for (const origin of extraOrigins.split(',')) {
    const trimmed = origin.trim();
    if (trimmed) allowedOrigins.add(trimmed);
  }
}

app.use((req, res, next) => {
  const requestHost = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (allowedOrigins.has(origin)) {
        return callback(null, true);
      }
      if (requestHost) {
        try {
          if (new URL(origin).host === requestHost) {
            return callback(null, true);
          }
        } catch {
          // Invalid origin URL
        }
      }
      return callback(new Error('Origen no permitido por CORS'), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'x-gemini-key',
      'x-groq-key',
      'x-openrouter-key',
    ],
  })(req, res, next);
});

app.use(express.json({ limit: '24mb' }));

app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (
    err &&
    typeof err === 'object' &&
    'type' in err &&
    (err as { type?: string }).type === 'entity.too.large'
  ) {
    if (!res.headersSent) {
      res.status(413).json({
        detail: 'El tamaño de la carga útil supera el límite permitido (máx. 5 MB por imagen).',
      });
    }
    return;
  }
  next(err);
});

// ── Signed HttpOnly Session Cookie (Anti-IDOR) ───────────────────────────────
const SESSION_COOKIE_NAME = 'nova_sid';
const USER_ID_REGEX = /^usr_[a-f0-9]{16,32}$/;
const SAFE_IMAGE_DATA_URL = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_IMAGE_BASE64_LENGTH = 7_200_000; // ~5 MB binario por imagen en Base64

function getSessionSecret(): string {
  const explicit = (process.env.SESSION_SECRET || '').trim();
  if (explicit) return explicit;
  const seed =
    process.env.GEMINI_API_KEY ||
    process.env.GROQ_API_KEY ||
    process.env.OPENROUTER_API_KEY ||
    'nova-local-dev-secret';
  return createHash('sha256').update(`nova_session_hmac::${seed}`).digest('hex');
}

const SESSION_SECRET = getSessionSecret();

function signUserId(userId: string): string {
  const sig = createHmac('sha256', SESSION_SECRET).update(userId).digest('hex');
  return `${userId}.${sig}`;
}

function verifySignedToken(token: string): string | null {
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const userId = token.slice(0, dotIdx);
  const sigHex = token.slice(dotIdx + 1);
  if (!USER_ID_REGEX.test(userId) || !/^[a-f0-9]{64}$/.test(sigHex)) {
    return null;
  }
  const expectedHex = createHmac('sha256', SESSION_SECRET).update(userId).digest('hex');
  const a = Buffer.from(sigHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }
  return userId;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function resolveAuthenticatedUser(req: express.Request, res: express.Response): string {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (rawToken) {
    const verified = verifySignedToken(rawToken);
    if (verified) return verified;
  }

  const newUserId = `usr_${randomBytes(12).toString('hex')}`;
  const signed = signUserId(newUserId);
  const isHttps =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    Boolean(process.env.VERCEL);

  const cookieParts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(signed)}`,
    'Path=/',
    'HttpOnly',
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
    'Max-Age=31536000',
  ];
  if (isHttps) {
    cookieParts.push('Secure');
  }
  res.setHeader('Set-Cookie', cookieParts.join('; '));
  return newUserId;
}

// ── Rate Limiter (Sliding Window acotado en memoria) ─────────────────────────
interface RateBucket {
  count: number;
  resetAt: number;
}
const rateBuckets = new Map<string, RateBucket>();
const MAX_RATE_BUCKETS = 5000;

function checkRateLimit(key: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  if (rateBuckets.size > MAX_RATE_BUCKETS) {
    for (const [k, b] of rateBuckets.entries()) {
      if (now >= b.resetAt) rateBuckets.delete(k);
    }
    while (rateBuckets.size > MAX_RATE_BUCKETS) {
      const oldest = rateBuckets.keys().next().value;
      if (!oldest) break;
      rateBuckets.delete(oldest);
    }
  }

  const existing = rateBuckets.get(key);
  if (!existing || now >= existing.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (existing.count >= maxRequests) {
    return false;
  }
  existing.count += 1;
  return true;
}

function getClientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return (req.ip || 'unknown').slice(0, 64);
}

// ── Middleware BYOK (Claves solo en memoria de la petición HTTP) ───────────────
function readHeaderKey(raw: string | string[] | undefined): string | undefined {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  return trimmed;
}

export function extractByokKeys(req: express.Request): ByokKeys {
  const geminiKey =
    readHeaderKey(req.headers['x-gemini-key']) ||
    (process.env.GEMINI_API_KEY || '').trim() ||
    undefined;
  const groqKey =
    readHeaderKey(req.headers['x-groq-key']) ||
    (process.env.GROQ_API_KEY || '').trim() ||
    undefined;
  const openrouterKey =
    readHeaderKey(req.headers['x-openrouter-key']) ||
    (process.env.OPENROUTER_API_KEY || '').trim() ||
    undefined;

  return { geminiKey, groqKey, openrouterKey };
}

export function byokMiddleware(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  res.locals.byokKeys = extractByokKeys(req);
  next();
}

// ── API Router ────────────────────────────────────────────────────────────────
const apiRouter = express.Router();

apiRouter.use(byokMiddleware);

apiRouter.use((req, res, next) => {
  const ip = getClientIp(req);
  if (!checkRateLimit(`global:${ip}`, 120, 60_000)) {
    res.status(429).json({ detail: 'Demasiadas solicitudes. Intenta nuevamente en un minuto.' });
    return;
  }
  next();
});

apiRouter.get('/health', (_req, res) => {
  const keys = (res.locals.byokKeys || {}) as ByokKeys;
  res.json({
    status: 'online',
    database: getDbMode(),
    providers_configured: {
      gemini: Boolean(keys.geminiKey),
      groq: Boolean(keys.groqKey),
      openrouter: Boolean(keys.openrouterKey),
    },
  });
});

apiRouter.get('/telemetry', (_req, res) => {
  res.json(telemetry.getSummary());
});

apiRouter.get('/sessions', async (req, res) => {
  const userId = resolveAuthenticatedUser(req, res);
  const query = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
  const sessions = await getSessions(userId, query);
  res.json({ sessions });
});

apiRouter.get('/history', async (req, res) => {
  const userId = resolveAuthenticatedUser(req, res);
  const sessionId =
    typeof req.query.session_id === 'string'
      ? req.query.session_id.trim()
      : typeof req.query.chat_id === 'string'
      ? req.query.chat_id.trim()
      : '';

  if (!sessionId || !isValidId(sessionId)) {
    res.status(400).json({ detail: 'session_id inválido o requerido' });
    return;
  }
  const history = await getHistory(sessionId, userId);
  res.json({ history, session_id: sessionId });
});

apiRouter.delete('/sessions', async (req, res) => {
  const userId = resolveAuthenticatedUser(req, res);
  await clearAllUserSessions(userId);
  res.json({ success: true, message: 'Historial vaciado correctamente' });
});

apiRouter.delete('/sessions/:id', async (req, res) => {
  const userId = resolveAuthenticatedUser(req, res);
  const sessionId = (req.params.id || '').trim();
  if (!sessionId || !isValidId(sessionId)) {
    res.status(400).json({ detail: 'id inválido o requerido' });
    return;
  }
  await deleteSession(userId, sessionId);
  res.json({ success: true, session_id: sessionId });
});

apiRouter.post('/chat', async (req, res) => {
  const userId = resolveAuthenticatedUser(req, res);
  const ip = getClientIp(req);
  if (!checkRateLimit(`chat:${ip}:${userId}`, 20, 60_000)) {
    res.status(429).json({ detail: 'Límite de consultas por minuto alcanzado. Espera unos segundos.' });
    return;
  }

  const body = req.body as {
    message?: unknown;
    mode?: unknown;
    session_id?: unknown;
    chat_id?: unknown;
    images?: unknown;
    timezone?: unknown;
    locale?: unknown;
  };

  const rawMessage = typeof body?.message === 'string' ? body.message : '';
  let userMsg = rawMessage.trim();

  let images: string[] | null = null;
  if (body?.images !== undefined && body?.images !== null) {
    if (!Array.isArray(body.images) || body.images.length > 3) {
      res.status(400).json({ detail: 'Máximo 3 imágenes permitidas por solicitud.' });
      return;
    }
    const validatedImages: string[] = [];
    for (const item of body.images) {
      if (
        typeof item !== 'string' ||
        item.length > MAX_IMAGE_BASE64_LENGTH ||
        !SAFE_IMAGE_DATA_URL.test(item)
      ) {
        res.status(400).json({
          detail: 'Formato de imagen inválido o demasiado grande. Solo PNG, JPEG, WEBP o GIF (máx. 5 MB).',
        });
        return;
      }
      validatedImages.push(item);
    }
    images = validatedImages;
  }

  if (!userMsg && images && images.length > 0) {
    userMsg = 'Analiza detalladamente esta imagen adjunta.';
  }

  if (userMsg.length < 1 || userMsg.length > 4000) {
    res.status(400).json({ detail: 'message debe tener entre 1 y 4000 caracteres.' });
    return;
  }

  const allowedModes = new Set(['auto', 'reasoning', 'speed', 'code']);
  const mode = typeof body?.mode === 'string' && allowedModes.has(body.mode) ? body.mode : 'auto';

  const rawSessionId =
    typeof body?.session_id === 'string' && body.session_id.trim()
      ? body.session_id.trim()
      : typeof body?.chat_id === 'string' && body.chat_id.trim()
      ? body.chat_id.trim()
      : 'default';

  if (!isValidId(rawSessionId)) {
    res.status(400).json({ detail: 'session_id inválido.' });
    return;
  }

  const rawTimezone = typeof body?.timezone === 'string' ? body.timezone.trim() : '';
  const timezone = isValidTimeZone(rawTimezone) ? rawTimezone : 'UTC';
  const rawLocale = typeof body?.locale === 'string' ? body.locale.trim() : '';
  const locale =
    /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(rawLocale) && rawLocale.length <= 24
      ? rawLocale
      : 'es-DO';

  const chatHistory = await getHistory(rawSessionId, userId, 6);

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  const keys = (res.locals.byokKeys || {}) as ByokKeys;
  let finalText = '';
  let usedProvider = 'Unknown';
  let totalLatency = 0.0;
  let streamCompleted = false;

  try {
    for await (const event of routeAndStream({
      prompt: userMsg,
      mode,
      history: chatHistory,
      images,
      timezone,
      locale,
      userId,
      isAuthenticated: false,
      keys,
      signal: abortController.signal,
    })) {
      if (abortController.signal.aborted) break;
      if (event.type === 'chunk' && event.text) {
        finalText += event.text;
      } else if (event.type === 'done') {
        if (event.full_text) finalText = event.full_text;
        usedProvider = event.provider || 'Unknown';
        totalLatency = event.latency_ms ?? 0.0;
      }
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    streamCompleted = !abortController.signal.aborted;
  } catch (err) {
    console.error('[Chat API] Error interno:', err instanceof Error ? err.message : err);
    if (!abortController.signal.aborted) {
      res.write(
        `data: ${JSON.stringify({ type: 'error', message: 'Error interno al procesar la consulta.' })}\n\n`
      );
    }
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }

  // Persistir en Turso justo después de cerrar el stream SSE (no antes)
  if (streamCompleted && finalText.trim()) {
    try {
      await saveMessage({
        userId,
        sessionId: rawSessionId,
        message: userMsg,
        response: finalText,
        provider: usedProvider,
        latencyMs: totalLatency,
      });
    } catch (saveErr) {
      console.error(
        '[Chat API] Error guardando historial en Turso:',
        saveErr instanceof Error ? saveErr.message : saveErr
      );
    }
  }
});

// ── Memoria Evolutiva API (/api/knowledge) ───────────────────────────────────

apiRouter.get('/knowledge', async (req, res) => {
  const userId = resolveAuthenticatedUser(req, res);
  const store = getKnowledgeStore();
  const rawFilter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
  const allowedFilters = new Set(['all', 'web_verified', 'user_correction', 'disputed']);
  const filter = allowedFilters.has(rawFilter)
    ? (rawFilter as 'all' | 'web_verified' | 'user_correction' | 'disputed')
    : 'all';
  const query = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
  const data = await store.listKnowledge({
    userId,
    isAuthenticated: false,
    filter,
    query,
  });
  res.json(data);
});

apiRouter.post('/knowledge/:id/resolve', async (req, res) => {
  const userId = resolveAuthenticatedUser(req, res);
  const keys = (res.locals.byokKeys || {}) as ByokKeys;
  const entryId = (req.params.id || '').trim();
  if (!entryId || !isValidId(entryId)) {
    res.status(400).json({ detail: 'id de conocimiento inválido' });
    return;
  }
  const action = (req.body as { action?: unknown })?.action;
  if (action !== 'confirm_user' && action !== 'accept_web') {
    res.status(400).json({ detail: 'action debe ser confirm_user o accept_web' });
    return;
  }
  const updated = await getKnowledgeStore().resolveDispute(userId, entryId, action, keys.geminiKey);
  if (!updated) {
    res.status(404).json({ detail: 'Entrada no encontrada' });
    return;
  }
  res.json({ success: true, entry: updated });
});

apiRouter.delete('/knowledge/:id', async (req, res) => {
  const userId = resolveAuthenticatedUser(req, res);
  const entryId = (req.params.id || '').trim();
  if (!entryId || !isValidId(entryId)) {
    res.status(400).json({ detail: 'id de conocimiento inválido' });
    return;
  }
  const deleted = await getKnowledgeStore().deleteEntry(userId, entryId);
  if (!deleted) {
    res.status(404).json({ detail: 'Entrada no encontrada' });
    return;
  }
  res.json({ success: true, id: entryId });
});

apiRouter.delete('/knowledge', async (req, res) => {
  const userId = resolveAuthenticatedUser(req, res);
  const removedCount = await getKnowledgeStore().clearUserEntries(userId);
  res.json({ success: true, removed_count: removedCount });
});

apiRouter.use(
  (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[API Error]', err instanceof Error ? err.message : err);
    if (!res.headersSent) {
      res.status(500).json({ detail: 'Error interno procesando la solicitud.' });
    }
  }
);

// Montar API únicamente bajo /api
app.use('/api', apiRouter);

// ── Static Frontend ───────────────────────────────────────────────────────────

const frontendDir = path.join(__dirname, 'frontend');
const publicDir = path.join(__dirname, 'public');

app.use('/css', express.static(path.join(frontendDir, 'css')));
app.use('/js', express.static(path.join(frontendDir, 'js')));
app.use(express.static(frontendDir));
app.use(express.static(publicDir));

app.get('/', (_req, res) => {
  res.sendFile(path.join(frontendDir, 'index.html'));
});

Promise.all([initDb(), initKnowledgeDb()]).catch((err) => {
  console.error(
    '[Startup] Error inicializando esquema Turso/libSQL:',
    err instanceof Error ? err.message : err
  );
});

if (!process.env.VERCEL) {
  app.listen(PORT, HOST, () => {
    console.log(`Nova AI Engine listening on http://${HOST}:${PORT}`);
  });
}

export default app;

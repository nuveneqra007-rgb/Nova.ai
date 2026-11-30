import { GoogleGenAI, ThinkingLevel, type Content, type Part } from '@google/genai';
import Groq from 'groq-sdk';
import type { HistoryEntry } from './memory.ts';
import { telemetry } from './telemetry.ts';
import {
  classifyPrompt,
  buildSystemInstruction,
  type PromptClassification,
} from './context.ts';
import {
  extractQueryTokens,
  fetchLiveWebContext,
  formatEvidenceToContextBlock,
  type LiveWebContext,
} from './search.ts';
import {
  calculateConfidence,
  deriveConfidenceLabel,
  detectUserCorrection,
  detectVolatility,
  deterministicPreTriage,
  extractDomain,
  getDomainAuthorityWeight,
  mergeAndRerankResults,
  shouldAdoptSecondPass,
  shouldShowConfidenceUi,
  type ConsensusStatus,
  type ContradictionItem,
  type SearchEvidenceItem,
  type VerificationPayload,
} from './critical.ts';
import {
  BUDGET_LIMITS,
  getKnowledgeStore,
  type KnowledgeEntry,
} from './knowledge.ts';
import { evaluateWithCriticalJudge, type JudgeVerdict } from './judge.ts';
import { createHash } from 'node:crypto';

export interface GroundingSource {
  title: string;
  uri: string;
}

export interface ByokKeys {
  geminiKey?: string;
  groqKey?: string;
  openrouterKey?: string;
}

export interface RouterEvent {
  type: 'researching' | 'connecting' | 'chunk' | 'failover' | 'error' | 'done';
  provider?: string;
  text?: string;
  from_provider?: string;
  to_provider?: string;
  reason?: string;
  message?: string;
  details?: Array<{ from_provider: string; error: string; latency_ms: number }>;
  retry_seconds?: number;
  latency_ms?: number;
  failover_note?: string;
  full_text?: string;
  sources?: GroundingSource[];
  intent?: string;
  verification?: VerificationPayload;
}

interface CachedWebPackage {
  items: SearchEvidenceItem[];
  sources: GroundingSource[];
  contextBlock: string;
  consensus: ConsensusStatus;
  contradictions: ContradictionItem[];
  confidence: number;
  judgeVerdict: JudgeVerdict | null;
}

const SAFE_IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;

const DEPRECATED_OR_EXCLUDED_GEMINI_MODELS = new Set([
  'gemini-1.5-flash',
  'gemini-1.5-flash-8b',
  'gemini-1.5-pro',
  'gemini-pro',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite-preview-02-05',
  'gemini-2.0-pro',
  'gemini-2.0-flash-thinking',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-argon',
]);

function parseDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
  const match = dataUrl.match(SAFE_IMAGE_DATA_URL);
  if (!match) return null;
  return { mimeType: match[1], data: match[2] };
}

function createLinkedController(
  timeoutMs: number,
  parentSignal?: AbortSignal
): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

function redactSecretTokens(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/gsk_[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/sk-or-[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[0-9A-Za-z._-]{12,}/gi, 'Bearer [REDACTED_KEY]');
}

function extractErrorMessage(raw: unknown): string {
  if (!raw) return 'Error desconocido';
  const str = raw instanceof Error ? raw.message : String(raw);
  const statusMatch = str.match(/\b(429|500|502|503|504)\b/);
  const statusPrefix = statusMatch ? `${statusMatch[1]} ` : '';

  const tryParseMsg = (candidate: string): string | null => {
    try {
      const parsed = JSON.parse(candidate);
      const msg = parsed?.error?.message || parsed?.[0]?.error?.message || parsed?.message;
      if (typeof msg === 'string' && msg.trim()) {
        return redactSecretTokens(msg.trim());
      }
    } catch {
      // No es JSON válido
    }
    return null;
  };

  const directMsg = tryParseMsg(str);
  if (directMsg) {
    return `${statusPrefix}${directMsg}`.trim();
  }

  const embeddedJson = str.match(/\{[\s\S]*\}/);
  if (embeddedJson) {
    const embeddedMsg = tryParseMsg(embeddedJson[0]);
    if (embeddedMsg) {
      return `${statusPrefix}${embeddedMsg}`.trim();
    }
  }

  const clean = redactSecretTokens(str.replace(/[\r\n\t]+/g, ' ').trim());
  return clean.length > 100 ? `${clean.slice(0, 97)}…` : clean;
}

function isValidGeminiChatModel(model: string): boolean {
  if (!model) return false;
  return !DEPRECATED_OR_EXCLUDED_GEMINI_MODELS.has(model.toLowerCase());
}

function supportsThinkingLevel(modelName: string): boolean {
  return modelName.startsWith('gemini-3');
}

function supportsGoogleSearch(modelName: string): boolean {
  return !modelName.includes('flash-lite');
}

export const VISION_FALLBACK_MODELS = ['gemini-3.8-flash', 'gemini-3.1-flash-lite'] as const;
export const RETRY_BACKOFF_DELAYS_MS = [1000, 2000] as const;

export function getRetryBackoffDelayMs(attempt: number): number {
  if (attempt <= 1) return RETRY_BACKOFF_DELAYS_MS[0];
  return RETRY_BACKOFF_DELAYS_MS[attempt - 1] ?? RETRY_BACKOFF_DELAYS_MS[RETRY_BACKOFF_DELAYS_MS.length - 1];
}

export function isTransientProviderError(message: string): boolean {
  return /503|429|502|504|UNAVAILABLE|SERVICE_UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|timeout|timed out|abort|ECONNRESET|ETIMEDOUT|fetch/i.test(
    message
  );
}

export function getVisionCandidateModels(): string[] {
  return [...VISION_FALLBACK_MODELS];
}

export function getGeminiCandidateModels(
  configuredModel?: string,
  forceModels?: string | string[]
): string[] {
  if (Array.isArray(forceModels)) {
    const forcedList = forceModels.map((m) => m.trim()).filter(Boolean);
    if (forcedList.length > 0) {
      return Array.from(new Set(forcedList));
    }
  } else if (typeof forceModels === 'string' && forceModels.trim()) {
    return [forceModels.trim()];
  }
  const configured = (configuredModel || '').trim();
  return Array.from(
    new Set(
      [
        isValidGeminiChatModel(configured) ? configured : '',
        'gemini-3.8-flash',
        'gemini-3.1-flash-lite',
      ].filter(Boolean)
    )
  );
}

export function getProviderChainOrder(hasImages: boolean): string[] {
  return hasImages ? ['Google AI Studio'] : ['OpenRouter', 'Google AI Studio', 'Groq'];
}

// ── OpenRouter (Primario para Chat rotando entre :free) ──────────────────────

let cachedOpenRouterFreeModels: string[] = [];
let lastOpenRouterCacheTime = 0;

async function getLiveOpenRouterFreeModels(): Promise<string[]> {
  const now = Date.now();
  if (cachedOpenRouterFreeModels.length > 0 && now - lastOpenRouterCacheTime < 15 * 60 * 1000) {
    return cachedOpenRouterFreeModels;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch('https://openrouter.ai/api/v1/models', { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const data = (await res.json()) as {
        data?: Array<{ id: string; pricing?: { prompt?: string; completion?: string } }>;
      };
      if (Array.isArray(data?.data)) {
        cachedOpenRouterFreeModels = data.data
          .filter(
            (m) =>
              m.id.endsWith(':free') ||
              (m.pricing && m.pricing.prompt === '0' && m.pricing.completion === '0')
          )
          .map((m) => m.id);
        lastOpenRouterCacheTime = now;
      }
    }
  } catch {
    // Conservar caché si falla
  }
  return cachedOpenRouterFreeModels;
}

async function* callOpenRouter(params: {
  prompt: string;
  modelName?: string;
  history: HistoryEntry[];
  images?: string[] | null;
  classification: PromptClassification;
  systemInstruction: string;
  apiKey?: string;
  signal?: AbortSignal;
}): AsyncGenerator<string, void, unknown> {
  const apiKey = (params.apiKey || process.env.OPENROUTER_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY no configurada');
  }

  const { prompt, modelName, history, images, classification, systemInstruction, signal } = params;
  const isCode = classification.intent === 'code';
  const liveFree = await getLiveOpenRouterFreeModels();

  let candidateModels: string[];
  if (isCode) {
    const configuredCode = (process.env.OPENROUTER_CODE_MODEL || '').trim();
    const dynamicCode = liveFree.filter(
      (m) => m.includes('code') || m.includes('coder') || m.includes('gemma') || m.includes('nemotron')
    );
    candidateModels = Array.from(
      new Set(
        [
          modelName || configuredCode,
          'google/gemma-4-31b-it:free',
          'openrouter/free',
          'nvidia/nemotron-3.5-lightning:free',
          'nvidia/nemotron-3.5-super-vl:free',
          'google/gemma-4-26b-a4b-it:free',
          ...dynamicCode,
          ...liveFree.filter((m) => m.endsWith(':free')),
        ].filter(Boolean)
      )
    );
  } else {
    const configuredFree = (process.env.OPENROUTER_FREE_MODEL || '').trim();
    candidateModels = Array.from(
      new Set(
        [
          modelName || configuredFree,
          'google/gemma-4-31b-it:free',
          'openrouter/free',
          'nvidia/nemotron-3.5-lightning:free',
          'nvidia/nemotron-3.5-super-vl:free',
          'google/gemma-4-26b-a4b-it:free',
          ...liveFree.filter((m) => m.endsWith(':free')),
        ].filter(Boolean)
      )
    );
  }

  type OpenRouterMsg =
    | { role: 'system' | 'assistant'; content: string }
    | {
        role: 'user';
        content:
          | string
          | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
      };

  const messages: OpenRouterMsg[] = [{ role: 'system', content: systemInstruction }];
  for (const h of history) {
    messages.push({ role: 'user', content: h.message });
    messages.push({ role: 'assistant', content: h.response });
  }

  if (images && images.length > 0) {
    const parts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [
      { type: 'text', text: prompt },
    ];
    for (const img of images.slice(0, 3)) {
      if (parseDataUrl(img)) {
        parts.push({ type: 'image_url', image_url: { url: img } });
      }
    }
    messages.push({ role: 'user', content: parts });
  } else {
    messages.push({ role: 'user', content: prompt });
  }

  let lastError: string | null = null;
  let streamedAny = false;

  for (const chosenModel of candidateModels.slice(0, 8)) {
    if (signal?.aborted) break;
    const { controller, cleanup } = createLinkedController(18000, signal);
    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'HTTP-Referer': process.env.APP_URL || 'https://nova-ai.koyeb.app',
          'X-Title': 'Nova AI',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: chosenModel,
          messages,
          stream: true,
          temperature: isCode ? 0.35 : 0.6,
          max_tokens: isCode ? 2000 : 550,
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        const errBody = await response.text().catch(() => '');
        let cleanReason = `HTTP ${response.status}`;
        try {
          const errObj = JSON.parse(errBody);
          const detail = errObj?.error?.message || errObj?.message;
          if (detail) cleanReason = `${cleanReason}: ${detail}`;
        } catch {
          if (errBody) cleanReason = `${cleanReason}: ${errBody.slice(0, 60)}`;
        }
        lastError = `${chosenModel} [${cleanReason}]`;
        continue;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data: ')) continue;
          const dataStr = line.slice(6).trim();
          if (dataStr === '[DONE]') break;
          try {
            const parsed = JSON.parse(dataStr) as {
              choices?: Array<{
                delta?: {
                  content?: string;
                  reasoning?: string;
                  reasoning_content?: string;
                };
              }>;
            };
            const delta = parsed.choices?.[0]?.delta;
            const token = delta?.content || '';
            if (token) {
              streamedAny = true;
              yield token;
            }
          } catch {
            continue;
          }
        }
      }

      if (streamedAny) return;
    } catch (err) {
      const errMsg = extractErrorMessage(err);
      lastError = `${chosenModel}: ${errMsg}`;
      continue;
    } finally {
      cleanup();
    }
  }

  throw new Error(lastError || 'No se pudo conectar a ningún modelo :free en OpenRouter');
}

// ── Google AI Studio (Fallback de Chat: gemini-3.8-flash -> flash-preview) ───

export async function* executeGeminiModelChain<TChunk extends { text?: string; groundingChunks?: Array<{ uri: string; title?: string }> }>(params: {
  candidateModels: string[];
  signal?: AbortSignal;
  sleep?: (ms: number, abortSignal?: AbortSignal) => Promise<void>;
  streamModel: (modelName: string, attemptSignal: AbortSignal) => AsyncIterable<TChunk>;
  onGrounding?: (sources: GroundingSource[]) => void;
}): AsyncGenerator<string, void, unknown> {
  const { candidateModels, signal, streamModel, onGrounding } = params;
  const sleep =
    params.sleep ??
    ((ms: number, abortSignal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (abortSignal?.aborted) return resolve();
        const timer = setTimeout(() => {
          if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });
      }));

  let lastError: string | null = null;
  let streamedAny = false;

  for (const modelName of candidateModels) {
    if (signal?.aborted) break;
    // 1 intento inicial + 2 reintentos automáticos (1s y 2s) antes de pasar al fallback o lanzar error
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) break;
      const perAttemptTimeoutMs = modelName === 'gemini-3.1-flash-lite' ? 30000 : 15000;
      const { controller, cleanup } = createLinkedController(perAttemptTimeoutMs, signal);

      try {
        const responseStream = streamModel(modelName, controller.signal);

        for await (const chunk of responseStream) {
          if (signal?.aborted) break;

          if (chunk.groundingChunks && chunk.groundingChunks.length > 0 && onGrounding) {
            onGrounding(
              chunk.groundingChunks.map((gc) => ({
                uri: gc.uri,
                title: gc.title || gc.uri,
              }))
            );
          }

          const text = chunk.text || '';
          if (text) {
            streamedAny = true;
            yield text;
          }
        }

        if (streamedAny) return;
        throw new Error(`${modelName} devolvió una respuesta vacía`);
      } catch (err) {
        const parsedErr = extractErrorMessage(err);
        console.warn(`[Gemini] Fallo en ${modelName} (intento ${attempt}/${maxAttempts}): ${parsedErr}`);
        lastError = `${modelName}: ${parsedErr}`;
        if (streamedAny) break;
        const isTransient = isTransientProviderError(parsedErr) || controller.signal.aborted;
        if (attempt < maxAttempts && isTransient && !signal?.aborted) {
          const backoffMs = getRetryBackoffDelayMs(attempt); // 1000ms -> 2000ms
          await sleep(backoffMs, signal);
          continue;
        }
        break;
      } finally {
        cleanup();
      }
    }
  }

  throw new Error(lastError || 'No se pudo conectar a ningún modelo en Google AI Studio');
}

async function* callGemini(params: {
  prompt: string;
  history: HistoryEntry[];
  images: string[] | null;
  classification: PromptClassification;
  systemInstruction: string;
  sourcesOut: GroundingSource[];
  apiKey?: string;
  forceModels?: string | string[];
  signal?: AbortSignal;
}): AsyncGenerator<string, void, unknown> {
  const apiKey = (params.apiKey || process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY no configurada');
  }

  const { prompt, history, images, classification, systemInstruction, sourcesOut, forceModels, signal } = params;

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const candidateModels = getGeminiCandidateModels(process.env.GEMINI_MODEL, forceModels);

  const contents: Content[] = [];
  for (const h of history) {
    contents.push({ role: 'user', parts: [{ text: h.message }] });
    contents.push({ role: 'model', parts: [{ text: h.response }] });
  }

  const userParts: Part[] = [];
  if (images && images.length > 0) {
    for (const img of images.slice(0, 3)) {
      const parsed = parseDataUrl(img);
      if (parsed) userParts.push({ inlineData: parsed });
    }
  }
  userParts.push({ text: prompt });
  contents.push({ role: 'user', parts: userParts });

  const seenUris = new Set<string>(sourcesOut.map((s) => s.uri));

  yield* executeGeminiModelChain({
    candidateModels,
    signal,
    onGrounding: (groundingItems) => {
      for (const gc of groundingItems) {
        if (gc.uri && !seenUris.has(gc.uri) && /^https?:\/\//i.test(gc.uri)) {
          seenUris.add(gc.uri);
          sourcesOut.push({
            title: (gc.title || new URL(gc.uri).hostname).slice(0, 80),
            uri: gc.uri,
          });
        }
      }
    },
    streamModel: async function* (modelName, attemptSignal) {
      const wantNativeSearch =
        classification.requiresLiveSearch &&
        classification.intent === 'text' &&
        supportsGoogleSearch(modelName);

      const config: Record<string, unknown> = {
        systemInstruction,
        abortSignal: attemptSignal,
      };
      if (supportsThinkingLevel(modelName)) {
        config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
      }
      if (wantNativeSearch) {
        config.tools = [{ googleSearch: {} }];
      }

      const responseStream = await ai.models.generateContentStream({
        model: modelName,
        contents,
        config,
      });

      for await (const chunk of responseStream) {
        const groundingChunks = chunk.candidates?.[0]?.groundingMetadata?.groundingChunks;
        const extractedSources: Array<{ uri: string; title?: string }> = [];
        if (Array.isArray(groundingChunks)) {
          for (const gc of groundingChunks) {
            const uri = gc?.web?.uri;
            if (uri) {
              extractedSources.push({ uri, title: gc?.web?.title });
            }
          }
        }
        yield {
          text: chunk.text || '',
          groundingChunks: extractedSources,
        };
      }
    },
  });
}

// ── Groq (Último recurso absoluto para Chat; reservado para LLM Judge) ───────

async function* callGroqLastResort(params: {
  prompt: string;
  history: HistoryEntry[];
  images: string[] | null;
  classification: PromptClassification;
  systemInstruction: string;
  apiKey?: string;
  signal?: AbortSignal;
}): AsyncGenerator<string, void, unknown> {
  const apiKey = (params.apiKey || process.env.GROQ_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('GROQ_API_KEY no configurada');
  }

  const { prompt, history, images, classification, systemInstruction, signal } = params;
  const client = new Groq({ apiKey });
  const envMaxTokens = Number(process.env.GROQ_MAX_TOKENS) || 1500;
  const maxTokens =
    classification.intent === 'code'
      ? Math.min(envMaxTokens, 1800)
      : Math.min(envMaxTokens, 550);

  type GroqMessage =
    | { role: 'system' | 'assistant'; content: string }
    | {
        role: 'user';
        content:
          | string
          | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
      };

  const messages: GroqMessage[] = [{ role: 'system', content: systemInstruction }];
  for (const h of history) {
    messages.push({ role: 'user', content: h.message });
    messages.push({ role: 'assistant', content: h.response });
  }

  const isVision = Boolean(images && images.length > 0);
  let candidateModels: string[];

  if (isVision && images) {
    const contentParts: Array<
      { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
    > = [{ type: 'text', text: prompt }];
    for (const img of images.slice(0, 3)) {
      if (parseDataUrl(img)) contentParts.push({ type: 'image_url', image_url: { url: img } });
    }
    messages.push({ role: 'user', content: contentParts });
    candidateModels = ['qwen/qwen3.8-27b', 'llama-3.2-11b-vision-preview'];
  } else {
    messages.push({ role: 'user', content: prompt });
    candidateModels = ['openai/gpt-oss-120b', 'llama-3.1-8b-instant'];
  }

  let lastError: string | null = null;
  let streamedAny = false;

  for (const modelName of candidateModels) {
    if (signal?.aborted) break;
    const { controller, cleanup } = createLinkedController(18000, signal);
    try {
      const completion = await client.chat.completions.create(
        {
          model: modelName,
          messages: messages as Parameters<typeof client.chat.completions.create>[0]['messages'],
          temperature: classification.intent === 'code' ? 0.35 : 0.5,
          max_tokens: maxTokens,
          stream: true,
        },
        { signal: controller.signal }
      );

      for await (const chunk of completion) {
        const text = chunk.choices?.[0]?.delta?.content || '';
        if (text) {
          streamedAny = true;
          yield text;
        }
      }
      if (streamedAny) return;
    } catch (err) {
      lastError = `${modelName}: ${extractErrorMessage(err)}`;
      continue;
    } finally {
      cleanup();
    }
  }

  throw new Error(lastError || 'No se pudo inicializar ningún modelo de respaldo en Groq');
}

// ── Destilación Asíncrona Post-Respuesta (No Bloqueante) ─────────────────────

let distillWorkerTail: Promise<void> = Promise.resolve();

function enqueueBackgroundDistillation(task: () => Promise<void>): void {
  setImmediate(() => {
    distillWorkerTail = distillWorkerTail
      .then(() => task())
      .catch((err) => {
        console.error(
          '[DistillWorker] Error en cola de destilación asíncrona:',
          err instanceof Error ? err.message : String(err)
        );
      });
  });
}

async function distillVerifiedKnowledgeAsync(params: {
  userId: string;
  isAuthenticated: boolean;
  prompt: string;
  items: SearchEvidenceItem[];
  confidence: number;
  judgeVerdict: JudgeVerdict | null;
  injectionBlockedCount: number;
  keys?: ByokKeys;
}): Promise<number> {
  const { userId, isAuthenticated, prompt, items, confidence, judgeVerdict, injectionBlockedCount, keys } = params;
  if (injectionBlockedCount > 0 || items.length === 0) return 0;

  const store = getKnowledgeStore();
  const budget = await store.getBudgetStatus(userId, isAuthenticated);
  if (budget.distillationsUsed >= budget.distillationsMax) return 0;
  if (budget.highConfidenceDistillOnly && confidence < 0.80) return 0;
  if (confidence < 0.65) return 0;

  // Worker post-streaming: si el Judge no corrió inline, se invoca en segundo plano para extraer verifiedFacts
  let effectiveVerdict = judgeVerdict;
  if (!effectiveVerdict && !budget.judgeExhausted) {
    try {
      await store.consumeBudget(userId, 'judge_calls_used', 1);
      effectiveVerdict = await evaluateWithCriticalJudge({
        prompt,
        items,
        groqKey: keys?.groqKey,
        geminiKey: keys?.geminiKey,
      });
    } catch (err) {
      console.error(
        '[DistillWorker] Error invocando LLM Judge post-streaming:',
        err instanceof Error ? err.message : String(err)
      );
      return 0;
    }
  }

  const proposals = effectiveVerdict?.verifiedFacts ?? [];
  if (proposals.length === 0) return 0;

  let saved = 0;
  for (const prop of proposals) {
    const domains = prop.evidenceDomains.length > 0
      ? prop.evidenceDomains
      : items.map((it) => extractDomain(it.uri));
    const uniqueDomains = Array.from(new Set(domains.filter((d) => d !== 'unknown')));
    const maxAuthority = Math.max(0, ...uniqueDomains.map(getDomainAuthorityWeight));

    // Regla anti-envenenamiento: requiere >=2 fuentes independientes o 1 fuente de alta autoridad
    if (uniqueDomains.length < 2 && maxAuthority < 0.85) {
      continue;
    }

    try {
      const result = await store.upsertKnowledge({
        userId,
        scope: 'global',
        topicKey: prop.topicKey,
        statement: prop.statement,
        keywords: prop.keywords.length > 0 ? prop.keywords : extractQueryTokens(prompt).slice(0, 6),
        sourceType: 'web_verified',
        confidence,
        evidenceUrls: items.slice(0, 3).map((i) => i.uri),
        evidenceDomains: uniqueDomains,
        volatility: prop.volatility,
        geminiApiKey: keys?.geminiKey,
      });
      if (result.action !== 'blocked') {
        saved += 1;
        await store.consumeBudget(userId, 'distillations_used', 1);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('sanitización')) {
        console.error('[DistillWorker] Error guardando hecho destilado:', msg);
      }
    }
  }
  return saved;
}

// ── Motor Principal con Capa Crítica + Enrutamiento ──────────────────────────

export async function* routeAndStream(params: {
  prompt: string;
  mode?: string;
  history?: HistoryEntry[];
  images?: string[] | null;
  timezone?: string;
  locale?: string;
  userId?: string;
  isAuthenticated?: boolean;
  keys?: ByokKeys;
  signal?: AbortSignal;
}): AsyncGenerator<RouterEvent, void, unknown> {
  const {
    prompt,
    mode = 'auto',
    history = [],
    images = null,
    timezone = 'UTC',
    locale = 'es-DO',
    userId = 'anonymous',
    isAuthenticated = false,
    keys,
    signal,
  } = params;

  const failoverLog: Array<{ from_provider: string; error: string; latency_ms: number }> = [];
  const startTime = Date.now();
  const hasImages = Boolean(images && images.length > 0);
  const classification = classifyPrompt({ prompt, mode, hasImages });
  const collectedSources: GroundingSource[] = [];
  const store = getKnowledgeStore();

  let learnedMemoryBlock = '';
  let criticalEvaluationBlock = '';
  let webContextBlock = '';
  let verificationPayload: VerificationPayload | undefined;

  let evalConfidence = 0.75;
  let evalRetrievedCount = 0;
  let evalSourceCount = 0;
  let evalContradictionCount = 0;
  let evalSecondPassUsed = false;
  let evalSecondPassDiscarded = false;
  let evalCacheHit = false;
  let activeWebItems: SearchEvidenceItem[] = [];
  let activeJudgeVerdict: JudgeVerdict | null = null;
  let activeInjectionBlocked = 0;

  const skipCriticalPipeline =
    classification.intent === 'identity' ||
    classification.intent === 'time_date' ||
    hasImages;

  let learnedEntries: KnowledgeEntry[] = [];
  let userCorrectionEntry: KnowledgeEntry | null = null;

  if (!skipCriticalPipeline) {
    // 1. Detectar si el usuario está enseñando o corrigiendo un dato (Contrato 3 & 5)
    const correction = detectUserCorrection(prompt);
    const budgetBefore = await store.getBudgetStatus(userId, isAuthenticated);

    if (correction.isCorrection && !budgetBefore.correctionExhausted) {
      try {
        const upserted = await store.upsertKnowledge({
          userId,
          scope: 'user',
          topicKey: correction.topicHint,
          statement: correction.statement,
          keywords: extractQueryTokens(correction.statement).slice(0, 6),
          sourceType: 'user_correction',
          confidence: calculateConfidence({ sourceType: 'user_correction', corroborationCount: 0 }),
          volatility: detectVolatility(correction.statement),
          geminiApiKey: keys?.geminiKey,
        });
        userCorrectionEntry = upserted.entry;
        await store.consumeBudget(userId, 'corrections_used', 1);
      } catch {
        // Ignorar si la corrección fue bloqueada por inyección
      }
    }

    // 2. Recuperar memoria aprendida vigente (gemini-embedding-2 -> FTS5 fallback)
    const retrieved = await store.retrieveRelevant({
      userId,
      query: prompt,
      limit: 5,
      geminiApiKey: keys?.geminiKey,
    });
    learnedEntries = retrieved.entries;
    evalRetrievedCount = learnedEntries.length;

    if (userCorrectionEntry && !learnedEntries.some((e) => e.id === userCorrectionEntry?.id)) {
      learnedEntries = [userCorrectionEntry, ...learnedEntries];
    }

    if (learnedEntries.length > 0) {
      const memLines = learnedEntries.map((e, idx) => {
        const originTag =
          e.sourceType === 'user_correction'
            ? e.disputed
              ? 'Corrección del usuario EN DISPUTA con la web'
              : 'Corrección del usuario'
            : 'Hecho verificado en web';
        return `${idx + 1}. [${originTag} | confianza ${(e.confidence * 100).toFixed(0)}% | ${e.updatedAt.slice(0, 10)}] ${e.statement}`;
      });
      learnedMemoryBlock = `\n\nMEMORIA DINÁMICA APRENDIDA (conocimiento vigente de sesiones previas):\n${memLines.join('\n')}`;
    }

    // 3. Investigación web crítica + Pre-triage + Judge + Segunda pasada acotada
    if (
      classification.requiresLiveSearch &&
      classification.intent === 'text' &&
      (!userCorrectionEntry || prompt.trim().endsWith('?')) &&
      !signal?.aborted
    ) {
      const volatility = detectVolatility(prompt);
      const cached = await store.getCachedVerification<CachedWebPackage>(prompt, volatility, timezone);

      if (cached) {
        evalCacheHit = true;
        activeWebItems = cached.payload.items;
        webContextBlock = cached.payload.contextBlock;
        collectedSources.push(...cached.payload.sources);
        evalConfidence = cached.confidence;
        evalSourceCount = activeWebItems.length;
        evalContradictionCount = cached.payload.contradictions.length;
        activeJudgeVerdict = cached.payload.judgeVerdict;

        const derived = deriveConfidenceLabel(evalConfidence, 'web_verified', false);
        verificationPayload = {
          confidence: evalConfidence,
          sourceType: 'web_verified',
          consensus: cached.payload.consensus,
          contradictions: cached.payload.contradictions,
          showUi: shouldShowConfidenceUi(userId),
          label: derived.label,
          tier: derived.tier,
        };
      } else {
        const budget = await store.getBudgetStatus(userId, isAuthenticated);

        if (!budget.searchExhausted) {
          yield { type: 'researching' };
          await store.consumeBudget(userId, 'searches_used', 1);

          const pass1 = await fetchLiveWebContext(prompt, { timezone, signal });
          if (pass1 && pass1.items.length > 0) {
            let workingItems = pass1.items;
            activeInjectionBlocked += pass1.injectionBlockedCount;

            const preTriage1 = deterministicPreTriage(workingItems, prompt);
            let workingConf = calculateConfidence({
              sourceType: 'web_verified',
              domains: workingItems.map((i) => i.domain || i.uri),
              independentSourceCount: preTriage1.independentDomains.length,
              publishedTimestamps: workingItems.map((i) => i.timestamp),
              volatility,
              hasSummariesRatio:
                workingItems.filter((i) => Boolean(i.description)).length / workingItems.length,
              hasExcerptsRatio:
                workingItems.filter((i) => Boolean(i.excerpt)).length / workingItems.length,
              alignedClaimsRatio: preTriage1.alignedClaimsRatio,
              contradictions: preTriage1.deterministicContradictions,
            });

            // Contrato 9 + Contrato 8: segunda búsqueda si conf < 0.55 y bajo 80% presupuesto
            if (workingConf < 0.55 && budget.allowSecondPass && !signal?.aborted) {
              evalSecondPassUsed = true;
              await store.consumeBudget(userId, 'searches_used', 1);
              const pass2 = await fetchLiveWebContext(prompt, {
                timezone,
                signal,
                isReformulation: true,
              });

              if (pass2 && pass2.items.length > 0) {
                activeInjectionBlocked += pass2.injectionBlockedCount;
                const merged = mergeAndRerankResults(
                  workingItems,
                  pass2.items,
                  extractQueryTokens(prompt)
                );
                const preTriageMerged = deterministicPreTriage(merged, prompt);
                const mergedConf = calculateConfidence({
                  sourceType: 'web_verified',
                  domains: merged.map((i) => i.domain || i.uri),
                  independentSourceCount: preTriageMerged.independentDomains.length,
                  publishedTimestamps: merged.map((i) => i.timestamp),
                  volatility,
                  hasSummariesRatio:
                    merged.filter((i) => Boolean(i.description)).length / merged.length,
                  hasExcerptsRatio:
                    merged.filter((i) => Boolean(i.excerpt)).length / merged.length,
                  alignedClaimsRatio: preTriageMerged.alignedClaimsRatio,
                  contradictions: preTriageMerged.deterministicContradictions,
                });

                if (shouldAdoptSecondPass(workingConf, mergedConf)) {
                  workingItems = merged.slice(0, 7);
                  workingConf = mergedConf;
                } else {
                  evalSecondPassDiscarded = true;
                }
              } else {
                evalSecondPassDiscarded = true;
              }
            }

            const finalPreTriage = deterministicPreTriage(workingItems, prompt);
            let contradictions: ContradictionItem[] = [...finalPreTriage.deterministicContradictions];
            let consensus: ConsensusStatus = finalPreTriage.suspectedConflict
              ? 'conflicting'
              : finalPreTriage.independentDomains.length >= 2
              ? 'unanimous'
              : 'partial';

            // Contrato 1 & 8: LLM Judge (Groq openai/gpt-oss-120b -> gemini-3.1-flash-lite) solo si pre-triage lo pide y hay cuota
            const budgetForJudge = await store.getBudgetStatus(userId, isAuthenticated);
            if (finalPreTriage.needsLlmJudge && !budgetForJudge.judgeExhausted && !signal?.aborted) {
              await store.consumeBudget(userId, 'judge_calls_used', 1);
              const verdict = await evaluateWithCriticalJudge({
                prompt,
                items: workingItems,
                signal,
                groqKey: keys?.groqKey,
                geminiKey: keys?.geminiKey,
              });
              if (verdict) {
                activeJudgeVerdict = verdict;
                consensus = verdict.consensus;
                if (verdict.contradictions.length > 0) {
                  contradictions = verdict.contradictions;
                }
              }
            }

            evalConfidence = calculateConfidence({
              sourceType: 'web_verified',
              domains: workingItems.map((i) => i.domain || i.uri),
              independentSourceCount: finalPreTriage.independentDomains.length,
              publishedTimestamps: workingItems.map((i) => i.timestamp),
              volatility,
              hasSummariesRatio:
                workingItems.filter((i) => Boolean(i.description)).length / workingItems.length,
              hasExcerptsRatio:
                workingItems.filter((i) => Boolean(i.excerpt)).length / workingItems.length,
              alignedClaimsRatio:
                consensus === 'unanimous' ? 0.95 : consensus === 'partial' ? 0.72 : 0.40,
              contradictions,
            });

            activeWebItems = workingItems;
            evalSourceCount = workingItems.length;
            evalContradictionCount = contradictions.length;

            const formatted = formatEvidenceToContextBlock(workingItems);
            webContextBlock = formatted.contextBlock;
            activeInjectionBlocked += formatted.injectionBlockedCount;
            collectedSources.push(...formatted.sources);

            // Contratos 4 & 5: corroborar o marcar en disputa correcciones previas del usuario
            let disputedEntryOut: VerificationPayload['disputedEntry'] = null;
            const existingUserCorr = learnedEntries.find((e) => e.sourceType === 'user_correction');
            if (existingUserCorr && !userCorrectionEntry) {
              const highAuthSource = workingItems.find(
                (it) => getDomainAuthorityWeight(it.uri) >= 0.75
              );
              if (contradictions.length > 0 && highAuthSource) {
                const marked = await store.markDisputed(existingUserCorr.id, {
                  webClaim: highAuthSource.title,
                  webSource: extractDomain(highAuthSource.uri),
                  webUrl: highAuthSource.uri,
                  detectedAt: new Date().toISOString(),
                });
                if (marked) {
                  disputedEntryOut = {
                    id: marked.id,
                    statement: marked.statement,
                    disputeReason: `Fuente ${extractDomain(highAuthSource.uri)} reporta información contraria.`,
                    webEvidenceUrl: highAuthSource.uri,
                  };
                }
              } else if (evalConfidence >= 0.70 && contradictions.length === 0) {
                await store.corroborateEntry(existingUserCorr.id, evalConfidence);
              }
            }

            const derived = deriveConfidenceLabel(
              disputedEntryOut ? 0.40 : evalConfidence,
              'web_verified',
              Boolean(disputedEntryOut)
            );

            verificationPayload = {
              confidence: disputedEntryOut ? 0.40 : evalConfidence,
              sourceType: disputedEntryOut ? 'mixed' : 'web_verified',
              consensus,
              contradictions,
              disputedEntry: disputedEntryOut,
              showUi: shouldShowConfidenceUi(userId),
              label: derived.label,
              tier: derived.tier,
            };

            const cachePkg: CachedWebPackage = {
              items: workingItems,
              sources: formatted.sources,
              contextBlock: webContextBlock,
              consensus,
              contradictions,
              confidence: evalConfidence,
              judgeVerdict: activeJudgeVerdict,
            };
            await store.setCachedVerification(prompt, volatility, timezone, cachePkg, evalConfidence);
          } else if (userCorrectionEntry) {
            evalConfidence = userCorrectionEntry.confidence;
            const derived = deriveConfidenceLabel(
              userCorrectionEntry.confidence,
              userCorrectionEntry.sourceType,
              userCorrectionEntry.disputed
            );
            verificationPayload = {
              confidence: userCorrectionEntry.confidence,
              sourceType: userCorrectionEntry.sourceType,
              consensus: 'partial',
              contradictions: [],
              showUi: shouldShowConfidenceUi(userId),
              label: derived.label,
              tier: derived.tier,
            };
          } else {
            evalConfidence = 0.35;
            const derived = deriveConfidenceLabel(evalConfidence, 'web_verified', false);
            verificationPayload = {
              confidence: evalConfidence,
              sourceType: 'web_verified',
              consensus: 'insufficient',
              contradictions: [],
              showUi: shouldShowConfidenceUi(userId),
              label: derived.label,
              tier: derived.tier,
            };
          }
        } else {
          evalConfidence = 0.40;
          const derived = deriveConfidenceLabel(evalConfidence, 'web_verified', false);
          verificationPayload = {
            confidence: evalConfidence,
            sourceType: 'web_verified',
            consensus: 'insufficient',
            contradictions: [],
            showUi: shouldShowConfidenceUi(userId),
            label: 'Límite diario web alcanzado',
            tier: derived.tier,
          };
          criticalEvaluationBlock =
            '\n\nEVALUACIÓN CRÍTICA: El usuario alcanzó su límite diario de búsqueda web. Responde con honestidad usando solo la memoria aprendida vigente y aclara si faltan datos en tiempo real.';
        }
      }
    } else if (userCorrectionEntry || learnedEntries.length > 0) {
      const primaryMem = userCorrectionEntry || learnedEntries[0];
      evalConfidence = primaryMem.confidence;
      const derived = deriveConfidenceLabel(
        primaryMem.confidence,
        primaryMem.sourceType,
        primaryMem.disputed
      );
      verificationPayload = {
        confidence: primaryMem.confidence,
        sourceType: primaryMem.sourceType,
        consensus: primaryMem.disputed ? 'conflicting' : 'partial',
        contradictions: [],
        disputedEntry: primaryMem.disputed
          ? {
              id: primaryMem.id,
              statement: primaryMem.statement,
              disputeReason: primaryMem.disputeContext?.webClaim || 'Dato marcado en disputa.',
              webEvidenceUrl: primaryMem.disputeContext?.webUrl,
            }
          : null,
        showUi: shouldShowConfidenceUi(userId),
        label: derived.label,
        tier: derived.tier,
      };
    }

    if (verificationPayload) {
      const notes: string[] = [
        `Confianza calibrada: ${(verificationPayload.confidence * 100).toFixed(0)}% (${verificationPayload.label})`,
      ];
      if (verificationPayload.contradictions.length > 0) {
        notes.push(
          `Contradicciones detectadas: ${verificationPayload.contradictions
            .map((c) => `${c.sourceA} vs ${c.sourceB}: ${c.resolution}`)
            .join(' | ')}`
        );
      }
      if (verificationPayload.disputedEntry) {
        notes.push(
          `ATENCIÓN: Existe una corrección del usuario en disputa ("${verificationPayload.disputedEntry.statement}"). Menciona amablemente el conflicto y pídele confirmar cuál dato prefiere.`
        );
      } else if (userCorrectionEntry) {
        notes.push(
          `El usuario acaba de enseñarte o corregirte este dato: "${userCorrectionEntry.statement}". Confirma brevemente que ya lo recordaste para futuras consultas.`
        );
      } else if (verificationPayload.confidence < 0.45) {
        notes.push(
          'Evidencia insuficiente o de baja fiabilidad. Señala explícitamente la incertidumbre y evita afirmar certezas no comprobadas.'
        );
      }
      criticalEvaluationBlock += `\n\nEVALUACIÓN CRÍTICA DE EVIDENCIA:\n- ${notes.join('\n- ')}`;
    }
  }

  const systemInstruction = buildSystemInstruction(
    classification,
    webContextBlock,
    timezone,
    locale,
    learnedMemoryBlock,
    criticalEvaluationBlock
  );

  // Contrato 1 — Cadena de Chat: OpenRouter (:free) primario -> gemini-3.8-flash fallback -> Groq último recurso
  type ChainEntry = [string, () => AsyncGenerator<string, void, unknown>];
  let chain: ChainEntry[];

  if (hasImages) {
    // Multimodalidad: gemini-3.8-flash con fallback automático a gemini-3.1-flash-lite (ignorando OpenRouter y Groq)
    chain = [
      [
        'Google AI Studio',
        () =>
          callGemini({
            prompt,
            history,
            images,
            classification,
            systemInstruction,
            sourcesOut: collectedSources,
            apiKey: keys?.geminiKey,
            forceModels: getVisionCandidateModels(),
            signal,
          }),
      ],
    ];
  } else {
    chain = [
      [
        'OpenRouter',
        () =>
          callOpenRouter({
            prompt,
            history,
            classification,
            systemInstruction,
            apiKey: keys?.openrouterKey,
            signal,
          }),
      ],
      [
        'Google AI Studio',
        () =>
          callGemini({
            prompt,
            history,
            images: null,
            classification,
            systemInstruction,
            sourcesOut: collectedSources,
            apiKey: keys?.geminiKey,
            signal,
          }),
      ],
      [
        'Groq',
        () =>
          callGroqLastResort({
            prompt,
            history,
            images: null,
            classification,
            systemInstruction,
            apiKey: keys?.groqKey,
            signal,
          }),
      ],
    ];
  }

  let activeProvider: string | null = null;
  let streamSuccessful = false;
  let fullResponseText = '';

  for (let i = 0; i < chain.length; i++) {
    if (signal?.aborted) break;
    const [providerName, providerCallable] = chain[i];
    const provStart = Date.now();
    try {
      yield { type: 'connecting', provider: providerName };

      let firstChunk = true;
      for await (const chunk of providerCallable()) {
        if (signal?.aborted) break;
        if (firstChunk) {
          activeProvider = providerName;
          firstChunk = false;
        }
        fullResponseText += chunk;
        yield { type: 'chunk', text: chunk, provider: providerName };
      }

      if (signal?.aborted) break;

      if (!firstChunk) {
        streamSuccessful = true;
        const latencyMs = Date.now() - provStart;
        telemetry.recordRequest(providerName, latencyMs);
        break;
      }
      throw new Error(`${providerName} no devolvió contenido`);
    } catch (err) {
      if (signal?.aborted) break;
      const errMsg = extractErrorMessage(err);
      const safeReason = errMsg.includes('429')
        ? 'Límite de cuota (429)'
        : errMsg.toLowerCase().includes('abort') || errMsg.toLowerCase().includes('timeout')
        ? 'Tiempo de espera agotado'
        : 'Incidencia temporal del proveedor';
      const failoverLatency = Date.now() - provStart;
      console.warn(`[Router] Fallo en ${providerName} (${failoverLatency}ms): ${errMsg}`);
      failoverLog.push({
        from_provider: providerName,
        error: safeReason,
        latency_ms: failoverLatency,
      });

      if (i + 1 < chain.length) {
        const nextProv = chain[i + 1][0];
        telemetry.recordFailover(providerName, nextProv, safeReason, failoverLatency);
        yield {
          type: 'failover',
          from_provider: providerName,
          to_provider: nextProv,
          reason: safeReason,
        };
      }
    }
  }

  if (signal?.aborted) return;

  const totalLatencyMs = Date.now() - startTime;

  if (!streamSuccessful || !activeProvider) {
    const missingGeminiKey =
      hasImages && !((keys?.geminiKey || process.env.GEMINI_API_KEY || '').trim());
    yield {
      type: 'error',
      message: missingGeminiKey
        ? 'GEMINI_API_KEY no configurada. Agrégala en Ajustes (BYOK) o en el servidor para analizar imágenes.'
        : hasImages
        ? 'El proveedor de visión está experimentando alta demanda. Por favor, intenta de nuevo en unos segundos.'
        : 'Todos los proveedores se encuentran temporalmente agotados o con límite de cuota (429/5xx).',
      retry_seconds: hasImages ? 15 : 60,
    };
  } else {
    let failoverNote = '';
    if (failoverLog.length > 0) {
      const lastFail = failoverLog[failoverLog.length - 1];
      failoverNote = `\n\n> ↳ *Conmutado automáticamente a ${activeProvider} por incidencia en ${lastFail.from_provider}.*`;
    }

    yield {
      type: 'done',
      provider: activeProvider,
      latency_ms: Math.round(totalLatencyMs * 10) / 10,
      failover_note: failoverNote,
      full_text: fullResponseText,
      intent: classification.intent,
      ...(collectedSources.length > 0 ? { sources: collectedSources.slice(0, 5) } : {}),
      ...(verificationPayload ? { verification: verificationPayload } : {}),
    };

    // Destilación asíncrona no bloqueante post-respuesta + registro de evaluación
    const queryHash = createHash('sha256').update(prompt.trim().toLowerCase()).digest('hex').slice(0, 16);
    enqueueBackgroundDistillation(async () => {
      const distilledCount = await distillVerifiedKnowledgeAsync({
        userId,
        isAuthenticated,
        prompt,
        items: activeWebItems,
        confidence: evalConfidence,
        judgeVerdict: activeJudgeVerdict,
        injectionBlockedCount: activeInjectionBlocked,
        keys,
      });
      try {
        await store.recordTurnEvaluation({
          userId,
          queryHash,
          retrievedCount: evalRetrievedCount,
          confidence: evalConfidence,
          sourceCount: evalSourceCount,
          contradictionCount: evalContradictionCount,
          distilledCount,
          secondPassUsed: evalSecondPassUsed,
          secondPassDiscarded: evalSecondPassDiscarded,
          cacheHit: evalCacheHit,
          latencyMs: Math.round(totalLatencyMs * 10) / 10,
        });
      } catch (err) {
        console.error(
          '[DistillWorker] Error registrando turn_evaluations:',
          err instanceof Error ? err.message : String(err)
        );
      }
    });
  }
}

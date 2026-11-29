import { GoogleGenAI } from '@google/genai';

export const EMBEDDING_MODEL = 'gemini-embedding-2';
export const EMBEDDING_DIM = 768;

const queryEmbedCache = new Map<string, Float32Array>();
const MAX_EMBED_CACHE = 200;

function l2Normalize(values: number[]): Float32Array {
  const arr = new Float32Array(values.length);
  let normSq = 0;
  for (let i = 0; i < values.length; i++) {
    const v = Number.isFinite(values[i]) ? values[i] : 0;
    arr[i] = v;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < arr.length; i++) {
      arr[i] = arr[i] / norm;
    }
  }
  return arr;
}

/**
 * Contrato 1 & 2 — Embeddings exclusivamente con gemini-embedding-2 a 768 dims vía Google AI Studio.
 * Si falla o no hay clave, retorna null para activar el fallback automático a SQLite FTS5 (BM25).
 */
export async function generateEmbedding768(
  text: string,
  options: { useCache?: boolean; timeoutMs?: number; apiKey?: string } = {}
): Promise<Float32Array | null> {
  const cleanText = (text || '').trim().slice(0, 2000);
  if (!cleanText) return null;

  const { useCache = true, timeoutMs = 1200, apiKey: overrideKey } = options;
  if (useCache) {
    const cached = queryEmbedCache.get(cleanText);
    if (cached) {
      queryEmbedCache.delete(cleanText);
      queryEmbedCache.set(cleanText, cached);
      return cached;
    }
  }

  const apiKey = (overrideKey || process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: cleanText,
      config: {
        outputDimensionality: EMBEDDING_DIM,
        abortSignal: controller.signal,
      },
    });

    const rawValues = res.embeddings?.[0]?.values;
    if (!Array.isArray(rawValues) || rawValues.length === 0) {
      return null;
    }

    const normalized = l2Normalize(rawValues.slice(0, EMBEDDING_DIM));
    if (useCache) {
      if (queryEmbedCache.size >= MAX_EMBED_CACHE) {
        const oldestKey = queryEmbedCache.keys().next().value;
        if (oldestKey) queryEmbedCache.delete(oldestKey);
      }
      queryEmbedCache.set(cleanText, normalized);
    }
    return normalized;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

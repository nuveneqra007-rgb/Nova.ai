import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { GoogleGenAI } from '@google/genai';

const CANDIDATE_EMBEDDING_MODELS = ['gemini-embedding-2', 'gemini-embedding-001'];
const TARGET_DIM = 768;

function extractStatus(err) {
  if (!err || typeof err !== 'object') return 'ERR';
  if (typeof err.status === 'number') return err.status;
  const msg = err.message || String(err);
  const m = msg.match(/\b(400|401|403|404|429|500|503)\b/);
  return m ? Number(m[1]) : 'ERR';
}

test('embedding ping against Google AI Studio (768 dims, free tier)', async () => {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    console.log(
      JSON.stringify(
        {
          test: 'test/embedding-ping.test.js',
          status: 'SKIPPED_MISSING_KEY',
          error: 'GEMINI_API_KEY is not set in environment or .env',
          models_tested: CANDIDATE_EMBEDDING_MODELS,
        },
        null,
        2
      )
    );
    assert.fail('GEMINI_API_KEY is required to run live embedding ping');
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const results = [];
  for (const model of CANDIDATE_EMBEDDING_MODELS) {
    const t0 = performance.now();
    try {
      const res = await ai.models.embedContent({
        model,
        contents: 'Nova AI verification embedding ping at 768 dimensions.',
        config: {
          outputDimensionality: TARGET_DIM,
        },
      });
      const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
      const values = res.embeddings?.[0]?.values;
      const dims = Array.isArray(values) ? values.length : 0;
      results.push({
        model,
        http_status: 200,
        ok: dims === TARGET_DIM,
        dims,
        latency_ms: latencyMs,
      });
    } catch (err) {
      const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
      results.push({
        model,
        http_status: extractStatus(err),
        ok: false,
        dims: 0,
        latency_ms: latencyMs,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
    }
  }

  console.log(
    JSON.stringify(
      {
        test: 'test/embedding-ping.test.js',
        target_dims: TARGET_DIM,
        results,
      },
      null,
      2
    )
  );

  const working = results.filter((r) => r.ok);
  assert.ok(working.length >= 1, `No embedding model responded 200 at ${TARGET_DIM} dims`);
});

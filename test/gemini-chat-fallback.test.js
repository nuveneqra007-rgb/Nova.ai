import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { GoogleGenAI } from '@google/genai';

const CANDIDATE_CHAT_MODELS = [
  'gemini-3.8-flash',
  'gemini-3-flash-preview',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite',
];

function extractStatus(err) {
  if (!err || typeof err !== 'object') return 'ERR';
  if (typeof err.status === 'number') return err.status;
  const msg = err.message || String(err);
  const m = msg.match(/\b(400|401|403|404|429|500|503)\b/);
  return m ? Number(m[1]) : 'ERR';
}

test('gemini chat fallback models respond 200 with real GEMINI_API_KEY', async () => {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    console.log(
      JSON.stringify(
        {
          test: 'test/gemini-chat-fallback.test.js',
          status: 'SKIPPED_MISSING_KEY',
          error: 'GEMINI_API_KEY is not set in environment or .env',
          models_tested: CANDIDATE_CHAT_MODELS,
        },
        null,
        2
      )
    );
    assert.fail('GEMINI_API_KEY is required to run live Gemini chat fallback ping');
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
  for (const model of CANDIDATE_CHAT_MODELS) {
    const t0 = performance.now();
    try {
      const timeoutMs = model === 'gemini-3.1-flash-lite' ? 30000 : 12000;
      const res = await ai.models.generateContent({
        model,
        contents: 'Responde únicamente con la palabra: OK',
        config: {
          abortSignal: AbortSignal.timeout(timeoutMs),
        },
      });
      const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
      const text = (res.text || '').trim();
      results.push({
        model,
        http_status: 200,
        ok: text.length > 0,
        sample: text.slice(0, 40),
        latency_ms: latencyMs,
      });
    } catch (err) {
      const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
      results.push({
        model,
        http_status: extractStatus(err),
        ok: false,
        latency_ms: latencyMs,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
    }
  }

  console.log(
    JSON.stringify(
      {
        test: 'test/gemini-chat-fallback.test.js',
        results,
      },
      null,
      2
    )
  );

  const working = results.filter((r) => r.ok);
  assert.ok(working.length >= 1, 'No Gemini chat fallback model responded 200');
});

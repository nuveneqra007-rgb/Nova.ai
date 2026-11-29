import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

const CANDIDATE_OPENROUTER_MODELS = [
  'google/gemma-4-31b-it:free',
  'qwen/qwen3.6-plus:free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'nvidia/nemotron-3.5-lightning:free',
  'google/gemma-4-26b-a4b-it:free',
  'baidu/ernie-5.5-flash-preview:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'openrouter/free',
];

test('openrouter :free models respond 200 with real OPENROUTER_API_KEY', async () => {
  const apiKey = (process.env.OPENROUTER_API_KEY || '').trim();
  if (!apiKey) {
    console.log(
      JSON.stringify(
        {
          test: 'test/openrouter-ping.test.js',
          status: 'SKIPPED_MISSING_KEY',
          error: 'OPENROUTER_API_KEY is not set in environment or .env',
          models_tested: CANDIDATE_OPENROUTER_MODELS,
        },
        null,
        2
      )
    );
    assert.fail('OPENROUTER_API_KEY is required to run live OpenRouter ping');
  }

  const results = [];
  for (const model of CANDIDATE_OPENROUTER_MODELS) {
    const t0 = performance.now();
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'HTTP-Referer': 'https://novaai-bay.vercel.app',
          'X-Title': 'Nova AI',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'Responde únicamente con la palabra: OK' }],
          stream: false,
          max_tokens: 24,
          temperature: 0.1,
        }),
        signal: AbortSignal.timeout(20000),
      });
      const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
      const rawText = await res.text();
      if (!res.ok) {
        let cleanErr = rawText.slice(0, 220);
        try {
          const parsed = JSON.parse(rawText);
          cleanErr = parsed?.error?.message || parsed?.message || cleanErr;
        } catch {
          // keep slice
        }
        results.push({
          model,
          http_status: res.status,
          ok: false,
          latency_ms: latencyMs,
          error: cleanErr,
        });
        continue;
      }

      let sample = '';
      try {
        const parsed = JSON.parse(rawText);
        const msg = parsed?.choices?.[0]?.message;
        sample = (msg?.content || msg?.reasoning || '').trim().slice(0, 40);
      } catch {
        sample = rawText.slice(0, 40);
      }

      results.push({
        model,
        http_status: res.status,
        ok: res.status === 200 && sample.length > 0,
        sample,
        latency_ms: latencyMs,
      });
    } catch (err) {
      const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
      results.push({
        model,
        http_status: 'ERR',
        ok: false,
        latency_ms: latencyMs,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
    }
  }

  console.log(
    JSON.stringify(
      {
        test: 'test/openrouter-ping.test.js',
        results,
      },
      null,
      2
    )
  );

  const working = results.filter((r) => r.ok);
  assert.ok(working.length >= 1, 'No OpenRouter :free model responded 200');
});

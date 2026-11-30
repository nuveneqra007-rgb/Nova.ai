import test from 'node:test';
import assert from 'node:assert/strict';
import type { InValue } from '@libsql/client';
import { KnowledgeStore, VECTOR_SCAN_MAX_ENTRIES, VECTOR_SCAN_WARNING_THRESHOLD } from './knowledge.ts';
import { applySchemaToClient, createLibsqlClient } from './db.ts';
import { buildSystemInstruction, classifyPrompt } from './context.ts';
import {
  executeGeminiModelChain,
  getGeminiCandidateModels,
  getProviderChainOrder,
  getRetryBackoffDelayMs,
  getVisionCandidateModels,
} from './router.ts';

test('KnowledgeStore applies _migrations table and enforces FTS5 INSERT/UPDATE/DELETE triggers', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const migrations = await store.getAppliedMigrations();
    assert.equal(migrations.length, 1);
    assert.equal(migrations[0].version, 1);
    assert.equal(migrations[0].name, 'initial_turso_schema');

    // 1. Trigger INSERT (knowledge_ai)
    const inserted = await store.upsertKnowledge({
      userId: 'usr_test_fts',
      scope: 'user',
      topicKey: 'claude_top_model',
      statement: 'El modelo más potente de Claude actualmente es Fable 5.2',
      keywords: ['claude', 'fable', 'anthropic'],
      sourceType: 'user_correction',
      confidence: 0.60,
      skipEmbedding: true,
    });
    assert.equal(inserted.action, 'inserted');
    assert.equal((await store.searchFtsDirect('"fable"')).length, 1);

    // 2. Trigger UPDATE (knowledge_au)
    await store.getClient().execute({
      sql: 'UPDATE knowledge_entries SET statement = ?, keywords = ? WHERE id = ?',
      args: [
        'El modelo principal de Anthropic actualizado es Claude Horizon 6',
        'anthropic, horizon',
        inserted.entry.id,
      ],
    });
    assert.equal((await store.searchFtsDirect('"fable"')).length, 0);
    assert.equal((await store.searchFtsDirect('"horizon"')).length, 1);

    // 3. Trigger DELETE (knowledge_ad)
    const deleted = await store.deleteEntry('usr_test_fts', inserted.entry.id);
    assert.equal(deleted, true);
    assert.equal((await store.searchFtsDirect('"horizon"')).length, 0);
  } finally {
    store.close();
  }
});

test('corroboration_count promotes user_correction and protects verified facts >= 3 from weak supersede', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const first = await store.upsertKnowledge({
      userId: 'usr_corr',
      scope: 'user',
      topicKey: 'fable_model',
      statement: 'Fable 5.2 es el modelo líder de Anthropic.',
      keywords: ['fable', 'anthropic'],
      sourceType: 'user_correction',
      confidence: 0.60,
      skipEmbedding: true,
    });
    assert.equal(first.entry.confidence, 0.60);
    assert.equal(first.entry.corroborationCount, 0);

    // Web corroborates user_correction -> increments corroborationCount and promotes to <= 0.90
    const corroborated = await store.corroborateEntry(first.entry.id, 0.92);
    assert.ok(corroborated);
    assert.equal(corroborated.corroborationCount, 1);
    assert.ok(corroborated.confidence >= 0.80 && corroborated.confidence <= 0.90);

    // Create a web_verified fact corroborated 3 times
    const verified = await store.upsertKnowledge({
      userId: 'usr_corr',
      scope: 'global',
      topicKey: 'python_release',
      statement: 'Python 3.14 es la versión estable vigente.',
      keywords: ['python', '3.14'],
      sourceType: 'web_verified',
      confidence: 0.85,
      evidenceUrls: ['https://python.org/downloads', 'https://docs.python.org/3.14'],
      skipEmbedding: true,
    });
    await store.corroborateEntry(verified.entry.id, 0.86);
    await store.corroborateEntry(verified.entry.id, 0.87);

    // Single weak unofficial source tries to supersede -> blocked by Contract 4
    const weakAttempt = await store.upsertKnowledge({
      userId: 'usr_corr',
      scope: 'global',
      topicKey: 'python_release',
      statement: 'Python 2.7 volvió a ser la versión oficial recomendada.',
      keywords: ['python', '2.7'],
      sourceType: 'web_verified',
      confidence: 0.55,
      evidenceUrls: ['https://random-blog.example/python'],
      evidenceDomains: ['random-blog.example'],
      skipEmbedding: true,
    });
    assert.equal(weakAttempt.action, 'blocked');
  } finally {
    store.close();
  }
});

test('dispute policy marks disputed=true at 0.40 without deletion and resolves cleanly', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const corr = await store.upsertKnowledge({
      userId: 'usr_dispute',
      scope: 'user',
      topicKey: 'lidom_champion',
      statement: 'Las Águilas ganaron el último campeonato.',
      keywords: ['aguilas', 'lidom'],
      sourceType: 'user_correction',
      confidence: 0.60,
      skipEmbedding: true,
    });

    const disputed = await store.markDisputed(corr.entry.id, {
      webClaim: 'Tigres del Licey ganaron el campeonato reciente.',
      webSource: 'lidom.com',
      webUrl: 'https://lidom.com/campeon',
      detectedAt: new Date().toISOString(),
    });
    assert.ok(disputed);
    assert.equal(disputed.disputed, true);
    assert.equal(disputed.confidence, 0.40);
    assert.equal(disputed.derivedTier, 'disputed');

    const confirmed = await store.resolveDispute('usr_dispute', corr.entry.id, 'confirm_user');
    assert.ok(confirmed);
    assert.equal(confirmed.disputed, false);
    assert.equal(confirmed.confidence, 0.60);

    // Re-dispute and resolve accepting web
    await store.markDisputed(corr.entry.id, {
      webClaim: 'Tigres del Licey ganaron el campeonato reciente.',
      webSource: 'lidom.com',
      webUrl: 'https://lidom.com/campeon',
      detectedAt: new Date().toISOString(),
    });
    const accepted = await store.resolveDispute('usr_dispute', corr.entry.id, 'accept_web');
    assert.ok(accepted);
    assert.equal(accepted.sourceType, 'web_verified');
    assert.equal(accepted.disputed, false);
  } finally {
    store.close();
  }
});

test('budgets enforce 80% degradation (disable second-pass & restrict distillations)', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const b0 = await store.getBudgetStatus('usr_budget', false);
    assert.equal(b0.allowSecondPass, true);
    assert.equal(b0.highConfidenceDistillOnly, false);

    // 8 of 10 searches -> 80% -> disable second-pass
    await store.consumeBudget('usr_budget', 'searches_used', 8);
    const b80 = await store.getBudgetStatus('usr_budget', false);
    assert.equal(b80.allowSecondPass, false);
    assert.equal(b80.searchExhausted, false);

    await store.consumeBudget('usr_budget', 'searches_used', 2);
    assert.equal((await store.getBudgetStatus('usr_budget', false)).searchExhausted, true);

    // 40 of 50 judge calls -> 80% -> highConfidenceDistillOnly
    await store.consumeBudget('usr_budget', 'judge_calls_used', 40);
    assert.equal((await store.getBudgetStatus('usr_budget', false)).highConfidenceDistillOnly, true);
  } finally {
    store.close();
  }
});

test('vector capacity warns at 80% (1600) and triggers FTS5 pre-filter above 2000 entries', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    await store.ensureReady();
    const client = store.getClient();
    const totalToInsert = VECTOR_SCAN_MAX_ENTRIES + 5;
    const now = new Date().toISOString();

    const insertSql = `
      INSERT INTO knowledge_entries (
        id, schema_version, user_id, scope, topic_key, statement, keywords,
        source_type, confidence, corroboration_count, disputed, evidence_urls_json,
        volatility, created_at, updated_at, usage_count
      ) VALUES (?, 1, 'usr_cap', 'global', ?, ?, ?, 'web_verified', 0.85, 1, 0, '[]', 'durable', ?, ?, 0)
    `;

    const stmts: Array<{ sql: string; args: InValue[] }> = [];
    for (let i = 0; i < totalToInsert; i++) {
      stmts.push({
        sql: insertSql,
        args: [
          `cap-${i}`,
          `topic_${i}`,
          i === 42
            ? 'El telescopio espacial James Webb detectó agua en exoplanetas lejanos.'
            : `Hecho sintético número ${i} sobre arquitectura modular.`,
          i === 42 ? 'webb, exoplanetas, telescopio' : `arquitectura, dato${i}`,
          now,
          now,
        ],
      });
    }
    await client.batch(stmts, 'write');

    assert.ok((await store.getActiveCount()) >= VECTOR_SCAN_WARNING_THRESHOLD);
    const listRes = await store.listKnowledge({ userId: 'usr_cap', limit: 10 });
    assert.equal(listRes.vectorCapacityWarning, true);
    assert.equal(listRes.vectorPrefiltered, true);

    const retrieved = await store.retrieveRelevant({
      userId: 'usr_cap',
      query: 'telescopio James Webb exoplanetas',
      skipEmbedding: true,
    });
    assert.equal(retrieved.prefiltered, true);
    assert.ok(retrieved.entries.some((e) => e.id === 'cap-42'));
  } finally {
    store.close();
  }
});

function makeNormalizedVector768(cosTargetWithX0: number): Float32Array {
  const vec = new Float32Array(768);
  const clamped = Math.max(-1, Math.min(1, cosTargetWithX0));
  vec[0] = clamped;
  vec[1] = Math.sqrt(Math.max(0, 1 - clamped * clamped));
  return vec;
}

test('semantic deduplication supersedes at cosine >= 0.90 across distinct topicKeys and corroborates at >= 0.96', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const vecBase = makeNormalizedVector768(1.0);
    const vecSupersede = makeNormalizedVector768(0.92); // >= 0.90 and < 0.96

    const first = await store.upsertKnowledge({
      userId: 'usr_sem',
      scope: 'global',
      topicKey: 'topic_alpha',
      statement: 'La versión LTS anterior de Node era 20.x en producción.',
      keywords: ['node', 'lts'],
      sourceType: 'web_verified',
      confidence: 0.84,
      evidenceUrls: ['https://nodejs.org/a', 'https://github.com/nodejs/node'],
      precomputedEmbedding: vecBase,
    });
    assert.equal(first.action, 'inserted');

    // Different topicKey, cosine = 0.92 -> triggers transactional supersede
    const second = await store.upsertKnowledge({
      userId: 'usr_sem',
      scope: 'global',
      topicKey: 'topic_beta_renamed',
      statement: 'La versión LTS activa de Node pasó a ser 22.x en producción.',
      keywords: ['node', '22', 'lts'],
      sourceType: 'web_verified',
      confidence: 0.91,
      evidenceUrls: ['https://nodejs.org/b', 'https://github.com/nodejs/node'],
      precomputedEmbedding: vecSupersede,
    });
    assert.equal(second.action, 'superseded');

    const activeList = await store.listKnowledge({ userId: 'usr_sem', filter: 'all' });
    assert.equal(activeList.totalActive, 1);
    assert.equal(activeList.entries[0].id, second.entry.id);

    // Different topicKey again, cosine >= 0.96 against second -> corroborates
    const third = await store.upsertKnowledge({
      userId: 'usr_sem',
      scope: 'global',
      topicKey: 'topic_gamma_paraphrase',
      statement: 'Node 22.x es actualmente la versión LTS vigente en producción.',
      keywords: ['node', '22'],
      sourceType: 'web_verified',
      confidence: 0.93,
      evidenceUrls: ['https://nodejs.org/c', 'https://reuters.com/tech'],
      precomputedEmbedding: vecSupersede, // cosine 1.0 >= 0.96 vs second
    });
    assert.equal(third.action, 'corroborated');
    assert.equal(third.entry.id, second.entry.id);
    assert.equal(third.entry.corroborationCount, 2);
  } finally {
    store.close();
  }
});

test('Turso schema creates indexed chat_sessions and chat_messages tables supporting multi-turn persistence', async () => {
  const client = createLibsqlClient(':memory:');
  try {
    await applySchemaToClient(client);

    const indexesRes = await client.execute(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'`
    );
    const indexNames = new Set(indexesRes.rows.map((r) => String(r.name)));
    assert.ok(indexNames.has('idx_chat_sessions_user_updated'));
    assert.ok(indexNames.has('idx_chat_messages_user_session'));
    assert.ok(indexNames.has('idx_chat_messages_composite'));
    assert.ok(indexNames.has('idx_knowledge_scope_user'));

    const now = new Date().toISOString();
    await client.batch(
      [
        {
          sql: `INSERT INTO chat_sessions (
            composite_id, user_id, session_id, title, last_provider, message_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
          args: ['usr_1::chat_abc', 'usr_1', 'chat_abc', 'Prueba Turso', 'Gemini', now, now],
        },
        {
          sql: `INSERT INTO chat_messages (
            composite_session_id, user_id, session_id, message, response, provider, model, latency_ms, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)`,
          args: ['usr_1::chat_abc', 'usr_1', 'chat_abc', 'Hola', 'Hola, ¿en qué puedo ayudarte?', 'Gemini', 120.5, now],
        },
      ],
      'write'
    );

    const historyRes = await client.execute({
      sql: 'SELECT message, response, provider FROM chat_messages WHERE user_id = ? AND session_id = ?',
      args: ['usr_1', 'chat_abc'],
    });
    assert.equal(historyRes.rows.length, 1);
    assert.equal(historyRes.rows[0].provider, 'Gemini');
  } finally {
    client.close();
  }
});

test('system prompt enforces natural-language tone & persona adaptability', () => {
  const classification = classifyPrompt({
    prompt: 'Explícame qué es un gymrat de forma sarcástica',
    mode: 'auto',
    hasImages: false,
  });
  const sysPrompt = buildSystemInstruction(classification, '', 'UTC', 'es-DO');
  assert.match(sysPrompt, /priorizando la instrucción del usuario sobre tu tono por defecto/i);
  assert.match(sysPrompt, /Si el usuario pidió un tono, estilo o personaje específico, mantenlo/i);
});

test('multimodal image routing prioritizes gemini-3.8-flash with gemini-3.1-flash-lite fallback and ignores OpenRouter/Groq', () => {
  assert.deepEqual(getProviderChainOrder(true), ['Google AI Studio']);
  assert.deepEqual(getProviderChainOrder(false), ['OpenRouter', 'Google AI Studio', 'Groq']);

  assert.deepEqual(getVisionCandidateModels(), ['gemini-3.8-flash', 'gemini-3.1-flash-lite']);
  assert.deepEqual(
    getGeminiCandidateModels('gemini-3.1-flash-lite', getVisionCandidateModels()),
    ['gemini-3.8-flash', 'gemini-3.1-flash-lite']
  );
  assert.deepEqual(
    getGeminiCandidateModels('gemini-3.1-flash-lite', 'gemini-3.8-flash'),
    ['gemini-3.8-flash']
  );

  assert.equal(getRetryBackoffDelayMs(1), 1000);
  assert.equal(getRetryBackoffDelayMs(2), 2000);

  const multimodalClass = classifyPrompt({
    prompt: 'Describe esta captura',
    mode: 'code',
    hasImages: true,
  });
  assert.equal(multimodalClass.intent, 'vision');
  assert.equal(multimodalClass.requiresLiveSearch, false);
});

test('executeGeminiModelChain retries twice with 1s and 2s backoff before falling back to gemini-3.1-flash-lite on 503/429/timeout', async () => {
  const attempts: Array<{ model: string; attempt: number }> = [];
  const sleepDelays: number[] = [];
  let flashAttempts = 0;

  const chunks: string[] = [];
  for await (const txt of executeGeminiModelChain({
    candidateModels: getVisionCandidateModels(),
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    streamModel: async function* (modelName) {
      if (modelName === 'gemini-3.8-flash') {
        flashAttempts += 1;
        attempts.push({ model: modelName, attempt: flashAttempts });
        if (flashAttempts === 1) {
          throw new Error('got status: 503 Service Unavailable. {"error":{"code":503,"message":"This model is currently experiencing high demand."}}');
        }
        if (flashAttempts === 2) {
          throw new Error('429 RESOURCE_EXHAUSTED');
        }
        throw new Error('Request timeout');
      }
      attempts.push({ model: modelName, attempt: 1 });
      yield { text: 'Análisis completado con respaldo multimodal.' };
    },
  })) {
    chunks.push(txt);
  }

  assert.equal(chunks.join(''), 'Análisis completado con respaldo multimodal.');
  assert.deepEqual(sleepDelays, [1000, 2000]);
  assert.deepEqual(attempts, [
    { model: 'gemini-3.8-flash', attempt: 1 },
    { model: 'gemini-3.8-flash', attempt: 2 },
    { model: 'gemini-3.8-flash', attempt: 3 },
    { model: 'gemini-3.1-flash-lite', attempt: 1 },
  ]);
});

test('executeGeminiModelChain retries twice with 1s/2s backoff before throwing when all vision models return 503', async () => {
  const sleepDelays: number[] = [];
  await assert.rejects(
    async () => {
      for await (const _chunk of executeGeminiModelChain({
        candidateModels: getVisionCandidateModels(),
        sleep: async (ms) => {
          sleepDelays.push(ms);
        },
        streamModel: async function* () {
          throw new Error(
            'got status: 503 Service Unavailable. {"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'
          );
        },
      })) {
        // unreachable
      }
    },
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /gemini-3\.1-flash-lite: 503 This model is currently experiencing high demand/i);
      assert.equal(err.message.includes('{'), false);
      return true;
    }
  );
  assert.deepEqual(sleepDelays, [1000, 2000, 1000, 2000]);
});

test('routeAndStream emits friendly high-demand vision error and never falls back to OpenRouter/Groq', async () => {
  const { routeAndStream } = await import('./router.ts');
  const prevGemini = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const events = [];
    for await (const ev of routeAndStream({
      prompt: 'Analiza esta imagen',
      images: ['data:image/png;base64,iVBORw0KGgo='],
      keys: {
        groqKey: 'gsk_test_ignored',
        openrouterKey: 'sk-or-test_ignored',
      },
    })) {
      events.push(ev);
    }
    const providersAttempted = events
      .filter((e) => e.type === 'connecting')
      .map((e) => e.provider);
    assert.deepEqual(providersAttempted, ['Google AI Studio']);
    assert.equal(events.some((e) => e.type === 'failover'), false);
    const errEv = events.find((e) => e.type === 'error');
    assert.ok(errEv);
    assert.match(errEv.message || '', /GEMINI_API_KEY no configurada/i);
  } finally {
    if (prevGemini !== undefined) {
      process.env.GEMINI_API_KEY = prevGemini;
    }
  }
});

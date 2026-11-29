import test from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeStore, VECTOR_SCAN_MAX_ENTRIES, VECTOR_SCAN_WARNING_THRESHOLD } from './knowledge.ts';

test('KnowledgeStore applies _migrations table and enforces FTS5 INSERT/UPDATE/DELETE triggers', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const migrations = store.getAppliedMigrations();
    assert.equal(migrations.length, 1);
    assert.equal(migrations[0].version, 1);
    assert.equal(migrations[0].name, 'initial_knowledge_schema');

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
    assert.equal(store.searchFtsDirect('"fable"').length, 1);

    // 2. Trigger UPDATE (knowledge_au)
    const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
    db.prepare('UPDATE knowledge_entries SET statement = ?, keywords = ? WHERE id = ?').run(
      'El modelo principal de Anthropic actualizado es Claude Horizon 6',
      'anthropic, horizon',
      inserted.entry.id
    );
    assert.equal(store.searchFtsDirect('"fable"').length, 0);
    assert.equal(store.searchFtsDirect('"horizon"').length, 1);

    // 3. Trigger DELETE (knowledge_ad)
    const deleted = store.deleteEntry('usr_test_fts', inserted.entry.id);
    assert.equal(deleted, true);
    assert.equal(store.searchFtsDirect('"horizon"').length, 0);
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
    const corroborated = store.corroborateEntry(first.entry.id, 0.92);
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
    store.corroborateEntry(verified.entry.id, 0.86);
    store.corroborateEntry(verified.entry.id, 0.87);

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

    const disputed = store.markDisputed(corr.entry.id, {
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
    store.markDisputed(corr.entry.id, {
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

test('budgets enforce 80% degradation (disable second-pass & restrict distillations)', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const b0 = store.getBudgetStatus('usr_budget', false);
    assert.equal(b0.allowSecondPass, true);
    assert.equal(b0.highConfidenceDistillOnly, false);

    // 8 of 10 searches -> 80% -> disable second-pass
    store.consumeBudget('usr_budget', 'searches_used', 8);
    const b80 = store.getBudgetStatus('usr_budget', false);
    assert.equal(b80.allowSecondPass, false);
    assert.equal(b80.searchExhausted, false);

    store.consumeBudget('usr_budget', 'searches_used', 2);
    assert.equal(store.getBudgetStatus('usr_budget', false).searchExhausted, true);

    // 40 of 50 judge calls -> 80% -> highConfidenceDistillOnly
    store.consumeBudget('usr_budget', 'judge_calls_used', 40);
    assert.equal(store.getBudgetStatus('usr_budget', false).highConfidenceDistillOnly, true);
  } finally {
    store.close();
  }
});

test('vector capacity warns at 80% (1600) and triggers FTS5 pre-filter above 2000 entries', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const db = (store as unknown as {
      db: {
        exec: (sql: string) => void;
        prepare: (sql: string) => { run: (...args: unknown[]) => void };
      };
    }).db;

    const totalToInsert = VECTOR_SCAN_MAX_ENTRIES + 5;
    const now = new Date().toISOString();
    const stmt = db.prepare(`
      INSERT INTO knowledge_entries (
        id, schema_version, user_id, scope, topic_key, statement, keywords,
        source_type, confidence, corroboration_count, disputed, evidence_urls_json,
        volatility, created_at, updated_at, usage_count
      ) VALUES (?, 1, 'usr_cap', 'global', ?, ?, ?, 'web_verified', 0.85, 1, 0, '[]', 'durable', ?, ?, 0)
    `);

    db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < totalToInsert; i++) {
        stmt.run(
          `cap-${i}`,
          `topic_${i}`,
          i === 42
            ? 'El telescopio espacial James Webb detectó agua en exoplanetas lejanos.'
            : `Hecho sintético número ${i} sobre arquitectura modular.`,
          i === 42 ? 'webb, exoplanetas, telescopio' : `arquitectura, dato${i}`,
          now,
          now
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    assert.ok(store.getActiveCount() >= VECTOR_SCAN_WARNING_THRESHOLD);
    const listRes = store.listKnowledge({ userId: 'usr_cap', limit: 10 });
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
    const vecCorroborate = makeNormalizedVector768(0.995); // >= 0.96 vs vecSupersede (cos ~0.953? Let's use identical normalized vec for >=0.96)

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

    const activeList = store.listKnowledge({ userId: 'usr_sem', filter: 'all' });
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

    // Silence unused warning check
    assert.ok(vecCorroborate.length === 768);
  } finally {
    store.close();
  }
});

test('Supabase async sync replicates POST/PATCH/DELETE and never blocks or throws on network failures', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_KEY;
  process.env.SUPABASE_URL = 'https://mock-supabase.example.com';
  process.env.SUPABASE_KEY = 'mock_service_role_key';

  const recordedCalls: Array<{ url: string; method: string; body?: string }> = [];
  const mockFetchOk: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    recordedCalls.push({
      url,
      method: init?.method || 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return new Response(null, { status: 201 });
  };

  const mockFetchFail: typeof fetch = async () => {
    throw new Error('ECONNREFUSED simulated Supabase outage');
  };

  const storeOk = new KnowledgeStore(':memory:', { fetchImpl: mockFetchOk, skipHydrate: true });
  const storeFail = new KnowledgeStore(':memory:', { fetchImpl: mockFetchFail, skipHydrate: true });

  const originalConsoleError = console.error;
  const loggedErrors: string[] = [];
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args.map(String).join(' '));
  };

  try {
    // 1. Replication succeeds asynchronously with POST + PATCH + DELETE
    const e1 = await storeOk.upsertKnowledge({
      userId: 'usr_supa',
      scope: 'user',
      topicKey: 'supa_topic',
      statement: 'Mi editor preferido es Neovim con Lua.',
      keywords: ['neovim', 'lua'],
      sourceType: 'user_correction',
      confidence: 0.60,
      skipEmbedding: true,
    });
    const e2 = await storeOk.upsertKnowledge({
      userId: 'usr_supa',
      scope: 'user',
      topicKey: 'supa_topic',
      statement: 'Mi editor preferido ahora es Zed con TypeScript.',
      keywords: ['zed', 'typescript'],
      sourceType: 'user_correction',
      confidence: 0.60,
      skipEmbedding: true,
    });
    assert.equal(e2.action, 'superseded');
    assert.equal(storeOk.deleteEntry('usr_supa', e2.entry.id), true);

    // 2. Failing Supabase fetch must NOT block or throw in SQLite operations
    const eFail = await storeFail.upsertKnowledge({
      userId: 'usr_supa_fail',
      scope: 'user',
      topicKey: 'offline_topic',
      statement: 'SQLite local sigue operando sin conexión remota.',
      keywords: ['sqlite', 'local'],
      sourceType: 'user_correction',
      confidence: 0.60,
      skipEmbedding: true,
    });
    assert.equal(eFail.action, 'inserted');
    assert.equal(storeFail.listKnowledge({ userId: 'usr_supa_fail' }).totalActive, 1);

    await new Promise((r) => setTimeout(r, 50));

    assert.ok(recordedCalls.some((c) => c.method === 'POST' && c.url.includes('/rest/v1/knowledge_entries')));
    assert.ok(recordedCalls.some((c) => c.method === 'PATCH' && c.url.includes(`id=eq.${encodeURIComponent(e1.entry.id)}`)));
    assert.ok(recordedCalls.some((c) => c.method === 'DELETE' && c.url.includes(`id=eq.${encodeURIComponent(e2.entry.id)}`)));
    assert.ok(loggedErrors.some((m) => m.includes('Supabase') && m.includes('ECONNREFUSED')));
  } finally {
    console.error = originalConsoleError;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_KEY;
    else process.env.SUPABASE_KEY = prevKey;
    storeOk.close();
    storeFail.close();
  }
});

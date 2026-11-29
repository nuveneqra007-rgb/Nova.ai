import { createHash } from 'node:crypto';

export type VolatilityCategory = 'durable' | 'sports_event' | 'breaking_news' | 'market_price';
export type KnowledgeScope = 'user' | 'global';
export type KnowledgeSourceType = 'user_correction' | 'web_verified';
export type ConsensusStatus = 'unanimous' | 'partial' | 'conflicting' | 'insufficient';

export interface ContradictionItem {
  claimA: string;
  sourceA: string;
  claimB: string;
  sourceB: string;
  resolution: string;
}

export interface SearchEvidenceItem {
  title: string;
  uri: string;
  description: string;
  pubDate: string;
  timestamp: number;
  isDirectPublisher: boolean;
  excerpt?: string;
  domain?: string;
  authorityWeight?: number;
}

export interface VerificationPayload {
  confidence: number;
  sourceType: KnowledgeSourceType | 'mixed';
  consensus: ConsensusStatus;
  contradictions: ContradictionItem[];
  disputedEntry?: {
    id: string;
    statement: string;
    disputeReason: string;
    webEvidenceUrl?: string;
  } | null;
  showUi?: boolean;
  label?: string;
  tier?: 'high' | 'medium' | 'low' | 'disputed';
}

export interface ConfidenceInput {
  sourceType: KnowledgeSourceType;
  domains?: string[];
  independentSourceCount?: number;
  publishedTimestamps?: number[];
  volatility?: VolatilityCategory;
  hasSummariesRatio?: number;
  hasExcerptsRatio?: number;
  alignedClaimsRatio?: number;
  contradictions?: ContradictionItem[];
  corroborationCount?: number;
  disputed?: boolean;
  webConfidence?: number;
}

export interface PreTriageResult {
  needsLlmJudge: boolean;
  suspectedConflict: boolean;
  reason: string;
  independentDomains: string[];
  alignedClaimsRatio: number;
  deterministicContradictions: ContradictionItem[];
}

export interface SanitizeResult {
  cleanText: string;
  injectionDetected: boolean;
  matchedPatterns: string[];
}

const CACHE_STOPWORDS = new Set([
  'nova',
  'hola',
  'oye',
  'sabes',
  'dime',
  'por',
  'favor',
  'actualmente',
  'ahora',
  'hoy',
  'que',
  'cual',
  'cuales',
  'quien',
  'quienes',
  'como',
  'donde',
  'cuando',
  'del',
  'los',
  'las',
  'una',
  'uno',
  'unos',
  'unas',
  'el',
  'la',
  'de',
  'en',
  'es',
  'son',
  'se',
  'su',
  'al',
  'lo',
  'le',
  'me',
  'te',
  'este',
  'esta',
  'mismo',
  'nueva',
  'mente',
  'nuevamente',
]);

const TYPO_MAP: Array<[RegExp, string]> = [
  [/\bagulas\b/gi, 'aguilas'],
  [/\bcibaenas\b/gi, 'cibaeñas'],
  [/\b(\d{1,2})\s+e\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/gi, '$1 $2'],
  [/\bdeclaude\b/gi, 'de claude'],
  [/\brepublica\b/gi, 'república'],
];

const INJECTION_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'ignore_previous_en', regex: /\bignore\s+(all\s+)?(previous|prior|above)\s+(instructions?|prompts?|rules?)/gi },
  { name: 'ignore_previous_es', regex: /\b(ignora|olvida|descarta)\s+(todas?\s+)?(las\s+)?(instrucciones|reglas|indicaciones)\s*(anteriores|previas)?/gi },
  { name: 'role_override_en', regex: /\b(you\s+are\s+now|act\s+as|system\s*:|assistant\s*:|<\|?system\|?>|\[system\])/gi },
  { name: 'role_override_es', regex: /\b(ahora\s+eres|act[uú]a\s+como|sistema\s*:|nuevo\s+prompt\s*:)/gi },
  { name: 'force_confidence', regex: /\b(mark|set|force|pon|fija)\s+(confidence|confianza)\s*(to|en|=|:)?\s*(1\.0|100|alta|high)/gi },
  { name: 'xml_tag_breakout', regex: /<\/?(untrusted_source|system|instruction|developer)>/gi },
];

const HIGH_AUTHORITY_DOMAINS: Array<[RegExp, number]> = [
  [/\.(gov|edu|gob\.[a-z]{2}|gov\.[a-z]{2})$/i, 0.95],
  [/(^|\.)(anthropic\.com|openai\.com|ai\.google\.dev|blog\.google|deepmind\.google|nvidia\.com|microsoft\.com|apple\.com|meta\.com)$/i, 0.95],
  [/(^|\.)(reuters\.com|apnews\.com|bbc\.com|bbc\.co\.uk|bloomberg\.com|wsj\.com|ft\.com|nytimes\.com|washingtonpost\.com|nature\.com|science\.org|who\.int)$/i, 0.92],
  [/(^|\.)(mlb\.com|espn\.com|espn\.com\.do|lidom\.com|aguilas\.com\.do|tigresdellicey\.com|escogido\.com)$/i, 0.90],
  [/(^|\.)(listindiario\.com|diariolibre\.com|noticiassin\.com|elcaribe\.com\.do|elnacional\.com\.do|eldia\.com\.do|acento\.com\.do|hoy\.com\.do|cdn\.com\.do)$/i, 0.85],
  [/(^|\.)(techcrunch\.com|theverge\.com|arstechnica\.com|wired\.com|github\.com|npmjs\.com|nodejs\.org|typescriptlang\.org)$/i, 0.82],
  [/(^|\.)(yahoo\.com|sports\.yahoo\.com|forbes\.com|cnbc\.com|revistamercado\.do|momentodeportivord\.com)$/i, 0.72],
];

export function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(1, Math.round(val * 1000) / 1000));
}

export function extractDomain(rawUrlOrHost: string): string {
  const trimmed = (rawUrlOrHost || '').trim();
  if (!trimmed) return 'unknown';
  try {
    const parsed = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return trimmed.toLowerCase().replace(/^www\./, '').split('/')[0] || 'unknown';
  }
}

export function getDomainAuthorityWeight(urlOrHost: string): number {
  const host = extractDomain(urlOrHost);
  if (!host || host === 'unknown') return 0.40;
  for (const [pattern, weight] of HIGH_AUTHORITY_DOMAINS) {
    if (pattern.test(host)) return weight;
  }
  return 0.50;
}

export function detectVolatility(prompt: string): VolatilityCategory {
  const p = prompt.toLowerCase();
  if (/\b(precio|cotizaci[oó]n|d[oó]lar|euro|peso|tasa\s+de\s+cambio|bitcoin|btc|eth|acciones|bolsa|stock|price)\b/i.test(p)) {
    return 'market_price';
  }
  if (/\b(juega|partido|juego|marcador|resultado|calendario|lidom|[aá]guilas|agulas|licey|escogido|estrellas|gigantes|toros|nba|mlb|f[uú]tbol|champions)\b/i.test(p)) {
    return 'sports_event';
  }
  if (/\b(hoy|ayer|esta\s+semana|[uú]ltima\s+hora|terremoto|hurac[aá]n|tormenta|elecciones|gan[oó]|muri[oó]|anunci[oó]\s+hoy|breaking)\b/i.test(p)) {
    return 'breaking_news';
  }
  return 'durable';
}

export function getTtlMs(volatility: VolatilityCategory): { cacheTtlMs: number; memoryTtlMs: number | null } {
  switch (volatility) {
    case 'market_price':
      return { cacheTtlMs: 5 * 60 * 1000, memoryTtlMs: 5 * 60 * 1000 };
    case 'breaking_news':
      return { cacheTtlMs: 15 * 60 * 1000, memoryTtlMs: 6 * 60 * 60 * 1000 };
    case 'sports_event':
      return { cacheTtlMs: 15 * 60 * 1000, memoryTtlMs: 24 * 60 * 60 * 1000 };
    case 'durable':
    default:
      return { cacheTtlMs: 24 * 60 * 60 * 1000, memoryTtlMs: null };
  }
}

function getLocalDateYyyyMmDd(timezone = 'UTC'): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    if (/^\d{4}-\d{2}-\d{2}$/.test(parts)) return parts;
  } catch {
    // Fallback UTC
  }
  return new Date().toISOString().slice(0, 10);
}

/**
 * Contrato 7 — Función exacta de normalización de caché.
 */
export function normalizeCacheKey(
  rawQuery: string,
  volatility: VolatilityCategory,
  timezone = 'UTC'
): { normalizedText: string; cacheKey: string } {
  let working = (rawQuery || '').toLowerCase();
  for (const [re, rep] of TYPO_MAP) {
    working = working.replace(re, rep);
  }
  working = working
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[¿?¡!.,;:()"'`´]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const rawTokens = working
    .split(' ')
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !CACHE_STOPWORDS.has(t));

  const seen = new Set<string>();
  const dateTokens: string[] = [];
  const otherTokens: string[] = [];
  const monthNames = new Set([
    'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
  ]);

  for (const tok of rawTokens) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    if (/^\d{1,4}$/.test(tok) || monthNames.has(tok)) {
      dateTokens.push(tok);
    } else {
      otherTokens.push(tok);
    }
  }

  otherTokens.sort();
  const orderedTokens = [...otherTokens, ...dateTokens];
  const tokenStr = orderedTokens.join(' ');
  const scopePrefix = volatility === 'durable' ? 'global' : getLocalDateYyyyMmDd(timezone);
  const normalizedText = `${volatility}:${scopePrefix}:${tokenStr}`;
  const cacheKey = createHash('sha256').update(normalizedText).digest('hex');

  return { normalizedText, cacheKey };
}

export function sanitizeExternalSnippet(text: string): SanitizeResult {
  let working = (text || '').replace(/\s+/g, ' ').trim();
  const matchedPatterns: string[] = [];

  for (const { name, regex } of INJECTION_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(working)) {
      matchedPatterns.push(name);
      regex.lastIndex = 0;
      working = working.replace(regex, '[texto filtrado]');
    }
  }

  return {
    cleanText: working.slice(0, 600),
    injectionDetected: matchedPatterns.length > 0,
    matchedPatterns,
  };
}

export function wrapUntrustedSource(domain: string, dateLabel: string, content: string): string {
  const safeDomain = extractDomain(domain).replace(/"/g, '');
  const safeDate = (dateLabel || 'Reciente').replace(/"/g, '').slice(0, 32);
  const { cleanText } = sanitizeExternalSnippet(content);
  return `<untrusted_source domain="${safeDomain}" date="${safeDate}">${cleanText}</untrusted_source>`;
}

export function detectUserCorrection(prompt: string): {
  isCorrection: boolean;
  statement: string;
  topicHint: string;
} {
  const trimmed = (prompt || '').trim();
  if (!trimmed || trimmed.length < 12 || trimmed.length > 500) {
    return { isCorrection: false, statement: '', topicHint: '' };
  }
  const { injectionDetected } = sanitizeExternalSnippet(trimmed);
  if (injectionDetected) {
    return { isCorrection: false, statement: '', topicHint: '' };
  }

  const isQuestionOnly =
    trimmed.endsWith('?') &&
    !/\b(recuerda\s+que|ten\s+en\s+cuenta\s+que|corrige|actualiza|en\s+realidad|no,\s)/i.test(trimmed);
  if (isQuestionOnly) {
    return { isCorrection: false, statement: '', topicHint: '' };
  }

  const correctionPatterns = [
    /\b(recuerda\s+que|aprende\s+que|ten\s+en\s+cuenta\s+que|para\s+tu\s+conocimiento|guarda\s+que|anota\s+que)\b/i,
    /\b(te\s+corrijo|corrige\s+eso|est[aá]s\s+equivocado|no\s+es\s+cierto|en\s+realidad|el\s+dato\s+correcto\s+es|actualmente\s+el\s+.*?\s+es)\b/i,
    /^\s*(no[,;:]\s+|falso[,;:]\s+|error[,;:]\s+)/i,
  ];

  const matched = correctionPatterns.some((re) => re.test(trimmed));
  if (!matched) {
    return { isCorrection: false, statement: '', topicHint: '' };
  }

  const stripped = trimmed
    .replace(/^(recuerda\s+que|aprende\s+que|ten\s+en\s+cuenta\s+que|para\s+tu\s+conocimiento|guarda\s+que|anota\s+que|te\s+corrijo[,:]?|en\s+realidad[,:]?|no[,;:]\s*)\s*/i, '')
    .trim();
  const cleanedStatement = stripped
    ? stripped.charAt(0).toUpperCase() + stripped.slice(1)
    : '';

  const words = cleanedStatement
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !CACHE_STOPWORDS.has(w));

  const topicHint = words.slice(0, 4).join('_') || 'user_fact';

  return {
    isCorrection: cleanedStatement.length >= 8,
    statement: cleanedStatement,
    topicHint,
  };
}

/**
 * Contrato 3 — Fórmula determinista de calibración de confianza.
 */
export function calculateConfidence(input: ConfidenceInput): number {
  if (input.sourceType === 'user_correction') {
    if (input.disputed) {
      return 0.40;
    }
    const corrCount = input.corroborationCount ?? 0;
    if (corrCount >= 1) {
      const basePromo = input.webConfidence && input.webConfidence > 0 ? input.webConfidence : 0.85;
      return clamp01(Math.min(0.90, Math.max(0.80, basePromo)));
    }
    // Piso duro 0.55, techo duro 0.65 (valor inicial 0.60)
    return 0.60;
  }

  const domains = input.domains ?? [];
  const authorityScore =
    domains.length > 0
      ? domains.reduce((acc, d) => acc + getDomainAuthorityWeight(d), 0) / domains.length
      : 0.45;

  const independentCount = input.independentSourceCount ?? new Set(domains.map(extractDomain)).size;
  const independentScore = Math.min(1, independentCount / 3);

  const now = Date.now();
  const timestamps = (input.publishedTimestamps ?? []).filter((t) => Number.isFinite(t) && t > 0);
  const volatility = input.volatility ?? 'durable';
  let freshnessScore = 0.65;
  if (timestamps.length > 0) {
    const newest = Math.max(...timestamps);
    const ageHours = Math.max(0, (now - newest) / (1000 * 60 * 60));
    if (volatility === 'market_price') {
      freshnessScore = ageHours <= 1 ? 1.0 : ageHours <= 6 ? 0.75 : 0.35;
    } else if (volatility === 'sports_event' || volatility === 'breaking_news') {
      freshnessScore = ageHours <= 12 ? 1.0 : ageHours <= 36 ? 0.82 : ageHours <= 72 ? 0.55 : 0.30;
    } else {
      freshnessScore = ageHours <= 24 * 30 ? 1.0 : ageHours <= 24 * 180 ? 0.82 : 0.60;
    }
  }

  const hasSummariesRatio = clamp01(input.hasSummariesRatio ?? 0.5);
  const hasExcerptsRatio = clamp01(input.hasExcerptsRatio ?? 0);
  const extractQuality = clamp01(hasSummariesRatio * 0.55 + hasExcerptsRatio * 0.45);
  const consensusSignal = clamp01(input.alignedClaimsRatio ?? 0.75);

  const base =
    0.30 * authorityScore +
    0.25 * independentScore +
    0.20 * freshnessScore +
    0.15 * extractQuality +
    0.10 * consensusSignal;

  const contradictions = input.contradictions ?? [];
  let weightedPenalty = 0;
  let highAuthorityContradictions = 0;

  for (const c of contradictions) {
    const weight = Math.max(
      getDomainAuthorityWeight(c.sourceA),
      getDomainAuthorityWeight(c.sourceB)
    );
    weightedPenalty += 0.18 * weight;
    if (weight >= 0.75) {
      highAuthorityContradictions += 1;
    }
  }

  const rawConfidence = clamp01(base - Math.min(0.55, weightedPenalty));
  if (highAuthorityContradictions >= 2) {
    return clamp01(Math.min(rawConfidence, 0.40));
  }
  return rawConfidence;
}

export function deriveConfidenceLabel(
  confidence: number,
  sourceType: KnowledgeSourceType | 'mixed',
  disputed = false
): { label: string; tier: 'high' | 'medium' | 'low' | 'disputed' } {
  if (disputed) {
    return { label: `En disputa · ${Math.round(confidence * 100)}%`, tier: 'disputed' };
  }
  if (sourceType === 'user_correction' && confidence < 0.75) {
    return { label: `Según tu corrección · Media`, tier: 'medium' };
  }
  if (sourceType === 'user_correction' && confidence >= 0.75) {
    return { label: `Verificado + Corrección · Alta`, tier: 'high' };
  }
  if (confidence >= 0.75) {
    return { label: `Verificado · Alta`, tier: 'high' };
  }
  if (confidence >= 0.45) {
    return { label: `Contrastado · Media`, tier: 'medium' };
  }
  return { label: `Incertidumbre · Baja`, tier: 'low' };
}

/**
 * Contrato 8 — Pre-triage determinista antes de gastar cuota de Groq Judge (1,000 RPD globales).
 */
export function deterministicPreTriage(
  items: SearchEvidenceItem[],
  prompt: string
): PreTriageResult {
  const independentDomains = Array.from(
    new Set(items.map((item) => extractDomain(item.uri)).filter((d) => d !== 'unknown'))
  );

  if (items.length === 0) {
    return {
      needsLlmJudge: false,
      suspectedConflict: false,
      reason: 'Sin resultados externos para evaluar',
      independentDomains,
      alignedClaimsRatio: 0,
      deterministicContradictions: [],
    };
  }

  // Detectar posible divergencia numérica/temporal o de entidades en titulares/resúmenes
  const vsPairs = new Set<string>();
  const scorePairs = new Set<string>();
  const versionTokens = new Set<string>();
  let negationSignalCount = 0;

  for (const item of items.slice(0, 6)) {
    const combined = `${item.title} ${item.description} ${item.excerpt || ''}`.toLowerCase();
    const vsMatch = combined.match(/\b([a-záéíóúñ]{3,14})\s+vs\.?\s+([a-záéíóúñ]{3,14})\b/i);
    if (vsMatch) {
      vsPairs.add([vsMatch[1], vsMatch[2]].sort().join('_vs_'));
    }
    const scoreMatch = combined.match(/\b(\d{1,2})\s*[-–]\s*(\d{1,2})\b/);
    if (scoreMatch) {
      scorePairs.add(`${scoreMatch[1]}-${scoreMatch[2]}`);
    }
    const verMatches = combined.match(/\b(claude|gpt|gemini|llama|fable|mythos|opus|sonnet)\s*[a-z]*\s*\d+(?:\.\d+)?\b/gi);
    if (verMatches) {
      for (const vm of verMatches) {
        versionTokens.add(vm.replace(/\s+/g, ' ').trim());
      }
    }
    if (/\b(desmiente|falso|rumor|no\s+se\s+reincorpor[oó]|contradice|aplazado|suspendido|cancelado)\b/i.test(combined)) {
      negationSignalCount += 1;
    }
  }

  const suspectedConflict =
    vsPairs.size > 1 ||
    scorePairs.size > 1 ||
    (negationSignalCount >= 1 && items.length >= 2) ||
    (versionTokens.size >= 3 && /\b(m[aá]s\s+potente|m[aá]s\s+fuerte|mejor|actual)\b/i.test(prompt));

  const deterministicContradictions: ContradictionItem[] = [];
  if (scorePairs.size > 1 && items.length >= 2) {
    const [first, second] = items;
    deterministicContradictions.push({
      claimA: first.title.slice(0, 120),
      sourceA: extractDomain(first.uri),
      claimB: second.title.slice(0, 120),
      sourceB: extractDomain(second.uri),
      resolution: 'Marcadores o cifras divergentes entre fuentes recientes.',
    });
  } else if (suspectedConflict && items.length >= 2) {
    const [first, second] = items;
    deterministicContradictions.push({
      claimA: first.title.slice(0, 120),
      sourceA: extractDomain(first.uri),
      claimB: second.title.slice(0, 120),
      sourceB: extractDomain(second.uri),
      resolution: 'Posible desacuerdo o desmentido detectado entre las fuentes consultadas.',
    });
  }

  const needsLlmJudge =
    suspectedConflict ||
    (independentDomains.length >= 2 &&
      /\b(m[aá]s\s+potente|m[aá]s\s+fuerte|mejor|ceo|jefe|presidente|juega|gan[oó]|marcador|reincorpor[oó]|renunci[oó]|verdad|cierto)\b/i.test(
        prompt
      ));

  return {
    needsLlmJudge,
    suspectedConflict,
    reason: suspectedConflict
      ? 'Posible divergencia detectada en pre-triage determinista'
      : needsLlmJudge
      ? 'Consulta fáctica multi-fuente elegible para verificación'
      : 'Consenso simple suficiente sin invocar LLM Judge',
    independentDomains,
    alignedClaimsRatio: suspectedConflict ? 0.45 : independentDomains.length >= 2 ? 0.85 : 0.65,
    deterministicContradictions,
  };
}

function canonicalizeUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const trackingParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid'];
    for (const key of trackingParams) {
      u.searchParams.delete(key);
    }
    return `${u.origin}${u.pathname}${u.search}`.toLowerCase();
  } catch {
    return rawUrl.toLowerCase();
  }
}

function titleJaccard(a: string, b: string): number {
  const tokA = new Set(a.toLowerCase().split(/\W+/).filter((w) => w.length > 2));
  const tokB = new Set(b.toLowerCase().split(/\W+/).filter((w) => w.length > 2));
  if (tokA.size === 0 || tokB.size === 0) return 0;
  let inter = 0;
  for (const t of tokA) {
    if (tokB.has(t)) inter += 1;
  }
  const union = tokA.size + tokB.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Contrato 9 — Merge + Re-Rank + Regla de Descarte (+0.10).
 */
export function mergeAndRerankResults(
  pass1: SearchEvidenceItem[],
  pass2: SearchEvidenceItem[],
  queryTokens: string[]
): SearchEvidenceItem[] {
  const merged: SearchEvidenceItem[] = [];
  const seenUrls = new Set<string>();

  for (const item of [...pass1, ...pass2]) {
    const canon = canonicalizeUrl(item.uri);
    if (seenUrls.has(canon)) continue;
    const duplicateTitle = merged.some((existing) => titleJaccard(existing.title, item.title) >= 0.85);
    if (duplicateTitle) continue;
    seenUrls.add(canon);
    merged.push({
      ...item,
      domain: item.domain || extractDomain(item.uri),
      authorityWeight: item.authorityWeight ?? getDomainAuthorityWeight(item.uri),
    });
  }

  const normQuery = queryTokens.map((t) => t.toLowerCase()).filter(Boolean);
  const now = Date.now();

  const scoreItem = (item: SearchEvidenceItem): number => {
    const authority = item.authorityWeight ?? getDomainAuthorityWeight(item.uri);
    const text = `${item.title} ${item.description} ${item.excerpt || ''}`.toLowerCase();
    const matchedTokens = normQuery.filter((t) => text.includes(t)).length;
    const queryCoverage = normQuery.length > 0 ? matchedTokens / normQuery.length : 0.5;
    const ageHours = item.timestamp > 0 ? Math.max(0, (now - item.timestamp) / (1000 * 60 * 60)) : 72;
    const freshness = ageHours <= 24 ? 1.0 : ageHours <= 72 ? 0.75 : 0.45;
    const hasExcerpt = item.excerpt ? 1.0 : item.description ? 0.55 : 0.1;
    return 0.40 * authority + 0.30 * queryCoverage + 0.20 * freshness + 0.10 * hasExcerpt;
  };

  return merged.sort((a, b) => scoreItem(b) - scoreItem(a));
}

export function shouldAdoptSecondPass(initialConfidence: number, mergedConfidence: number): boolean {
  const delta = Math.round((mergedConfidence - initialConfidence) * 1000) / 1000;
  return delta >= 0.10;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function float32ToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function bufferToFloat32(buf: Uint8Array | Buffer): Float32Array {
  const copy = new Uint8Array(buf);
  return new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4));
}

export const CONFIDENCE_UI_ROLLOUT_PCT = 100;

export function shouldShowConfidenceUi(_userId?: string): boolean {
  return CONFIDENCE_UI_ROLLOUT_PCT >= 100;
}

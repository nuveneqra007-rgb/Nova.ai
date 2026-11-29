import type { GroundingSource } from './router.ts';

export interface LiveWebContext {
  contextBlock: string;
  sources: GroundingSource[];
}

const STOP_WORDS = new Set([
  'nova',
  'hola',
  'oye',
  'sabes',
  'que',
  'qué',
  'cual',
  'cuál',
  'cuales',
  'cuáles',
  'quien',
  'quién',
  'como',
  'cómo',
  'donde',
  'dónde',
  'cuando',
  'cuándo',
  'por',
  'para',
  'con',
  'sin',
  'sobre',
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
  'mas',
  'más',
  'muy',
  'ahora',
  'mismo',
  'hoy',
  'este',
  'esta',
  'dime',
  'explica',
  'favor',
  'nueva',
  'mente',
  'nuevamente',
  'actualmente',
  'what',
  'which',
  'who',
  'the',
  'is',
  'are',
  'right',
  'now',
  'please',
  'tell',
]);

const TYPO_NORMALIZATION: Array<[RegExp, string]> = [
  [/\bagulas\b/gi, 'aguilas'],
  [/\bcibaenas\b/gi, 'cibaeñas'],
  [/\b(\d{1,2})\s+e\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/gi, '$1 $2'],
  [/\bdeclaude\b/gi, 'de claude'],
  [/\brepublica\b/gi, 'república'],
];

const ES_TO_EN_TERMS: Record<string, string> = {
  modelo: 'model',
  modelos: 'models',
  fuerte: 'strongest latest',
  potente: 'most powerful latest',
  mejor: 'best latest',
  mejores: 'best latest',
  ultimo: 'latest',
  último: 'latest',
  ultimos: 'latest',
  últimos: 'latest',
  avances: 'breakthroughs',
  novedades: 'news updates',
  noticias: 'news',
  ia: 'AI',
  ai: 'AI',
  jefe: 'CEO',
  director: 'CEO',
  presidente: 'president',
  empresa: 'company',
  compania: 'company',
  compañía: 'company',
  reincorporo: 'returned CEO',
  reincorporó: 'returned CEO',
  volvio: 'returned',
  volvió: 'returned',
  renuncio: 'resigned',
  renunció: 'resigned',
  lanzamiento: 'launch release',
  lanzo: 'released',
  lanzó: 'released',
  nuevo: 'new',
  reciente: 'recent',
  recientes: 'recent',
  claude: 'Claude Anthropic',
  juega: 'game schedule vs',
  partido: 'game match',
  noviembre: 'November',
};

const TIMEZONE_TO_COUNTRY: Record<string, string> = {
  'America/Santo_Domingo': 'DO',
  'America/Mexico_City': 'MX',
  'America/Monterrey': 'MX',
  'America/Bogota': 'CO',
  'America/Lima': 'PE',
  'America/Santiago': 'CL',
  'America/Argentina/Buenos_Aires': 'AR',
  'America/Caracas': 'VE',
  'Europe/Madrid': 'ES',
  'America/Puerto_Rico': 'PR',
};

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizePromptText(prompt: string): string {
  let out = prompt;
  for (const [re, replacement] of TYPO_NORMALIZATION) {
    out = out.replace(re, replacement);
  }
  return out;
}

function buildQueries(prompt: string): { esQuery: string; enQuery: string } {
  const normalized = normalizePromptText(prompt);
  const tokens = normalized
    .replace(/[¿?¡!.,;:()"']/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 0 && (w.length > 1 || /^\d$/.test(w)) && !STOP_WORDS.has(w.toLowerCase()));

  const baseTokens = tokens.length > 0 ? tokens.slice(0, 9) : [normalized.slice(0, 60).trim()];
  const hasYear = baseTokens.some((t) => /^202[5-7]$/.test(t));
  const currentYear = String(new Date().getUTCFullYear());

  const esQuery = hasYear ? baseTokens.join(' ') : `${baseTokens.join(' ')} ${currentYear}`;

  const enTokens = new Set<string>();
  for (const tok of baseTokens) {
    const mapped = ES_TO_EN_TERMS[tok.toLowerCase()];
    if (mapped) {
      for (const m of mapped.split(' ')) enTokens.add(m);
    } else {
      enTokens.add(tok);
    }
  }
  if (!hasYear) enTokens.add(currentYear);
  const enQuery = Array.from(enTokens).slice(0, 10).join(' ');

  return { esQuery, enQuery };
}

interface NewsItem {
  title: string;
  uri: string;
  description: string;
  pubDate: string;
  timestamp: number;
  isDirectPublisher: boolean;
  excerpt?: string;
}

function formatShortDate(ts: number, fallback: string): string {
  if (!Number.isFinite(ts) || ts <= 0) return fallback || 'Reciente';
  return new Date(ts).toISOString().slice(0, 10);
}

function extractBingTargetUrl(rawLink: string): { uri: string; isDirect: boolean } {
  try {
    const parsed = new URL(rawLink);
    const embedded = parsed.searchParams.get('url');
    if (embedded && /^https?:\/\//i.test(embedded)) {
      return { uri: embedded, isDirect: true };
    }
  } catch {
    // Ignore parse error
  }
  return { uri: rawLink, isDirect: false };
}

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('172.16.') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchGoogleNewsRss(
  query: string,
  lang: 'es' | 'en',
  countryCode: string,
  signal?: AbortSignal
): Promise<NewsItem[]> {
  const hl = lang === 'es' ? 'es-419' : 'en-US';
  const gl = lang === 'es' ? countryCode : 'US';
  const ceid = lang === 'es' ? `${countryCode}:es-419` : 'US:en';
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${hl}&gl=${gl}&ceid=${ceid}`;

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) return [];
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), 2800);

  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NovaAI/2.0)' },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const items: NewsItem[] = [];
    const itemMatches = xml.matchAll(/<item>([\s\S]*?)<\/item>/g);
    for (const m of itemMatches) {
      const block = m[1] || '';
      const title = decodeHtmlEntities(block.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '');
      const uri = decodeHtmlEntities(block.match(/<link>([\s\S]*?)<\/link>/)?.[1] || '');
      const pubDate = decodeHtmlEntities(block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '');
      const parsedTs = pubDate ? Date.parse(pubDate) : 0;
      if (title && /^https?:\/\//i.test(uri)) {
        items.push({
          title,
          uri,
          description: '',
          pubDate,
          timestamp: Number.isFinite(parsedTs) ? parsedTs : 0,
          isDirectPublisher: false,
        });
      }
      if (items.length >= 6) break;
    }
    return items;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}

async function fetchBingNewsRss(
  query: string,
  mkt: 'es-ES' | 'en-US',
  signal?: AbortSignal
): Promise<NewsItem[]> {
  const url = `https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss&mkt=${mkt}`;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) return [];
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), 2800);

  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NovaAI/2.0)' },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const items: NewsItem[] = [];
    const itemMatches = xml.matchAll(/<item>([\s\S]*?)<\/item>/g);
    for (const m of itemMatches) {
      const block = m[1] || '';
      const title = decodeHtmlEntities(block.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '');
      const rawLink = decodeHtmlEntities(block.match(/<link>([\s\S]*?)<\/link>/)?.[1] || '');
      const description = decodeHtmlEntities(
        block.match(/<description>([\s\S]*?)<\/description>/)?.[1] || ''
      );
      const pubDate = decodeHtmlEntities(block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '');
      const parsedTs = pubDate ? Date.parse(pubDate) : 0;
      const { uri, isDirect } = extractBingTargetUrl(rawLink);
      if (title && isSafeExternalUrl(uri)) {
        items.push({
          title,
          uri,
          description: description.slice(0, 260),
          pubDate,
          timestamp: Number.isFinite(parsedTs) ? parsedTs : 0,
          isDirectPublisher: isDirect,
        });
      }
      if (items.length >= 6) break;
    }
    return items;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}

async function fetchArticleExcerpt(url: string, signal?: AbortSignal): Promise<string> {
  if (!isSafeExternalUrl(url)) return '';
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) return '';
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), 2000);

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; NovaAI/2.0)',
        Accept: 'text/html,application/xhtml+xml',
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) return '';
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) return '';

    const html = (await res.text()).slice(0, 120_000);
    const cleanedHtml = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<(nav|header|footer|aside)[\s\S]*?<\/\1>/gi, ' ');

    const paragraphs: string[] = [];
    const pMatches = cleanedHtml.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi);
    for (const pm of pMatches) {
      const text = decodeHtmlEntities(pm[1] || '');
      if (
        text.length >= 50 &&
        !/cookies|pol[ií]tica de privacidad|suscr[ií]bete|inicia sesi[oó]n|all rights reserved/i.test(text)
      ) {
        paragraphs.push(text);
      }
      if (paragraphs.join(' ').length >= 420) break;
    }
    return paragraphs.join(' ').slice(0, 420).trim();
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}

export async function fetchLiveWebContext(
  prompt: string,
  options: { timezone?: string; signal?: AbortSignal } = {}
): Promise<LiveWebContext | null> {
  const { timezone = 'UTC', signal } = options;
  const { esQuery, enQuery } = buildQueries(prompt);
  if (!esQuery && !enQuery) return null;

  const countryCode = TIMEZONE_TO_COUNTRY[timezone] || 'US';

  const [bingEs, bingEn, googleEn, googleEs] = await Promise.all([
    fetchBingNewsRss(esQuery, 'es-ES', signal),
    fetchBingNewsRss(enQuery, 'en-US', signal),
    fetchGoogleNewsRss(enQuery, 'en', countryCode, signal),
    fetchGoogleNewsRss(esQuery, 'es', countryCode, signal),
  ]);

  const deduped: NewsItem[] = [];
  const seenTitles = new Set<string>();
  for (const item of [...bingEs, ...bingEn, ...googleEs, ...googleEn]) {
    const norm = item.title.toLowerCase().slice(0, 64);
    if (seenTitles.has(norm)) continue;
    seenTitles.add(norm);
    deduped.push(item);
  }

  if (deduped.length === 0) return null;

  // Priorizar artículos con fecha más reciente y descripción útil
  deduped.sort((a, b) => b.timestamp - a.timestamp);
  const topCandidates = deduped.slice(0, 7);

  // Leer fragmentos reales de los 2 mejores enlaces directos de medios (en paralelo, máx. 2s)
  const directToFetch = topCandidates
    .filter((item) => item.isDirectPublisher)
    .slice(0, 2);

  if (directToFetch.length > 0) {
    await Promise.all(
      directToFetch.map(async (item) => {
        const excerpt = await fetchArticleExcerpt(item.uri, signal);
        if (excerpt) {
          item.excerpt = excerpt;
        }
      })
    );
  }

  const lines = topCandidates.map((item, idx) => {
    const dateLabel = formatShortDate(item.timestamp, item.pubDate);
    const parts = [`${idx + 1}. [${dateLabel}] ${item.title}`];
    if (item.description) {
      parts.push(`Resumen: ${item.description}`);
    }
    if (item.excerpt) {
      parts.push(`Extracto del artículo: ${item.excerpt}`);
    }
    return parts.join(' — ');
  });

  // Preferir enlaces directos en las fuentes mostradas
  const sortedSources = [...topCandidates].sort(
    (a, b) => Number(b.isDirectPublisher) - Number(a.isDirectPublisher)
  );

  return {
    contextBlock: `\n\nINVESTIGACIÓN WEB EN VIVO (resultados ordenados del más reciente al anterior, con resúmenes y fragmentos reales):\n${lines.join('\n')}`,
    sources: sortedSources.slice(0, 5).map((item) => ({
      title: item.title.slice(0, 80),
      uri: item.uri,
    })),
  };
}

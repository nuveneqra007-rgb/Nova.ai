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
  presidente: 'CEO',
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
};

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

function buildQueries(prompt: string): { esQuery: string; enQuery: string } {
  const tokens = prompt
    .replace(/[¿?¡!.,;:()"']/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w.toLowerCase()));

  const baseTokens = tokens.length > 0 ? tokens.slice(0, 8) : [prompt.slice(0, 60).trim()];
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
  pubDate: string;
  timestamp: number;
}

function formatShortDate(ts: number, fallback: string): string {
  if (!Number.isFinite(ts) || ts <= 0) return fallback || 'Reciente';
  return new Date(ts).toISOString().slice(0, 10);
}

async function fetchGoogleNewsRss(
  query: string,
  lang: 'es' | 'en',
  signal?: AbortSignal
): Promise<NewsItem[]> {
  const hl = lang === 'es' ? 'es-419' : 'en-US';
  const gl = 'US';
  const ceid = lang === 'es' ? 'US:es-419' : 'US:en';
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${hl}&gl=${gl}&ceid=${ceid}`;

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) return [];
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), 3200);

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
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
      const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/);
      const dateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
      const title = decodeXmlEntities(titleMatch?.[1] || '');
      const uri = decodeXmlEntities(linkMatch?.[1] || '');
      const pubDate = decodeXmlEntities(dateMatch?.[1] || '');
      const parsedTs = pubDate ? Date.parse(pubDate) : 0;
      if (title && /^https?:\/\//i.test(uri)) {
        items.push({
          title,
          uri,
          pubDate,
          timestamp: Number.isFinite(parsedTs) ? parsedTs : 0,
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

export async function fetchLiveWebContext(
  prompt: string,
  signal?: AbortSignal
): Promise<LiveWebContext | null> {
  const { esQuery, enQuery } = buildQueries(prompt);
  if (!esQuery && !enQuery) return null;

  const [enItems, esItems] = await Promise.all([
    fetchGoogleNewsRss(enQuery, 'en', signal),
    fetchGoogleNewsRss(esQuery, 'es', signal),
  ]);

  const deduped: NewsItem[] = [];
  const seenTitles = new Set<string>();
  for (const item of [...enItems, ...esItems]) {
    const norm = item.title.toLowerCase();
    if (seenTitles.has(norm)) continue;
    seenTitles.add(norm);
    deduped.push(item);
  }

  if (deduped.length === 0) return null;

  // Ordenar por fecha de publicación más reciente primero
  deduped.sort((a, b) => b.timestamp - a.timestamp);
  const freshest = deduped.slice(0, 7);

  const lines = freshest.map(
    (item, idx) => `${idx + 1}. [${formatShortDate(item.timestamp, item.pubDate)}] ${item.title}`
  );

  return {
    contextBlock: `\n\nINVESTIGACIÓN WEB EN VIVO (resultados ordenados del más reciente al anterior):\n${lines.join('\n')}`,
    sources: freshest.slice(0, 5).map((item) => ({
      title: item.title.slice(0, 80),
      uri: item.uri,
    })),
  };
}

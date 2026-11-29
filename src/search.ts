import type { GroundingSource } from './router.ts';

export interface LiveWebContext {
  contextBlock: string;
  sources: GroundingSource[];
}

const STOP_WORDS = new Set([
  'nova',
  'ai',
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
  'what',
  'which',
  'who',
  'the',
  'is',
  'are',
  'latest',
  'right',
  'now',
]);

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

function buildSearchQuery(prompt: string): string {
  const cleaned = prompt
    .replace(/[¿?¡!.,;:()"']/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w.toLowerCase()));

  if (cleaned.length === 0) {
    return prompt.slice(0, 80).trim();
  }
  return cleaned.slice(0, 8).join(' ');
}

interface NewsItem {
  title: string;
  uri: string;
  pubDate: string;
}

async function fetchGoogleNewsRss(query: string, lang: 'es' | 'en', signal?: AbortSignal): Promise<NewsItem[]> {
  const hl = lang === 'es' ? 'es-419' : 'en-US';
  const gl = lang === 'es' ? 'US' : 'US';
  const ceid = lang === 'es' ? 'US:es-419' : 'US:en';
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${hl}&gl=${gl}&ceid=${ceid}`;

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) return [];
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), 3000);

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
      if (title && /^https?:\/\//i.test(uri)) {
        items.push({ title, uri, pubDate });
      }
      if (items.length >= 5) break;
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
  const query = buildSearchQuery(prompt);
  if (!query) return null;

  // Consultar Google News RSS en inglés y español en paralelo para máxima cobertura global y reciente
  const [enItems, esItems] = await Promise.all([
    fetchGoogleNewsRss(query, 'en', signal),
    fetchGoogleNewsRss(query, 'es', signal),
  ]);

  const combined: NewsItem[] = [];
  const seenTitles = new Set<string>();
  for (const item of [...esItems, ...enItems]) {
    const norm = item.title.toLowerCase();
    if (seenTitles.has(norm)) continue;
    seenTitles.add(norm);
    combined.push(item);
    if (combined.length >= 6) break;
  }

  if (combined.length === 0) return null;

  const lines = combined.map(
    (item, idx) => `${idx + 1}. [${item.pubDate || 'Reciente'}] ${item.title}`
  );

  return {
    contextBlock: `\n\nCONTEXTO WEB EN VIVO (titulares verificados a fecha actual):\n${lines.join('\n')}`,
    sources: combined.slice(0, 5).map((item) => ({
      title: item.title.slice(0, 80),
      uri: item.uri,
    })),
  };
}

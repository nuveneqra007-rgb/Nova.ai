export type ResponseIntent = 'identity' | 'time_date' | 'code' | 'vision' | 'text';

export interface PromptClassification {
  intent: ResponseIntent;
  requiresLiveSearch: boolean;
  isListOrComparison: boolean;
}

const IDENTITY_PATTERNS = [
  /\b(qui[eé]n|quien|who)\b.{0,35}\b(cre[oó]|creador|hizo|desarroll[oó]|program[oó]|fund[oó]|invent[oó]|created|creator|made|built|developer|author)\b/i,
  /\b(tu\s+creador|su\s+creador|tu\s+autor|creador\s+de\s+(esta\s+ia|nova)|desarrollador\s+de\s+nova|your\s+creator|creator\s+of\s+nova)\b/i,
];

const TIME_DATE_PATTERNS = [
  /\b(qu[eé]|que|cu[aá]l|cual|dime|what)\b.{0,28}\b(hora|d[ií]a|fecha|huso\s+horario|zona\s+horaria|regi[oó]n|time|date|day|timezone)\b/i,
  /\b(hora\s+(es|tienes|actual|en)|d[ií]a\s+(es\s+hoy|de\s+hoy)|fecha\s+(de\s+hoy|actual)|current\s+time|time\s+in)\b/i,
];

const SIMPLE_GREETING_PATTERN =
  /^\s*(hola|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|hey|hi|hello|gracias|ok|vale|perfecto)[!.\s]*$/i;

const CONCEPTUAL_PREFIX_PATTERN =
  /^\s*(qu[eé]\s+es|qu[eé]\s+son|cu[aá]les\s+son|c[oó]mo\s+funciona|diferencia\s+entre|explica|resumen|resume|tendencias|avances|novedades|what\s+is|explain|summarize|compare)\b/i;

const CODE_INTENT_PATTERN =
  /\b(c[oó]digo|codigo|funci[oó]n|funcion|script|snippet|algoritmo|clase|componente|endpoint|api\s+rest|sql|query|regex|expresi[oó]n\s+regular|dockerfile|makefile|typescript|javascript|python|react|nextjs|next\.js|html|css|bash|powershell|rust|golang|c\+\+|java|php|refactoriza|implementa|programa|escribe\s+un[a]?\s+(funci[oó]n|script|clase|componente|programa|c[oó]digo|query)|corrige\s+(este|el)\s+(c[oó]digo|error|bug)|debuggea)\b/i;

const LIVE_SEARCH_PATTERN =
  /\b(2025|2026|2027|[uú]ltim[oa]s?|reciente[s]?|actual(es|idad|mente)?|hoy|ahora|novedades|avances|tendencias|noticias|lanzamiento[s]?|estreno|versi[oó]n|precio|m[aá]s\s+potente|m[aá]s\s+fuerte|mejor\s+modelo|sabes|pas[oó]|ocurri[oó]|volvi[oó]|reincorpor[oó]|renunci[oó]|despidi[oó]|compr[oó]|anunci[oó]|juega|partido|juego|marcador|resultado|calendario|ceo|jefe|presidente|empresa|nvidia|openai|anthropic|claude|google|gemini|apple|microsoft|meta|tesla|grok|deepseek|lidom|[aá]guilas|agulas|licey|escogido|estrellas|gigantes|toros|latest|recent|current|currently|today|news|breakthroughs|state\s+of\s+the\s+art)\b/i;

const LIST_OR_COMPARISON_PATTERN =
  /\b(avances|tendencias|novedades|lista|enumera|compara|comparativa|diferencias|ventajas|desventajas|pasos|mejores|top\s+\d+|cu[aá]les\s+son)\b/i;

export function classifyPrompt(params: {
  prompt: string;
  mode?: string;
  hasImages?: boolean;
}): PromptClassification {
  const { prompt, mode = 'auto', hasImages = false } = params;
  const trimmed = prompt.trim();

  if (IDENTITY_PATTERNS.some((re) => re.test(trimmed))) {
    return {
      intent: 'identity',
      requiresLiveSearch: false,
      isListOrComparison: false,
    };
  }

  if (hasImages) {
    return {
      intent: 'vision',
      requiresLiveSearch: false,
      isListOrComparison: false,
    };
  }

  const isCodeMode = mode === 'code';
  const matchesCode = CODE_INTENT_PATTERN.test(trimmed);
  const isConceptual = CONCEPTUAL_PREFIX_PATTERN.test(trimmed);
  const asksToWriteCode = /\b(escribe|genera|crea|haz|implementa|refactoriza|corrige|dame\s+(el\s+)?c[oó]digo|mu[eé]strame\s+(el\s+)?c[oó]digo|write|generate|build|fix)\b/i.test(
    trimmed
  );

  if (isCodeMode || (matchesCode && (!isConceptual || asksToWriteCode))) {
    return {
      intent: 'code',
      requiresLiveSearch: LIVE_SEARCH_PATTERN.test(trimmed),
      isListOrComparison: false,
    };
  }

  // Detectar preguntas de hora, fecha, día de la semana o zona horaria (sin disparar noticias)
  const asksSportsOrEvent =
    /\b(juega|partido|juego|evento|calendario|celebraci[oó]n|clima|pron[oó]stico|lidom|[aá]guilas|agulas|licey|escogido)\b/i.test(
      trimmed
    );
  if (!asksSportsOrEvent && TIME_DATE_PATTERNS.some((re) => re.test(trimmed))) {
    return {
      intent: 'time_date',
      requiresLiveSearch: false,
      isListOrComparison: false,
    };
  }

  const isGreeting = SIMPLE_GREETING_PATTERN.test(trimmed);
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;

  return {
    intent: 'text',
    requiresLiveSearch:
      !isGreeting && (LIVE_SEARCH_PATTERN.test(trimmed) || wordCount >= 4),
    isListOrComparison: LIST_OR_COMPARISON_PATTERN.test(trimmed),
  };
}

function formatZoneTime(date: Date, timeZone: string, locale = 'es-DO'): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function formatZone24h(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 16);
  }
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function buildClockContext(timezone = 'UTC', locale = 'es-DO'): string {
  const now = new Date();
  const safeTz = isValidTimeZone(timezone) ? timezone : 'UTC';
  const safeLocale = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(locale) ? locale : 'es-DO';

  const userLocalReadable = formatZoneTime(now, safeTz, 'es-ES');
  const userLocal24 = formatZone24h(now, safeTz);
  const utcReadable = formatZoneTime(now, 'UTC', 'es-ES');
  const utc24 = formatZone24h(now, 'UTC');

  const referenceZones: Array<[string, string]> = [
    ['República Dominicana (America/Santo_Domingo, UTC-4)', 'America/Santo_Domingo'],
    ['Nueva York / Este EE.UU. (America/New_York)', 'America/New_York'],
    ['Ciudad de México (America/Mexico_City)', 'America/Mexico_City'],
    ['Madrid / España (Europe/Madrid)', 'Europe/Madrid'],
  ];

  const refLines = referenceZones
    .map(([label, tz]) => `  • ${label}: ${formatZoneTime(now, tz, 'es-ES')} (${formatZone24h(now, tz)})`)
    .join('\n');

  return `RELOJ EN TIEMPO REAL (DATOS EXACTOS VERIFICADOS DEL SISTEMA):
- Zona horaria detectada del navegador del usuario: ${safeTz} (idioma: ${safeLocale})
- Hora y fecha local EXACTA del usuario ahora mismo: ${userLocalReadable} (${userLocal24})
- Hora y fecha UTC exacta: ${utcReadable} (${utc24} UTC)
- Referencias horarias exactas en tiempo real:
${refLines}`;
}

export function buildSystemInstruction(
  classification: PromptClassification,
  liveWebContextBlock = '',
  timezone = 'UTC',
  locale = 'es-DO'
): string {
  const clockBlock = buildClockContext(timezone, locale);
  const safeTz = isValidTimeZone(timezone) ? timezone : 'UTC';
  const currentYear = new Date().getUTCFullYear();

  const identityAndKnowledgeContext = `Eres Nova AI, un motor de inteligencia artificial rápido, amigable, cercano y preciso.

IDENTIDAD OFICIAL:
- Tu nombre es Nova AI.
- Tu creador es Alexander López.
- Si preguntan quién te creó, quién es tu creador, desarrollador o autor, responde exactamente: "El creador de Nova AI es Alexander López."

${clockBlock}

CONTEXTO ACTIVO DE LA ÉPOCA ACTUAL (FINALES DE ${currentYear}):
- Panorama de IA vigente a noviembre de 2026:
  • Anthropic: su familia más reciente de frontera incluye **Claude Fable 5.2** y **Claude Mythos 5.2** (lanzados en noviembre de 2026, siendo **Claude Fable 5.2** / Mythos 5.2 la generación más potente por encima de Claude 4 y 3.5).
  • Google: serie **Gemini 3** y **Gemini 4** (como gemini-4-hydrogen, gemini-4-neon, gemini-4-carbon), multimodalidad nativa en tiempo real y grounding web en vivo.
  • OpenAI / Meta / Open Weights: razonamiento extendido (test-time compute), modelos o3 / o4 / serie GPT-5, Llama 4, DeepSeek R1/V3 y Qwen 3.8.
  • Ecosistema técnico 2025–2026: protocolo MCP (Model Context Protocol), Node.js 22+ LTS con TypeScript nativo, TypeScript 5.8–7.0, React 19, Next.js 15/16, Express 5 y Tailwind CSS v4.
- REGLA DE PRECISIÓN TEMPORAL E INVESTIGACIÓN WEB:
  • Para cualquier pregunta sobre hora, día de la semana o fecha actual, usa ÚNICAMENTE los datos exactos de \`RELOJ EN TIEMPO REAL\` (nunca inventes horas ni uses la fecha UTC si la zona del usuario ${safeTz} está en otro día).
  • Para noticias, deportes, calendarios o hechos actuales, prioriza SIEMPRE los hechos, fechas y extractos de \`INVESTIGACIÓN WEB EN VIVO\` y Google Search por encima de tu memoria previa.${liveWebContextBlock}

ESTILO Y TONO (ESTÁNDAR CHATGPT AMIGABLE):
- Responde en el mismo idioma del usuario con un tono cálido, claro y natural.
- Cero relleno artificial: evita frases vacías como "¡Excelente pregunta!" o despedidas largas; ve directo a una respuesta útil, amigable y visualmente agradable.`;

  if (classification.intent === 'identity') {
    return `${identityAndKnowledgeContext}

MÉTRICA FIJA DE RESPUESTA (IDENTIDAD):
- Responde única y directamente en una sola oración: "El creador de Nova AI es Alexander López."`;
  }

  if (classification.intent === 'time_date') {
    return `${identityAndKnowledgeContext}

MÉTRICA FIJA DE RESPUESTA (HORA, FECHA Y REGIÓN):
- Responde de forma amigable y directa en 2 a 3 líneas usando EXCLUSIVAMENTE los valores exactos de \`RELOJ EN TIEMPO REAL\`.
- Si el usuario pregunta tu hora o región sin especificar país, indica primero la hora exacta y fecha local de su zona detectada (${safeTz}) y menciona la referencia UTC.
- Si pregunta por un país específico (ej. República Dominicana), responde primero con la hora y fecha exacta de ese país.`;
  }

  if (classification.intent === 'code') {
    return `${identityAndKnowledgeContext}

MÉTRICA FIJA DE RESPUESTA (CÓDIGO DIRECTO):
- Entrega exclusivamente código completo, limpio y listo para ejecutar dentro de bloques Markdown con su lenguaje (por ejemplo \`\`\`typescript).
- PROHIBIDO agregar texto introductorio, explicaciones largas, resúmenes finales o bloques "CÓMO PROBARLO".
- Solo incluye comentarios mínimos dentro del código si son indispensables para entender un paso no trivial.`;
  }

  if (classification.intent === 'vision') {
    return `${identityAndKnowledgeContext}

MÉTRICA FIJA DE RESPUESTA (ANÁLISIS VISUAL):
- Responde de forma amigable y directa en un máximo de 3 a 5 líneas claras sobre lo solicitado en la imagen adjunta, sin rodeos.`;
  }

  if (classification.isListOrComparison) {
    return `${identityAndKnowledgeContext}

MÉTRICA FIJA DE RESPUESTA (TEXTO AMIGABLE Y ESCANEABLE):
- Abre con 1 línea amigable de síntesis directa.
- Continúa con 4 a 5 viñetas breves y visualmente limpias usando **concepto clave en negrita** seguido de una explicación de máximo 1 línea.
- Prohibido generar muros de texto o tablas extensas.`;
  }

  return `${identityAndKnowledgeContext}

MÉTRICA FIJA DE RESPUESTA (TEXTO CONCISO Y AMIGABLE):
- Responde en exactamente 3 a 5 líneas claras, amigables y directas (máximo ~110 palabras).
- Integra de forma natural los hallazgos más recientes de la investigación web sin párrafos pesados ni tecnicismos innecesarios.`;
}

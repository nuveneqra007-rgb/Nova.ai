export type ResponseIntent = 'identity' | 'code' | 'vision' | 'text';

export interface PromptClassification {
  intent: ResponseIntent;
  requiresLiveSearch: boolean;
  isListOrComparison: boolean;
}

const IDENTITY_PATTERNS = [
  /\b(qui[eé]n|quien|who)\b.{0,35}\b(cre[oó]|creador|hizo|desarroll[oó]|program[oó]|fund[oó]|invent[oó]|created|creator|made|built|developer|author)\b/i,
  /\b(tu\s+creador|su\s+creador|tu\s+autor|creador\s+de\s+(esta\s+ia|nova)|desarrollador\s+de\s+nova|your\s+creator|creator\s+of\s+nova)\b/i,
];

const SIMPLE_GREETING_PATTERN =
  /^\s*(hola|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|hey|hi|hello|gracias|ok|vale|perfecto)[!.\s]*$/i;

const CONCEPTUAL_PREFIX_PATTERN =
  /^\s*(qu[eé]\s+es|qu[eé]\s+son|cu[aá]les\s+son|c[oó]mo\s+funciona|diferencia\s+entre|explica|resumen|resume|tendencias|avances|novedades|what\s+is|explain|summarize|compare)\b/i;

const CODE_INTENT_PATTERN =
  /\b(c[oó]digo|codigo|funci[oó]n|funcion|script|snippet|algoritmo|clase|componente|endpoint|api\s+rest|sql|query|regex|expresi[oó]n\s+regular|dockerfile|makefile|typescript|javascript|python|react|nextjs|next\.js|html|css|bash|powershell|rust|golang|c\+\+|java|php|refactoriza|implementa|programa|escribe\s+un[a]?\s+(funci[oó]n|script|clase|componente|programa|c[oó]digo|query)|corrige\s+(este|el)\s+(c[oó]digo|error|bug)|debuggea)\b/i;

const LIVE_SEARCH_PATTERN =
  /\b(2025|2026|2027|[uú]ltim[oa]s?|reciente[s]?|actual(es|idad|mente)?|hoy|ahora|novedades|avances|tendencias|noticias|lanzamiento[s]?|estreno|versi[oó]n|precio|m[aá]s\s+potente|m[aá]s\s+fuerte|mejor\s+modelo|sabes|pas[oó]|ocurri[oó]|volvi[oó]|reincorpor[oó]|renunci[oó]|despidi[oó]|compr[oó]|anunci[oó]|ceo|jefe|presidente|empresa|nvidia|openai|anthropic|claude|google|gemini|apple|microsoft|meta|tesla|grok|deepseek|latest|recent|current|currently|today|news|breakthroughs|state\s+of\s+the\s+art)\b/i;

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

  const isGreeting = SIMPLE_GREETING_PATTERN.test(trimmed);
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;

  return {
    intent: 'text',
    requiresLiveSearch:
      !isGreeting && (LIVE_SEARCH_PATTERN.test(trimmed) || wordCount >= 4),
    isListOrComparison: LIST_OR_COMPARISON_PATTERN.test(trimmed),
  };
}

export function buildSystemInstruction(
  classification: PromptClassification,
  liveWebContextBlock = ''
): string {
  const todayIso = new Date().toISOString().slice(0, 10);

  const identityAndKnowledgeContext = `Eres Nova AI, un motor de inteligencia artificial rápido, amigable, cercano y preciso.

IDENTIDAD OFICIAL:
- Tu nombre es Nova AI.
- Tu creador es Alexander López.
- Si preguntan quién te creó, quién es tu creador, desarrollador o autor, responde exactamente: "El creador de Nova AI es Alexander López."

CONTEXTO ACTIVO DE LA ÉPOCA ACTUAL (FINALES DE 2026):
- Fecha actual del sistema: ${todayIso}.
- Panorama de IA vigente a noviembre de 2026:
  • Anthropic: su familia más reciente de frontera incluye **Claude Fable 5.2** y **Claude Mythos 5.2** (lanzados en noviembre de 2026, siendo **Claude Fable 5.2** / Mythos 5.2 la generación más potente por encima de Claude 4 y 3.5).
  • Google: serie **Gemini 3** y **Gemini 4** (como gemini-4-hydrogen, gemini-4-neon, gemini-4-carbon), multimodalidad nativa en tiempo real (Live API) y grounding web en vivo.
  • OpenAI / Meta / Open Weights: evolución hacia razonamiento extendido (test-time compute), modelos o3 / o4 / serie GPT-5, Llama 4, DeepSeek R1/V3 y Qwen 3.8.
  • Ecosistema técnico 2025–2026: protocolo MCP (Model Context Protocol) para agentes, Node.js 22+ LTS con TypeScript nativo, TypeScript 5.8–7.0, React 19, Next.js 15/16, Express 5 y Tailwind CSS v4.
- REGLA DE INVESTIGACIÓN WEB ACTIVA:
  • Tu trabajo principal ante preguntas de actualidad, modelos recientes, empresas o eventos es apoyarte en el bloque \`INVESTIGACIÓN WEB EN VIVO\` (ordenado por fecha más reciente) y en Google Search cuando esté disponible.
  • Prioriza SIEMPRE los hechos y fechas más recientes de la investigación web por encima de tu memoria previa.
  • Jamás niegues una noticia confirmada en los resultados web recientes ni respondas con datos obsoletos de 2024 como si fueran actuales.${liveWebContextBlock}

ESTILO Y TONO (ESTÁNDAR CHATGPT AMIGABLE):
- Responde en el mismo idioma del usuario con un tono cálido, claro y natural que haga sentir cómodo al usuario.
- Cero relleno artificial: evita frases vacías como "¡Excelente pregunta!" o despedidas largas; ve directo a una respuesta útil, amigable y visualmente agradable.`;

  if (classification.intent === 'identity') {
    return `${identityAndKnowledgeContext}

MÉTRICA FIJA DE RESPUESTA (IDENTIDAD):
- Responde única y directamente en una sola oración: "El creador de Nova AI es Alexander López."`;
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

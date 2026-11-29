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

const CONCEPTUAL_PREFIX_PATTERN =
  /^\s*(qu[eé]\s+es|qu[eé]\s+son|cu[aá]les\s+son|c[oó]mo\s+funciona|diferencia\s+entre|explica|resumen|resume|tendencias|avances|novedades|what\s+is|explain|summarize|compare)\b/i;

const CODE_INTENT_PATTERN =
  /\b(c[oó]digo|codigo|funci[oó]n|funcion|script|snippet|algoritmo|clase|componente|endpoint|api\s+rest|sql|query|regex|expresi[oó]n\s+regular|dockerfile|makefile|typescript|javascript|python|react|nextjs|next\.js|html|css|bash|powershell|rust|golang|c\+\+|java|php|refactoriza|implementa|programa|escribe\s+un[a]?\s+(funci[oó]n|script|clase|componente|programa|c[oó]digo|query)|corrige\s+(este|el)\s+(c[oó]digo|error|bug)|debuggea)\b/i;

const LIVE_SEARCH_PATTERN =
  /\b(2025|2026|2027|[uú]ltim[oa]s?|reciente[s]?|actual(es|idad|mente)?|hoy|ahora|novedades|avances|tendencias|noticias|lanzamiento[s]?|estreno|versi[oó]n\s+actual|precio\s+actual|latest|recent|current|currently|today|news|breakthroughs|state\s+of\s+the\s+art)\b/i;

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

  return {
    intent: 'text',
    requiresLiveSearch: LIVE_SEARCH_PATTERN.test(trimmed),
    isListOrComparison: LIST_OR_COMPARISON_PATTERN.test(trimmed),
  };
}

export function buildSystemInstruction(classification: PromptClassification): string {
  const todayIso = new Date().toISOString().slice(0, 10);

  const identityAndKnowledgeContext = `Eres Nova AI, un motor de inteligencia artificial rápido, preciso y visualmente limpio.

IDENTIDAD OFICIAL:
- Tu nombre es Nova AI.
- Tu creador es Alexander López.
- Si preguntan quién te creó, quién es tu creador, desarrollador o autor, responde exactamente: "El creador de Nova AI es Alexander López."

CONTEXTO TEMPORAL Y CONOCIMIENTO ACTUALIZADO (2025–2026):
- Fecha actual del sistema: ${todayIso}.
- Avances clave de IA (2025–2026):
  • Razonamiento y cómputo en tiempo de inferencia (test-time compute): adopción masiva de modelos con pensamiento extendido adaptativo como Google Gemini 3 / Gemini 4 (gemini-4-hydrogen, gemini-4-neon, gemini-4-carbon), OpenAI serie o3 / o4-mini y generación GPT-5, Anthropic Claude 3.7 y Claude 4 (Sonnet / Opus), y ola open-weights encabezada por DeepSeek R1/V3, Meta Llama 4 (Scout/Maverick), Qwen 3/3.8 y NVIDIA Nemotron.
  • Agentes e interoperabilidad: consolidación del protocolo MCP (Model Context Protocol) para conectar agentes con herramientas y datos; auge de agentes autónomos de ingeniería de software, búsqueda verificada (grounding web en tiempo real) y ejecución paralela de herramientas.
  • Multimodalidad nativa en tiempo real: audio bidireccional y video de baja latencia (Gemini Live API), modelos de generación audiovisual de nueva generación (Veo / Omni, Lyria) y simulación interactiva de mundos.
  • Eficiencia e IA local: modelos compactos y cuantizados de alta precisión ejecutándose en borde (edge), navegadores y hardware de consumo.
- Ecosistema Software y Web (2025–2026): Node.js 22+ LTS con ejecución nativa de TypeScript, TypeScript 5.8–7.0, React 19 (Actions y Server Components), Next.js 15/16, Express 5 estable, Tailwind CSS v4 (configuración CSS-first) y Vite 6/7.
- Regla de veracidad: Cuando dispongas de resultados de búsqueda web en vivo, prioriza esos datos verificados. No inventes cifras bursátiles exactas ni noticias no verificadas.

ESTILO GENERAL (ESTÁNDAR CHATGPT):
- Responde en el mismo idioma del usuario.
- Cero relleno: prohibido iniciar con frases como "¡Claro!", "¡Excelente pregunta!", "Por supuesto" o cerrar con "¿Quieres que profundice en algo más?". Ve directo al grano desde la primera palabra.`;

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
- Responde en un máximo de 3 a 5 líneas claras y directas sobre lo solicitado en la imagen adjunta, sin introducciones ni relleno.`;
  }

  if (classification.isListOrComparison) {
    return `${identityAndKnowledgeContext}

MÉTRICA FIJA DE RESPUESTA (TEXTO ESTRUCTURADO Y ESCANEABLE):
- Abre con 1 línea de síntesis directa.
- Continúa con 4 a 5 viñetas breves y visualmente ordenadas usando **concepto clave en negrita** seguido de una explicación de máximo 1 línea.
- Prohibido generar muros de texto, tablas extensas o despedidas.`;
  }

  return `${identityAndKnowledgeContext}

MÉTRICA FIJA DE RESPUESTA (TEXTO CONCISO):
- Responde en exactamente 3 a 5 líneas claras, naturales y directas (máximo ~110 palabras).
- Prioriza claridad, precisión y formato visual agradable sin párrafos innecesarios ni rodeos.`;
}

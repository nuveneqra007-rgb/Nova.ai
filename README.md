# ✦ Nova AI — Multi-Provider Intelligence & Adaptive RAG Engine

> **Plataforma web de inteligencia artificial resiliente con enrutamiento multi-proveedor en tiempo real, persistencia distribuida en Turso (libSQL), arquitectura BYOK de costo $0, memoria semántica RAG y análisis multimodal.**

[![Demo en Producción](https://img.shields.io/badge/Live%20Demo-Render-46E3B7.svg?style=flat&logo=render&logoColor=black)](https://nova-ai-xxk6.onrender.com/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0-339933.svg?style=flat&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6.svg?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Express](https://img.shields.io/badge/Express-5.3-000000.svg?style=flat&logo=express&logoColor=white)](https://expressjs.com)
[![Turso](https://img.shields.io/badge/Database-Turso%20libSQL-4FF8D2.svg?style=flat&logo=turso&logoColor=black)](https://turso.tech)
[![Google Gemini](https://img.shields.io/badge/Gemini-3.8%20Flash%20%2F%203.1%20Lite-4285F4.svg?style=flat&logo=googlegemini&logoColor=white)](https://ai.google.dev)
[![Groq](https://img.shields.io/badge/Groq-Inference%20%26%20Judge-F55036.svg?style=flat)](https://groq.com)
[![OpenRouter](https://img.shields.io/badge/OpenRouter-Free%20Router-6366F1.svg?style=flat)](https://openrouter.ai)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## 🎯 Descripción del Proyecto

**Nova AI** es una plataforma web Full-Stack diseñada bajo principios de ingeniería de producción para resolver los tres puntos críticos de las aplicaciones LLM modernas: **disponibilidad ante fallos de cuota (429/503)**, **alucinaciones sin verificación web** y **dependencia económica de API keys centralizadas**.

En lugar de acoplarse a un único modelo o proveedor, Nova AI actúa como un **plano de control inteligente** que:
- Enruta tráfico en tiempo real mediante **Server-Sent Events (SSE)** con conmutación automática (*failover*) transparente y auditoría visible (**Proof of Routing**).
- Aplica una **capa crítica de verificación web y memoria evolutiva (RAG)** respaldada por embeddings vectoriales (`768d`), búsqueda léxica `FTS5` y un juez LLM secundario.
- Soporta **análisis multimodal de imágenes** (hasta 5 MB en Base64) con política dedicada de reintentos exponenciales y fallback entre modelos de visión de Google.
- Permite operación **100% gratuita (BYOK)** desde el navegador del usuario o con claves del servidor persistente (Render / Koyeb).

🌐 **Instancia en producción:** [https://nova-ai-xxk6.onrender.com/](https://nova-ai-xxk6.onrender.com/)

---

## 🏗️ Arquitectura del Sistema

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                   FRONTEND SPA (Obsidian Precision UI)                     │
│  Marked + DOMPurify (XSS Fail-Closed) + Highlight.js + BYOK LocalStorage   │
└───────────────────────────────┬────────────────────────────────────────────┘
                                │ HTTPS + Headers (x-gemini-key, x-groq-key,
                                │ x-openrouter-key) + HttpOnly Cookie nova_sid
                                ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                   EXPRESS 5 API GATEWAY (server.ts)                        │
│  CORS Whitelist · Rate Limiting · Payload Guard (24 MB / 5 MB img) · BYOK  │
└───────────────────────────────┬────────────────────────────────────────────┘
                                │
        ┌───────────────────────┴────────────────────────┐
        │                                                │
        ▼                                                ▼
┌───────────────────────────────┐        ┌───────────────────────────────────┐
│   ADAPTIVE RAG & VERIFICATION │        │     MULTI-PROVIDER ROUTER         │
│   (src/critical, search,      │        │         (src/router.ts)           │
│    judge, embeddings)         │        │                                   │
│                               │        │  [Texto / Código]                 │
│ 1. Detección de correcciones  │        │   OpenRouter (:free)              │
│ 2. Vector 768d + FTS5 Prefilt │───────►│     └─► Gemini 3.8 / 3.1 Lite     │
│ 3. Búsqueda Web (Tavily/DDG)  │        │           └─► Groq (gpt-oss-120b) │
│ 4. Pre-Triage + LLM Judge     │        │                                   │
│ 5. Async Distillation Worker  │        │  [Visión Multimodal]              │
└───────────────┬───────────────┘        │   gemini-3.8-flash                │
                │                        │     └─ 2 retries (1s, 2s)         │
                │                        │     └─► gemini-3.1-flash-lite     │
                └────────────┬───────────┴───────────────┬───────────────────┘
                             │                           │ Post-SSE Persist
                             ▼                           ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                      TURSO CLOUD (libSQL / SQLite Edge)                    │
│  chat_sessions · chat_messages · knowledge_entries · knowledge_fts (FTS5)  │
│  verification_cache · usage_budgets · turn_evaluations · _migrations       │
└────────────────────────────────────────────────────────────────────────────┘
```

### 1. Persistencia Distribuida en Turso (`@libsql/client`)
- **Fuente única de verdad en la nube:** Toda la arquitectura migró de SQLite local y dependencias externas hacia **Turso (libSQL)** con ejecución totalmente asíncrona (`src/db.ts`, `src/memory.ts`, `src/knowledge.ts`).
- **Aislamiento criptográfico de sesiones (`nova_sid`):** Cada usuario recibe una cookie `HttpOnly` firmada mediante HMAC-SHA256 (`SESSION_SECRET`) que protege el acceso a `chat_sessions`, `chat_messages` y memoria aprendida sin requerir registro previo.
- **Índices y migraciones idempotentes:** El esquema aplica índices compuestos (`idx_chat_sessions_user_updated`, `idx_chat_messages_user_session`, `idx_chat_messages_composite`, `idx_knowledge_scope_user`) y soporte de fallback automático a `:memory:` cuando se ejecuta en entornos locales sin credenciales Turso.
- **Integridad de streaming:** Los turnos conversacionales se almacenan en Turso inmediatamente después de cerrar exitosamente el stream SSE, evitando escrituras parciales o inconsistentes.

### 2. Arquitectura BYOK (*Bring Your Own Key*) — Costo $0
- **Almacenamiento exclusivo en cliente:** El panel de **Ajustes** guarda `GEMINI_API_KEY`, `GROQ_API_KEY` y `OPENROUTER_API_KEY` únicamente en `localStorage` del navegador.
- **Inyección por petición HTTP:** El wrapper `apiFetch()` adjunta las credenciales en los headers `x-gemini-key`, `x-groq-key` y `x-openrouter-key`.
- **Resolución en memoria (`byokMiddleware`):** El backend prioriza los headers del request y utiliza `process.env` como respaldo (`const key = req.headers['x-...'] || process.env....`).
- **Zero-Leak Guarantee:** Las claves nunca se persisten en Turso, nunca aparecen en telemetría ni en logs, y cualquier traza de error pasa por `redactSecretTokens()` antes de emitirse.

### 3. RAG Evolutivo y Capa Crítica de Verificación
- **Memoria semántica híbrida (`768d` + `FTS5`):** `src/embeddings.ts` vectoriza hechos en 768 dimensiones mediante Google Embeddings y realiza búsqueda por similitud coseno en `src/knowledge.ts`. Al superar el umbral operativo (`2,000` entradas), activa automáticamente pre-filtrado léxico con **SQLite FTS5** manteniendo tiempos de respuesta constantes.
- **Deduplicación semántica transaccional:** Hechos con similitud `>= 0.90` sustituyen (*supersede*) versiones obsoletas; similitudes `>= 0.96` corroboran e incrementan confianza y `corroboration_count`.
- **Investigación web y defensa contra prompt injection:** `src/search.ts` y `src/critical.ts` sanitizan fragmentos web no confiables, detectan contradicciones entre fuentes mediante autoridad de dominio, disparan una segunda pasada acotada cuando la confianza cae `< 0.55` y delegan casos ambiguos al **LLM Judge** (`src/judge.ts`).
- **Resolución de disputas y destilación asíncrona:** Si una corrección del usuario entra en conflicto con fuentes de alta autoridad, se marca como `disputed` (`0.40` de confianza) para resolución explícita en UI; al cerrar el stream SSE, un worker en segundo plano destila nuevos hechos verificados sin bloquear al usuario.

### 4. Resiliencia Multimodal, Tono Adaptativo y DX
- **Pipeline de Visión Resiliente:** Cuando el payload incluye imágenes (hasta 3 adjuntos en Base64, máximo **5 MB** cada uno), el enrutador omite OpenRouter y Groq y fuerza Google AI Studio iniciando con **`gemini-3.8-flash`**. Ante fallos transitorios (`503`, `429` o `timeout`), ejecuta **2 reintentos automáticos con backoff de `1s` y `2s`** antes de conmutar automáticamente a **`gemini-3.1-flash-lite`**. Si el proveedor persiste saturado, la UI intercepta cualquier error o JSON crudo y muestra un mensaje amigable.
- **Adaptabilidad natural de tono (`src/context.ts`):** El *System Prompt* prioriza el tono, registro o personaje solicitado directamente en lenguaje natural por el usuario manteniendo precisión técnica.
- **Renderizado seguro de Markdown y código:** `Marked` + `DOMPurify` (sanitización *fail-closed*) combinados con **Highlight.js (`github-dark`)** vía CDN con verificación SRI y botón **`Copiar código`** en cada bloque.

---

## 🛠️ Stack Tecnológico

| Capa | Tecnología | Propósito |
|---|---|---|
| **Runtime** | Node.js `>= 22.0` (ESM nativo) | Ejecución persistente de baja latencia |
| **Backend** | Express `5.3` + TypeScript `7.0` | API REST, middleware BYOK, SSE Streaming y cookies HMAC |
| **Base de Datos** | Turso (`@libsql/client` `0.18`) | Persistencia en la nube, FTS5, caché, presupuestos y métricas |
| **Proveedores IA** | `@google/genai`, `groq-sdk`, OpenRouter REST | Inferencia multi-modelo, embeddings `768d`, visión y LLM Judge |
| **Búsqueda Web** | Tavily API + DuckDuckGo / Google Search Grounding | Evidencia web en tiempo real y verificación cruzada |
| **Frontend** | Vanilla HTML5 / CSS3 (*Obsidian Precision*) / JS ES2022 | SPA ligera sin build step de bundler ni overhead |
| **Markdown & Código** | `marked` + `DOMPurify` + `Highlight.js` (`github-dark`) | Renderizado seguro XSS-free y coloreado de sintaxis |
| **Testing** | `node:test` + `tsx` + Playwright | Pruebas unitarias deterministas y verificación E2E en Chromium |

---

## 🚀 Despliegue Local y Puesta en Marcha

### Requisitos previos
- **Node.js 22+** (`node -v`)
- **npm**
- *(Opcional para persistencia remota)* **[Turso CLI](https://docs.turso.tech/cli/installation)**

### 1. Clonar e instalar dependencias
```bash
git clone https://github.com/nuveneqra007-rgb/Nova.ai.git
cd Nova.ai
npm install
```

### 2. Configurar Turso en la nube (opcional en desarrollo local)
Si no configuras `TURSO_DATABASE_URL`, Nova AI arranca automáticamente en modo `:memory:` para desarrollo rápido. Para habilitar persistencia real en Turso:

```bash
# 1. Autenticarse y crear base de datos
turso auth login
turso db create nova-ai-prod

# 2. Obtener URL y token de acceso
turso db show nova-ai-prod --url
turso db tokens create nova-ai-prod
```

### 3. Configurar variables de entorno
```bash
cp .env.example .env
```

Edita `.env` según tu entorno:

| Variable | Requerida | Descripción |
|---|---|---|
| `TURSO_DATABASE_URL` | Producción | URL `libsql://...` de tu base de datos en Turso |
| `TURSO_AUTH_TOKEN` | Producción | Token de autenticación de Turso |
| `SESSION_SECRET` | Recomendada | Secreto aleatorio para firmar cookies `nova_sid` (HMAC-SHA256) |
| `GEMINI_API_KEY` | Opcional (BYOK) | Clave de Google AI Studio (visión, embeddings y chat) |
| `GROQ_API_KEY` | Opcional (BYOK) | Clave de Groq (fallback ultra-rápido y LLM Judge) |
| `OPENROUTER_API_KEY` | Opcional (BYOK) | Clave de OpenRouter (canal primario de texto/código `:free`) |
| `TAVILY_API_KEY` | Opcional | Mejora la precisión del pipeline de búsqueda web |
| `ALLOWED_ORIGINS` | Opcional | Lista separada por comas de orígenes CORS adicionales |
| `PORT` | Opcional | Puerto HTTP del servidor (por defecto `3000`, host `0.0.0.0`) |

> **Nota:** Si dejas vacías las API keys en `.env`, los usuarios pueden ingresar sus propias claves en **Ajustes (BYOK)** directamente desde la interfaz web.

### 4. Inicializar esquema en Turso y verificar tests
```bash
# Aplicar tablas, triggers FTS5 e índices en Turso remoto
npm run db:init

# Ejecutar suite de pruebas unitarias (capa crítica, FTS5, RAG y enrutamiento)
npm run test:critical
```

### 5. Ejecutar en desarrollo o producción
```bash
# Desarrollo con hot-reload TypeScript
npm run dev

# Build de producción (tsc --noEmit + sincronización de assets estáticos)
npm run build
npm start
```
Abre **`http://localhost:3000`** en tu navegador.

### Despliegue en Producción (Render / Koyeb)
- **Build Command:** `npm install && npm run build`
- **Start Command:** `npm start`
- **Node Version:** `>= 22`
- El servidor escucha automáticamente en `0.0.0.0:${PORT || 3000}` sin límites de timeout de 10s, manteniendo streams SSE de larga duración.

---

## 📁 Estructura del Proyecto

```text
Nova.ai/
├── api/
│   └── index.ts                # Adaptador heredado de entrada API
├── frontend/                   # Código fuente del cliente SPA
│   ├── css/styles.css          # Sistema de diseño Obsidian Precision + Highlight.js
│   ├── js/app.js               # Controlador SSE, BYOK, multimodalidad y UI de memoria
│   ├── index.html              # Shell HTML con CDN SRI (Marked, DOMPurify, Highlight.js)
│   └── favicon.*               # Identidad visual e íconos
├── public/                     # Assets compilados/sincronizados para producción (`npm run build`)
├── scripts/
│   └── init-turso.ts           # Script de inicialización de esquema e índices en Turso
├── src/
│   ├── context.ts              # Clasificador de intención, zona horaria y tono adaptativo
│   ├── critical.ts             # Calibración de confianza, pre-triage y anti-injection
│   ├── critical.test.ts        # Tests unitarios de la capa crítica
│   ├── db.ts                   # Cliente libSQL/Turso y migraciones del esquema
│   ├── embeddings.ts           # Generación de vectores 768d con BYOK
│   ├── judge.ts                # Evaluación LLM Judge para consenso y contradicciones
│   ├── knowledge.ts            # Store RAG híbrido (Vector + FTS5 + presupuestos + disputas)
│   ├── knowledge.test.ts       # Tests unitarios de RAG, Turso y fallback multimodal
│   ├── memory.ts               # Persistencia de sesiones y mensajes por usuario
│   ├── router.ts               # Orquestador multi-proveedor, SSE y retries con backoff
│   ├── search.ts               # Búsqueda web en vivo y formateo de evidencia
│   └── telemetry.ts            # Métricas de latencia, distribución y failovers
├── server.ts                   # Servidor Express 5, middleware BYOK, CORS y API /api/*
├── .env.example                # Plantilla de variables de entorno
├── tsconfig.json               # Configuración estricta TypeScript ESM
└── package.json                # Scripts, engines (>=22) y dependencias
```

---

## 🤝 ¡Pruébalo, Rómpelo o Contribuye!

¿Quieres probar una arquitectura multi-agente en producción sin gastar un centavo en infraestructura?

1. **Pruébalo en vivo:** Entra a [**Nova AI en Render**](https://nova-ai-xxk6.onrender.com/), abre **Ajustes (BYOK)** en la barra lateral, pega tus claves gratuitas de Gemini / Groq / OpenRouter y analiza imágenes, snippets de código o consultas web verificadas en tiempo real.
2. **Haz Fork y ⭐ Star:** Si esta arquitectura te sirve como base para tu portafolio o tus proyectos de IA, deja una **estrella en GitHub** y haz fork del repositorio para experimentar tus propias reglas de enrutamiento.
3. **Pull Requests bienvenidos:** ¿Quieres añadir soporte para nuevos proveedores, exportadores de conversaciones o métricas avanzadas? Abre un *Issue* o envía un *PR*.

---

## 👨‍💻 Autor

Desarrollado por **Alexander López** ([@nuveneqra007-rgb](https://github.com/nuveneqra007-rgb))
*Full-Stack Software Engineer · República Dominicana* 🇩🇴

// ==============================================================================
// NOVA AI — CLIENT CONTROLLER, STREAMING SSE & SESSION WORKSPACE
// ==============================================================================

const $ = (id) => document.getElementById(id);

// Core DOM
const sidebar = $('sidebar');
const drawerBackdrop = $('drawer-backdrop');
const menuToggleBtn = $('menu-toggle-btn');
const sidebarCloseBtn = $('sidebar-close-btn');
const newChatBtn = $('new-chat-btn');
const sessionSearchInput = $('session-search');
const historyList = $('history-list');
const activeSessionTitle = $('active-session-title');
const clearHistoryBtn = $('clear-history-btn');
const deleteActiveChatBtn = $('delete-active-chat-btn');

const messagesContainer = $('messages-container');
const messagesWrapper = $('messages-wrapper');
const welcomeHero = $('welcome-hero');
const chatTextarea = $('chat-textarea');
const sendBtn = $('send-btn');
const modeSelector = $('mode-selector');
const attachBtn = $('attach-btn');
const fileInput = $('file-input');
const imagePreviews = $('image-previews');
const dockNotice = $('dock-notice');

// Topbar & Telemetry Drawer DOM
const statusGemini = $('status-gemini');
const statusGroq = $('status-groq');
const statusOpenRouter = $('status-openrouter');
const telemetryToggleBtn = $('telemetry-toggle-btn');
const telemetryCloseBtn = $('telemetry-close-btn');
const telemetryDrawer = $('telemetry-drawer');

const healthGemini = $('health-gemini');
const healthGroq = $('health-groq');
const healthOpenRouter = $('health-openrouter');

const barGemini = $('bar-gemini');
const barGroq = $('bar-groq');
const barRouter = $('bar-router');
const txtGemini = $('txt-gemini');
const txtGroq = $('txt-groq');
const txtRouter = $('txt-router');
const metricRequests = $('metric-requests');
const metricFailovers = $('metric-failovers');
const metricLatGemini = $('metric-lat-gemini');
const metricLatGroq = $('metric-lat-groq');
const eventFeed = $('event-feed');

// ── Deleted Sessions Tombstone Manager (Persistencia en LocalStorage) ────────
const DELETED_SESSIONS_KEY = 'nova_deleted_sessions';
const BYOK_STORAGE_KEY = 'nova_byok_keys';
const SAFE_SESSION_ID_REGEX = /^chat_[a-zA-Z0-9_-]{4,64}$/;

// Application State
let isStreaming = false;
let activeStreamController = null;
let attachedImages = [];
let sessionsCache = [];
let activeSessionId = getOrCreateSessionId();
let noticeTimer = null;

function loadByokKeys() {
  try {
    const raw = localStorage.getItem(BYOK_STORAGE_KEY);
    if (!raw) return { geminiKey: '', groqKey: '', openrouterKey: '' };
    const parsed = JSON.parse(raw);
    return {
      geminiKey: typeof parsed?.geminiKey === 'string' ? parsed.geminiKey.trim() : '',
      groqKey: typeof parsed?.groqKey === 'string' ? parsed.groqKey.trim() : '',
      openrouterKey: typeof parsed?.openrouterKey === 'string' ? parsed.openrouterKey.trim() : '',
    };
  } catch {
    return { geminiKey: '', groqKey: '', openrouterKey: '' };
  }
}

function saveByokKeys(keys) {
  const normalized = {
    geminiKey: typeof keys?.geminiKey === 'string' ? keys.geminiKey.trim() : '',
    groqKey: typeof keys?.groqKey === 'string' ? keys.groqKey.trim() : '',
    openrouterKey: typeof keys?.openrouterKey === 'string' ? keys.openrouterKey.trim() : '',
  };
  try {
    if (!normalized.geminiKey && !normalized.groqKey && !normalized.openrouterKey) {
      localStorage.removeItem(BYOK_STORAGE_KEY);
    } else {
      localStorage.setItem(BYOK_STORAGE_KEY, JSON.stringify(normalized));
    }
  } catch {
    showDockNotice('No se pudieron guardar las claves en el almacenamiento local.');
  }
  return normalized;
}

function clearByokKeys() {
  try {
    localStorage.removeItem(BYOK_STORAGE_KEY);
  } catch {}
}

function getByokHeaders() {
  const keys = loadByokKeys();
  const headers = {};
  if (keys.geminiKey) headers['x-gemini-key'] = keys.geminiKey;
  if (keys.groqKey) headers['x-groq-key'] = keys.groqKey;
  if (keys.openrouterKey) headers['x-openrouter-key'] = keys.openrouterKey;
  return headers;
}

function apiFetch(url, options = {}) {
  const mergedHeaders = {
    ...getByokHeaders(),
    ...(options.headers || {}),
  };
  return fetch(url, {
    ...options,
    headers: mergedHeaders,
  });
}

function getDeletedSessionIds() {
  try {
    const raw = localStorage.getItem(DELETED_SESSIONS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((id) => typeof id === 'string' && SAFE_SESSION_ID_REGEX.test(id)));
  } catch {
    return new Set();
  }
}

function markSessionDeleted(sid) {
  if (!sid || !SAFE_SESSION_ID_REGEX.test(sid)) return;
  const set = getDeletedSessionIds();
  set.add(sid);
  try {
    const arr = Array.from(set).slice(-200);
    localStorage.setItem(DELETED_SESSIONS_KEY, JSON.stringify(arr));
  } catch {}
}

function isSessionDeleted(sid) {
  if (!sid) return false;
  return getDeletedSessionIds().has(sid);
}

function generateSessionId() {
  const rand = typeof crypto !== 'undefined' && crypto.getRandomValues
    ? Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')
    : Math.random().toString(36).slice(2, 10);
  return `chat_${rand}`;
}

function getOrCreateSessionId() {
  let sid = localStorage.getItem('nova_active_chat_id') || localStorage.getItem('nova_session_id');
  if (!sid || !SAFE_SESSION_ID_REGEX.test(sid) || isSessionDeleted(sid)) {
    sid = generateSessionId();
    localStorage.setItem('nova_active_chat_id', sid);
  }
  return sid;
}

function setActiveSession(sid, titleText = 'Nueva consulta') {
  activeSessionId = sid;
  localStorage.setItem('nova_active_chat_id', sid);
  localStorage.setItem('nova_session_title', titleText);
  activeSessionTitle.textContent = titleText;
  renderSessionList();
}

// ── Inline Non-Blocking Dock Notice ──────────────────────────────────────────
function showDockNotice(msg) {
  if (!msg) return;
  dockNotice.textContent = msg;
  dockNotice.hidden = false;
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    dockNotice.hidden = true;
    dockNotice.textContent = '';
  }, 5000);
}

// ── Drawer & Sidebar Controls ────────────────────────────────────────────────
function syncBackdrop() {
  const isSidebarOpen = sidebar.classList.contains('open');
  const isTelemetryOpen = telemetryDrawer.classList.contains('open');
  if (isSidebarOpen || isTelemetryOpen) {
    drawerBackdrop.classList.add('visible');
  } else {
    drawerBackdrop.classList.remove('visible');
  }
}

function setTelemetryOpen(open) {
  telemetryDrawer.classList.toggle('open', open);
  telemetryDrawer.setAttribute('aria-hidden', String(!open));
  telemetryToggleBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    fetchTelemetry();
    fetchHealth();
  }
  syncBackdrop();
}

function setSidebarOpen(open) {
  sidebar.classList.toggle('open', open);
  syncBackdrop();
}

telemetryToggleBtn.addEventListener('click', () => {
  const next = !telemetryDrawer.classList.contains('open');
  setTelemetryOpen(next);
});

telemetryCloseBtn.addEventListener('click', () => setTelemetryOpen(false));
menuToggleBtn.addEventListener('click', () => setSidebarOpen(true));
sidebarCloseBtn.addEventListener('click', () => setSidebarOpen(false));

drawerBackdrop.addEventListener('click', () => {
  setSidebarOpen(false);
  setTelemetryOpen(false);
});

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (window.innerWidth <= 768) setSidebarOpen(true);
    sessionSearchInput.focus();
  } else if (e.key === 'Escape') {
    if (typeof settingsModalBackdrop !== 'undefined' && settingsModalBackdrop && !settingsModalBackdrop.hidden) {
      closeSettingsModal();
      return;
    }
    if (knowledgeModalBackdrop && !knowledgeModalBackdrop.hidden) {
      closeKnowledgeModal();
      return;
    }
    if (telemetryDrawer.classList.contains('open')) setTelemetryOpen(false);
    if (sidebar.classList.contains('open')) setSidebarOpen(false);
  }
});

// ── Textarea Autoexpand & Input Handling ─────────────────────────────────────
function updateSendButtonState() {
  const hasText = Boolean(chatTextarea.value.trim());
  const hasImages = attachedImages.length > 0;
  sendBtn.disabled = (!hasText && !hasImages) || isStreaming;
}

chatTextarea.addEventListener('input', () => {
  chatTextarea.style.height = 'auto';
  chatTextarea.style.height = Math.min(chatTextarea.scrollHeight, 160) + 'px';
  updateSendButtonState();
});

chatTextarea.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (!sendBtn.disabled) handleSend();
  }
});

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const SAFE_IMAGE_DATA_URL = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB por imagen

async function processImageFiles(files) {
  if (attachedImages.length + files.length > 3) {
    showDockNotice('Máximo 3 imágenes permitidas por solicitud.');
    return;
  }
  for (const file of files) {
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      showDockNotice(`Formato no permitido (${file.type || 'desconocido'}). Usa PNG, JPEG, WEBP o GIF.`);
      continue;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      showDockNotice(`La imagen "${file.name || 'adjunta'}" supera el límite de 5 MB.`);
      continue;
    }
    try {
      const b64 = await toBase64(file);
      if (typeof b64 === 'string' && SAFE_IMAGE_DATA_URL.test(b64)) {
        attachedImages.push(b64);
      } else {
        showDockNotice('No se pudo validar el contenido de la imagen.');
      }
    } catch {
      showDockNotice('Error al leer la imagen adjunta.');
    }
  }
  renderImagePreviews();
}

chatTextarea.addEventListener('paste', async (e) => {
  const clipboardData = e.clipboardData;
  if (!clipboardData) return;
  const items = Array.from(clipboardData.items || []);
  const imageFiles = items
    .filter((item) => item.kind === 'file' && ALLOWED_IMAGE_TYPES.has(item.type))
    .map((item) => item.getAsFile())
    .filter(Boolean);

  if (imageFiles.length > 0) {
    await processImageFiles(imageFiles);
  }
});

sendBtn.addEventListener('click', () => {
  if (!sendBtn.disabled) handleSend();
});

// ── Mode Selector Listener ──────────────────────────────────────────────────
modeSelector.addEventListener('change', () => {
  chatTextarea.focus();
});

// ── Image Attachments (Vision) ───────────────────────────────────────────────
attachBtn.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []);
  if (files.length > 0) {
    await processImageFiles(files);
  }
  fileInput.value = '';
});

function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => resolve(reader.result);
    reader.onerror = (error) => reject(error);
  });
}

function renderImagePreviews() {
  imagePreviews.innerHTML = '';
  if (attachedImages.length === 0) {
    imagePreviews.hidden = true;
    updateSendButtonState();
    return;
  }
  imagePreviews.hidden = false;
  attachedImages.forEach((src, idx) => {
    const thumb = document.createElement('div');
    thumb.className = 'preview-thumb';

    const img = document.createElement('img');
    img.src = src;
    img.alt = `Imagen adjunta ${idx + 1}`;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'preview-remove-btn';
    removeBtn.setAttribute('aria-label', `Quitar imagen ${idx + 1}`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => {
      attachedImages.splice(idx, 1);
      renderImagePreviews();
    });

    thumb.appendChild(img);
    thumb.appendChild(removeBtn);
    imagePreviews.appendChild(thumb);
  });
  updateSendButtonState();
}

// ── Markdown, Sanitization & Copyable Code Blocks ────────────────────────────
if (typeof DOMPurify !== 'undefined' && typeof DOMPurify.addHook === 'function') {
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });
}

function sanitizeMarkdown(text) {
  const safeText = String(text ?? '');
  // Fail-closed: solo renderizar Markdown si tanto marked como DOMPurify están disponibles
  if (typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined') {
    const raw = marked.parse(safeText);
    return DOMPurify.sanitize(raw, {
      ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
      FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'button', 'iframe', 'object', 'embed', 'img'],
    });
  }
  return escapeHTML(safeText);
}

function escapeHTML(str) {
  const p = document.createElement('p');
  p.textContent = str;
  return p.innerHTML.replace(/\n/g, '<br>');
}

function enhanceCodeBlocks(container) {
  const pres = container.querySelectorAll('pre');
  pres.forEach((pre) => {
    if (pre.parentElement && pre.parentElement.classList.contains('code-block-wrapper')) {
      return;
    }

    const codeEl = pre.querySelector('code');
    const rawCode = codeEl ? codeEl.textContent || '' : pre.textContent || '';
    let lang = 'código';
    if (codeEl && codeEl.className) {
      const match = codeEl.className.match(/language-([a-zA-Z0-9_+-]+)/);
      if (match) lang = match[1];
    }

    if (codeEl && typeof window.hljs !== 'undefined' && codeEl.dataset.highlighted !== 'yes') {
      try {
        if (lang !== 'código' && typeof window.hljs.getLanguage === 'function' && !window.hljs.getLanguage(lang)) {
          // Lenguaje no reconocido explícitamente: permitir autodetección sin clase desconocida
          codeEl.classList.remove(`language-${lang}`);
        }
        if (typeof window.hljs.highlightElement === 'function') {
          window.hljs.highlightElement(codeEl);
          if (lang === 'código') {
            const detected = Array.from(codeEl.classList).find(
              (cls) => cls.startsWith('language-') && cls !== 'language-undefined'
            );
            if (detected) {
              lang = detected.replace('language-', '');
            }
          }
        }
      } catch {
        // Conservar bloque sin colorear si falla el resaltador
      }
    }

    const wrapper = document.createElement('div');
    wrapper.className = 'code-block-wrapper';

    const header = document.createElement('div');
    header.className = 'code-block-header';

    const langLabel = document.createElement('span');
    langLabel.className = 'code-block-lang';
    langLabel.textContent = lang;

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'copy-code-btn';
    copyBtn.textContent = 'Copiar código';
    copyBtn.setAttribute('aria-label', `Copiar código ${lang}`);
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(rawCode);
        copyBtn.textContent = 'Copiado';
        copyBtn.classList.add('copied');
        setTimeout(() => {
          copyBtn.textContent = 'Copiar código';
          copyBtn.classList.remove('copied');
        }, 1800);
      } catch {
        showDockNotice('No se pudo copiar al portapapeles.');
      }
    });

    header.appendChild(langLabel);
    header.appendChild(copyBtn);

    pre.parentNode.insertBefore(wrapper, pre);
    wrapper.appendChild(header);
    wrapper.appendChild(pre);
  });
}

// ── Chat Bubble Rendering ────────────────────────────────────────────────────
function getProviderClass(providerName) {
  const p = (providerName || '').toLowerCase();
  if (p.includes('gemini') || p.includes('google')) return 'gemini';
  if (p.includes('groq')) return 'groq';
  if (p.includes('openrouter')) return 'openrouter';
  return '';
}

function renderUserMessage(text, images = []) {
  const row = document.createElement('div');
  row.className = 'message-row user';

  const bubble = document.createElement('div');
  bubble.className = 'user-bubble';

  if (images && images.length > 0) {
    const imgsGrid = document.createElement('div');
    imgsGrid.className = 'user-images-grid';
    images.forEach((src, i) => {
      const img = document.createElement('img');
      img.src = src;
      img.alt = `Adjunto ${i + 1}`;
      img.className = 'user-image-thumb';
      imgsGrid.appendChild(img);
    });
    bubble.appendChild(imgsGrid);
  }

  const textNode = document.createElement('div');
  textNode.innerHTML = escapeHTML(text);
  bubble.appendChild(textNode);

  row.appendChild(bubble);
  messagesWrapper.appendChild(row);
}

function createAssistantBubble({ initialProvider = 'Conectando...', initialLatency = null, isStatic = false } = {}) {
  const row = document.createElement('div');
  row.className = 'message-row';

  const bubble = document.createElement('div');
  bubble.className = 'assistant-bubble';

  const header = document.createElement('div');
  header.className = 'proof-of-routing';

  const metaLeft = document.createElement('div');
  metaLeft.className = 'routing-meta-left';

  const providerEl = document.createElement('span');
  providerEl.className = `routing-provider ${getProviderClass(initialProvider)}`;
  providerEl.textContent = initialProvider;

  const latencyEl = document.createElement('span');
  latencyEl.className = 'routing-latency';
  latencyEl.textContent = initialLatency !== null ? `· ${initialLatency} ms` : '';

  metaLeft.appendChild(providerEl);
  metaLeft.appendChild(latencyEl);

  const metaRight = document.createElement('div');
  metaRight.className = 'routing-actions';

  const copyResponseBtn = document.createElement('button');
  copyResponseBtn.type = 'button';
  copyResponseBtn.className = 'copy-response-btn';
  copyResponseBtn.textContent = 'Copiar';
  copyResponseBtn.hidden = !isStatic;

  const labelWrap = document.createElement('div');
  labelWrap.className = 'routing-label-wrap';

  const labelBtn = document.createElement('button');
  labelBtn.type = 'button';
  labelBtn.className = 'routing-label-btn';
  labelBtn.textContent = 'Proof of Routing';
  labelBtn.title = initialProvider
    ? `${initialProvider}${initialLatency !== null ? ` · ${initialLatency} ms` : ''}`
    : 'Proof of Routing';

  labelWrap.appendChild(labelBtn);
  metaRight.appendChild(copyResponseBtn);
  metaRight.appendChild(labelWrap);

  header.appendChild(metaLeft);
  header.appendChild(metaRight);

  const contentEl = document.createElement('div');
  contentEl.className = 'assistant-content';
  if (!isStatic) {
    contentEl.innerHTML = `
      <div class="skeleton-loader">
        <div class="skeleton-line skeleton-w-82"></div>
        <div class="skeleton-line skeleton-w-64"></div>
        <div class="skeleton-line skeleton-w-44"></div>
      </div>
    `;
  }

  const contradictionsEl = document.createElement('div');
  contradictionsEl.className = 'contradictions-box';
  contradictionsEl.hidden = true;

  const disputeEl = document.createElement('div');
  disputeEl.className = 'dispute-box';
  disputeEl.hidden = true;

  const routingSourcesEl = document.createElement('div');
  routingSourcesEl.className = 'routing-sources';

  const routingNoteEl = document.createElement('div');
  routingNoteEl.className = 'routing-note';

  bubble.appendChild(header);
  bubble.appendChild(contentEl);
  bubble.appendChild(contradictionsEl);
  bubble.appendChild(disputeEl);
  bubble.appendChild(routingSourcesEl);
  bubble.appendChild(routingNoteEl);
  row.appendChild(bubble);
  messagesWrapper.appendChild(row);

  return {
    bubbleEl: bubble,
    metaLeft,
    contentEl,
    providerEl,
    latencyEl,
    labelBtn,
    contradictionsEl,
    disputeEl,
    routingNoteEl,
    routingSourcesEl,
    copyResponseBtn,
  };
}

function wireCopyResponseButton(btn, getText) {
  if (!btn) return;
  btn.hidden = false;
  btn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(getText() || '');
      btn.textContent = 'Copiado';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = 'Copiar';
        btn.classList.remove('copied');
      }, 1800);
    } catch {
      showDockNotice('No se pudo copiar la respuesta.');
    }
  };
}

function renderGroundingSources(container, sources) {
  if (!container || !Array.isArray(sources) || sources.length === 0) return;
  container.innerHTML = '';

  const label = document.createElement('span');
  label.className = 'sources-label';
  label.textContent = 'Fuentes';
  container.appendChild(label);

  sources.forEach((src) => {
    if (!src || typeof src.uri !== 'string' || !/^https?:\/\//i.test(src.uri)) return;
    const link = document.createElement('a');
    link.className = 'source-link';
    link.href = src.uri;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = src.title || src.uri;
    container.appendChild(link);
  });
}

function scrollToBottom() {
  requestAnimationFrame(() => {
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  });
}

const FRIENDLY_VISION_ERROR_MESSAGE =
  'El proveedor de visión está experimentando alta demanda. Por favor, intenta de nuevo en unos segundos';

function formatChatErrorMessage(rawMessage, { isVision = false, statusCode = 0 } = {}) {
  const msg = String(rawMessage || '').trim();
  if (isVision) {
    if (/GEMINI_API_KEY no configurada/i.test(msg)) {
      return 'GEMINI_API_KEY no configurada. Agrégala en Ajustes (BYOK) o en el servidor para analizar imágenes.';
    }
    if ((statusCode === 400 || statusCode === 413) && msg && !msg.startsWith('{') && !msg.startsWith('[')) {
      return msg;
    }
    return FRIENDLY_VISION_ERROR_MESSAGE;
  }
  if (msg.startsWith('{') || msg.startsWith('[')) {
    return 'Error temporal del proveedor de IA. Por favor, intenta de nuevo en unos segundos.';
  }
  return msg || 'Error al procesar la consulta.';
}

// ── Streaming SSE Chat Handler ───────────────────────────────────────────────
async function handleSend() {
  const text = chatTextarea.value.trim();
  const sentImages = [...attachedImages];
  const isVisionRequest = sentImages.length > 0;
  if ((!text && sentImages.length === 0) || isStreaming) return;

  if (!activeSessionId || isSessionDeleted(activeSessionId)) {
    activeSessionId = generateSessionId();
    localStorage.setItem('nova_active_chat_id', activeSessionId);
  }

  isStreaming = true;
  sendBtn.disabled = true;
  welcomeHero.style.display = 'none';
  stopTypewriter();
  if (deleteActiveChatBtn) deleteActiveChatBtn.hidden = false;

  if (activeSessionTitle.textContent === 'Nueva consulta') {
    const shortTitle = text ? (text.length > 48 ? text.slice(0, 48) + '…' : text) : 'Análisis visual';
    activeSessionTitle.textContent = shortTitle;
  }

  const promptText = text || 'Analiza detalladamente esta imagen adjunta.';
  renderUserMessage(promptText, sentImages);

  chatTextarea.value = '';
  chatTextarea.style.height = 'auto';
  attachedImages = [];
  renderImagePreviews();

  const {
    metaLeft,
    contentEl,
    providerEl,
    latencyEl,
    labelBtn,
    contradictionsEl,
    disputeEl,
    routingNoteEl,
    routingSourcesEl,
    copyResponseBtn,
  } = createAssistantBubble();
  scrollToBottom();

  let renderRafId = null;

  try {
    activeStreamController = new AbortController();
    let detectedTimezone = 'UTC';
    try {
      detectedTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      detectedTimezone = 'UTC';
    }
    const detectedLocale =
      typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'es-DO';

    const response = await apiFetch('/api/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: promptText,
        mode: modeSelector.value,
        session_id: activeSessionId,
        images: sentImages.length > 0 ? sentImages : null,
        timezone: detectedTimezone,
        locale: detectedLocale,
      }),
      signal: activeStreamController.signal,
    });

    if (!response.ok || !response.body) {
      let detail = '';
      try {
        const rawErrText = await response.text();
        try {
          const errPayload = JSON.parse(rawErrText);
          detail = errPayload?.detail || errPayload?.error?.message || '';
        } catch {
          detail = rawErrText;
        }
      } catch {
        detail = '';
      }
      const httpErr = new Error(detail || `HTTP ${response.status}`);
      httpErr.isServerResponse = true;
      httpErr.statusCode = response.status;
      throw httpErr;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let accumulatedText = '';
    let isFirstChunk = true;
    let shouldDelayedMemoryRefresh = false;
    let receivedTerminalEvent = false;

    const scheduleRender = () => {
      if (renderRafId !== null) return;
      renderRafId = requestAnimationFrame(() => {
        renderRafId = null;
        contentEl.innerHTML = sanitizeMarkdown(accumulatedText);
        enhanceCodeBlocks(contentEl);
        scrollToBottom();
      });
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      sseBuffer += decoder.decode(value, { stream: true });
      const lines = sseBuffer.split('\n');
      sseBuffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data: ')) continue;

        try {
          const event = JSON.parse(line.slice(6));

          if (event.type === 'researching') {
            providerEl.className = 'routing-provider researching';
            providerEl.textContent = 'Investigando en la web…';
            latencyEl.textContent = '';
          } else if (event.type === 'connecting') {
            providerEl.className = `routing-provider ${getProviderClass(event.provider)}`;
            providerEl.textContent = `Conectando · ${event.provider}`;
            latencyEl.textContent = '';
          } else if (event.type === 'failover') {
            providerEl.className = 'routing-provider failover';
            providerEl.textContent = `Conmutando ➔ ${event.to_provider}`;
            latencyEl.textContent = '';
          } else if (event.type === 'chunk') {
            if (isFirstChunk) {
              contentEl.innerHTML = '';
              contentEl.classList.add('streaming');
              isFirstChunk = false;
            }
            accumulatedText += event.text;
            scheduleRender();
          } else if (event.type === 'done') {
            receivedTerminalEvent = true;
            if (renderRafId !== null) {
              cancelAnimationFrame(renderRafId);
              renderRafId = null;
            }
            contentEl.classList.remove('streaming');
            const finalBody = event.full_text || accumulatedText;
            contentEl.innerHTML = sanitizeMarkdown(finalBody);
            enhanceCodeBlocks(contentEl);

            providerEl.className = `routing-provider ${getProviderClass(event.provider)}`;
            providerEl.textContent = event.provider;
            latencyEl.textContent = `· ${event.latency_ms} ms`;
            if (labelBtn) {
              const techInfo = `${event.provider} · ${event.latency_ms} ms`;
              labelBtn.title = techInfo;
              labelBtn.onclick = () => {
                labelBtn.textContent =
                  labelBtn.textContent === 'Proof of Routing' ? techInfo : 'Proof of Routing';
              };
            }

            if (event.verification && event.verification.showUi !== false) {
              shouldDelayedMemoryRefresh = true;
              renderVerificationHeader(metaLeft, providerEl, latencyEl, event.verification);
              renderContradictionsBox(contradictionsEl, event.verification.contradictions);
              renderDisputeBox(disputeEl, event.verification.disputedEntry);
            }

            wireCopyResponseButton(copyResponseBtn, () => finalBody);

            if (Array.isArray(event.sources) && event.sources.length > 0) {
              renderGroundingSources(routingSourcesEl, event.sources);
            }

            if (event.failover_note) {
              routingNoteEl.innerHTML = sanitizeMarkdown(event.failover_note);
            }
          } else if (event.type === 'error') {
            receivedTerminalEvent = true;
            if (renderRafId !== null) {
              cancelAnimationFrame(renderRafId);
              renderRafId = null;
            }
            contentEl.classList.remove('streaming');
            const friendlyMsg = formatChatErrorMessage(event.message, { isVision: isVisionRequest });
            contentEl.innerHTML = `<div class="error-inline">${escapeHTML(friendlyMsg)}</div>`;
          }
        } catch {
          // Ignorar fragmento malformado
        }
      }
    }

    if (!receivedTerminalEvent && !activeStreamController.signal.aborted) {
      contentEl.classList.remove('streaming');
      const fallbackErr = isVisionRequest
        ? FRIENDLY_VISION_ERROR_MESSAGE
        : 'La conexión con el motor Nova se interrumpió antes de completar la respuesta.';
      contentEl.innerHTML = `<div class="error-inline">${escapeHTML(fallbackErr)}</div>`;
    }

    await fetchSessions(sessionSearchInput.value);
    if (!sessionsCache.some((s) => s.session_id === activeSessionId)) {
      setTimeout(() => fetchSessions(sessionSearchInput.value), 350);
    }
    fetchTelemetry();
    fetchKnowledgeCount();
    if (shouldDelayedMemoryRefresh) {
      setTimeout(fetchKnowledgeCount, 2800);
    }
  } catch (err) {
    if (renderRafId !== null) {
      cancelAnimationFrame(renderRafId);
      renderRafId = null;
    }
    contentEl.classList.remove('streaming');
    if (err && err.name === 'AbortError') {
      return;
    }
    let errText;
    if (isVisionRequest) {
      errText = formatChatErrorMessage(err?.message, {
        isVision: true,
        statusCode: err?.statusCode || 0,
      });
    } else {
      errText =
        err && err.isServerResponse && err.message
          ? `Error del servidor (${err.statusCode || 'API'}): ${formatChatErrorMessage(err.message)}`
          : 'Error de conexión con el motor Nova. Verifica tu red o la disponibilidad del servidor.';
    }
    contentEl.innerHTML = `<div class="error-inline">${escapeHTML(errText)}</div>`;
  } finally {
    activeStreamController = null;
    isStreaming = false;
    updateSendButtonState();
    scrollToBottom();
  }
}

// ── Typewriter Welcome Effect ────────────────────────────────────────────────
const typewriterEl = $('typewriter-text');
const WELCOME_PHRASES = [
  '¿Qué hay de nuevo hoy?',
  'Bienvenido a Nova AI',
  '¿En qué te puedo colaborar hoy?',
  '¿Qué vamos a crear hoy?',
  '¿Tienes alguna duda o idea?',
];

let typewriterTimer = null;
let phraseIdx = 0;
let charIdx = 0;
let isDeleting = false;

function stepTypewriter() {
  if (!typewriterEl || welcomeHero.style.display === 'none') {
    return;
  }

  const currentPhrase = WELCOME_PHRASES[phraseIdx];

  if (isDeleting) {
    charIdx--;
    typewriterEl.textContent = currentPhrase.slice(0, charIdx);
  } else {
    charIdx++;
    typewriterEl.textContent = currentPhrase.slice(0, charIdx);
  }

  let delay = isDeleting ? 30 : 60;

  if (!isDeleting && charIdx === currentPhrase.length) {
    delay = 2400;
    isDeleting = true;
  } else if (isDeleting && charIdx === 0) {
    isDeleting = false;
    phraseIdx = (phraseIdx + 1) % WELCOME_PHRASES.length;
    delay = 400;
  }

  typewriterTimer = setTimeout(stepTypewriter, delay);
}

function startTypewriter() {
  if (typewriterTimer) clearTimeout(typewriterTimer);
  charIdx = 0;
  isDeleting = false;
  if (typewriterEl) typewriterEl.textContent = '';
  stepTypewriter();
}

function stopTypewriter() {
  if (typewriterTimer) {
    clearTimeout(typewriterTimer);
    typewriterTimer = null;
  }
}

// ── Session History (Individual por usuario + Búsqueda en vivo) ──────────────
function startNewChat() {
  if (activeStreamController) {
    activeStreamController.abort();
    activeStreamController = null;
  }
  isStreaming = false;
  updateSendButtonState();

  const newSid = generateSessionId();
  setActiveSession(newSid, 'Nueva consulta');
  messagesWrapper.innerHTML = '';
  messagesWrapper.appendChild(welcomeHero);
  welcomeHero.style.display = 'flex';
  startTypewriter();
  if (deleteActiveChatBtn) deleteActiveChatBtn.hidden = true;
  if (window.innerWidth <= 768) setSidebarOpen(false);
  chatTextarea.focus();
}

newChatBtn.addEventListener('click', startNewChat);

if (deleteActiveChatBtn) {
  deleteActiveChatBtn.addEventListener('click', async () => {
    if (isStreaming) return;
    if (!confirm('¿Deseas eliminar esta conversación?')) return;
    await deleteChatSession(activeSessionId);
  });
}

if (clearHistoryBtn) {
  clearHistoryBtn.addEventListener('click', async () => {
    if (isStreaming) return;
    if (
      !confirm(
        '¿Estás seguro de que deseas vaciar todas tus conversaciones? Esta acción no se puede deshacer.'
      )
    ) {
      return;
    }

    // 1. Marcar todas las sesiones locales como eliminadas de inmediato
    sessionsCache.forEach((s) => {
      if (s && s.session_id) markSessionDeleted(s.session_id);
    });
    if (activeSessionId) {
      markSessionDeleted(activeSessionId);
    }

    // 2. Limpiar UI y abrir chat nuevo al instante
    sessionsCache = [];
    renderSessionList();
    startNewChat();
    showDockNotice('Historial vaciado correctamente.');

    // 3. Notificar al backend en segundo plano
    try {
      await apiFetch('/api/sessions', {
        method: 'DELETE',
      });
    } catch {
      // Ignorar fallo puntual
    }
  });
}

let searchDebounce = null;
sessionSearchInput.addEventListener('input', () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    fetchSessions(sessionSearchInput.value);
  }, 150);
});

async function fetchSessions(query = '') {
  try {
    const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
    const res = await apiFetch(`/api/sessions${qs}`);
    if (!res.ok) return;
    const data = await res.json();
    const rawSessions = Array.isArray(data.sessions) ? data.sessions : [];

    // Filtro estricto: ninguna sesión marcada como eliminada podrá reaparecer
    const deletedSet = getDeletedSessionIds();
    sessionsCache = rawSessions.filter((s) => s && s.session_id && !deletedSet.has(s.session_id));
    renderSessionList();
  } catch {
    // Silencioso en fallo transitorio
  }
}

function renderSessionList() {
  historyList.innerHTML = '';

  if (clearHistoryBtn) {
    clearHistoryBtn.hidden = sessionsCache.length === 0;
  }

  if (sessionsCache.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = sessionSearchInput.value.trim()
      ? 'No se encontraron conversaciones que coincidan.'
      : 'Tus conversaciones aparecerán aquí.';
    historyList.appendChild(empty);
    return;
  }

  sessionsCache.forEach((sess) => {
    const item = document.createElement('div');
    item.className = `history-item${sess.session_id === activeSessionId ? ' active' : ''}`;
    item.setAttribute('role', 'listitem');

    const content = document.createElement('div');
    content.className = 'history-item-content';

    const title = document.createElement('span');
    title.className = 'history-item-title';
    title.textContent = sess.title;

    const meta = document.createElement('span');
    meta.className = 'history-item-meta';
    const msgLabel = sess.message_count === 1 ? '1 turno' : `${sess.message_count} turnos`;
    meta.textContent = `${sess.last_provider} · ${msgLabel}`;

    content.appendChild(title);
    content.appendChild(meta);
    item.appendChild(content);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'history-item-del-btn';
    delBtn.title = 'Eliminar conversación';
    delBtn.setAttribute('aria-label', `Eliminar conversación ${sess.title}`);
    delBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`;
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await deleteChatSession(sess.session_id);
    });

    item.appendChild(delBtn);
    item.addEventListener('click', () => loadSessionHistory(sess));
    historyList.appendChild(item);
  });
}

async function deleteChatSession(sid) {
  if (!sid) return;

  // 1. Marcar inmediatamente como eliminada permanentemente en el cliente
  markSessionDeleted(sid);

  // 2. Desaparecerla de inmediato del menú visible (sin esperar red)
  sessionsCache = sessionsCache.filter((s) => s.session_id !== sid);
  renderSessionList();

  // 3. Si era el chat abierto, resetear la pantalla e iniciar chat en blanco
  if (activeSessionId === sid) {
    startNewChat();
  }

  showDockNotice('Conversación eliminada.');

  // 4. Notificar al backend para que elimine en Turso
  try {
    await apiFetch(`/api/sessions/${encodeURIComponent(sid)}`, {
      method: 'DELETE',
    });
  } catch (err) {
    console.warn('[Session] Error notificando eliminación:', err);
  }

  // 5. Re-sincronizar aplicando filtro estricto anti-reaparición
  await fetchSessions(sessionSearchInput.value);
}

async function loadSessionHistory(sess) {
  if (isStreaming || !sess || !sess.session_id) return;
  if (isSessionDeleted(sess.session_id)) {
    startNewChat();
    return;
  }

  try {
    const res = await apiFetch(`/api/history?session_id=${encodeURIComponent(sess.session_id)}`);
    if (!res.ok) return;
    const data = await res.json();
    const entries = Array.isArray(data.history) ? data.history : [];

    setActiveSession(sess.session_id, sess.title || 'Conversación');
    messagesWrapper.innerHTML = '';
    messagesWrapper.appendChild(welcomeHero);

    if (entries.length === 0) {
      welcomeHero.style.display = 'flex';
      startTypewriter();
      if (deleteActiveChatBtn) deleteActiveChatBtn.hidden = true;
    } else {
      welcomeHero.style.display = 'none';
      stopTypewriter();
      if (deleteActiveChatBtn) deleteActiveChatBtn.hidden = false;
      entries.forEach((entry) => {
        renderUserMessage(entry.message);
        const { contentEl, copyResponseBtn } = createAssistantBubble({
          initialProvider: entry.provider || 'Nova',
          initialLatency: entry.latency_ms ?? null,
          isStatic: true,
        });
        const responseText = entry.response || '';
        contentEl.innerHTML = sanitizeMarkdown(responseText);
        enhanceCodeBlocks(contentEl);
        wireCopyResponseButton(copyResponseBtn, () => responseText);
      });
    }

    if (window.innerWidth <= 768) setSidebarOpen(false);
    scrollToBottom();
  } catch {
    showDockNotice('No se pudo cargar el historial de la sesión.');
  }
}

// ── Health & Telemetry Polling ───────────────────────────────────────────────
async function fetchHealth() {
  try {
    const res = await apiFetch('/api/health');
    if (!res.ok) return;
    const data = await res.json();
    const cfg = data.providers_configured || {};

    applyChannelState(statusGemini, healthGemini, Boolean(cfg.gemini));
    applyChannelState(statusGroq, healthGroq, Boolean(cfg.groq));
    applyChannelState(statusOpenRouter, healthOpenRouter, Boolean(cfg.openrouter));
  } catch {
    // Silencioso
  }
}

function applyChannelState(topbarEl, drawerEl, isConfigured) {
  if (topbarEl) {
    topbarEl.classList.toggle('ready', isConfigured);
    topbarEl.classList.toggle('unconfigured', !isConfigured);
  }
  if (drawerEl) {
    drawerEl.textContent = isConfigured ? 'Disponible' : 'Sin clave';
    drawerEl.className = `health-state ${isConfigured ? 'ok' : 'missing'}`;
  }
}

async function fetchTelemetry() {
  try {
    const res = await apiFetch('/api/telemetry');
    if (!res.ok) return;
    const data = await res.json();

    const stats = data.stats || {};
    const avgLat = data.avg_latencies_ms || {};
    const sumProviders = (stats.gemini || 0) + (stats.groq || 0) + (stats.openrouter || 0);

    if (sumProviders > 0) {
      const pGemini = Math.round(((stats.gemini || 0) / sumProviders) * 100);
      const pGroq = Math.round(((stats.groq || 0) / sumProviders) * 100);
      const pRouter = Math.max(0, 100 - pGemini - pGroq);

      barGemini.style.width = pGemini + '%';
      barGroq.style.width = pGroq + '%';
      barRouter.style.width = pRouter + '%';

      txtGemini.textContent = `Gemini ${pGemini}%`;
      txtGroq.textContent = `Groq ${pGroq}%`;
      txtRouter.textContent = `Router ${pRouter}%`;
    } else {
      barGemini.style.width = '0%';
      barGroq.style.width = '0%';
      barRouter.style.width = '0%';
      txtGemini.textContent = 'Gemini 0%';
      txtGroq.textContent = 'Groq 0%';
      txtRouter.textContent = 'Router 0%';
    }

    metricRequests.textContent = stats.total_requests || 0;
    metricFailovers.textContent = stats.total_failovers || 0;
    metricLatGemini.textContent = `${avgLat.gemini || 0} ms`;
    metricLatGroq.textContent = `${avgLat.groq || 0} ms`;

    const events = data.recent_events || [];
    if (events.length === 0) {
      eventFeed.innerHTML = '<div class="event-empty">Sin eventos registrados aún.</div>';
    } else {
      eventFeed.innerHTML = events
        .slice(-10)
        .reverse()
        .map(
          (ev) => `
          <div class="event-row ${ev.type === 'failover' ? 'failover' : ''}">
            <span class="event-time">${escapeHTML(ev.timestamp)}</span>${escapeHTML(ev.detail)}
          </div>
        `
        )
        .join('');
    }
  } catch {
    // Silencioso
  }
}

// ── Capa Crítica: Indicador de Confianza + Disputas + Gestor de Memoria ─────
const memoryOpenBtn = $('memory-open-btn');
const memoryCountNum = $('memory-count-num');
const knowledgeModalBackdrop = $('knowledge-modal-backdrop');
const knowledgeCloseBtn = $('knowledge-close-btn');
const knowledgeSummaryMeta = $('knowledge-summary-meta');
const knowledgeCapacityWarning = $('knowledge-capacity-warning');
const knowledgeSearchInput = $('knowledge-search-input');
const knowledgeTabs = $('knowledge-tabs');
const knowledgeList = $('knowledge-list');
const knowledgeBudgetMeta = $('knowledge-budget-meta');
const knowledgeClearBtn = $('knowledge-clear-btn');
const knowledgeClearConfirm = $('knowledge-clear-confirm');
const knowledgeClearYesBtn = $('knowledge-clear-yes-btn');
const knowledgeClearNoBtn = $('knowledge-clear-no-btn');

let activeKnowledgeFilter = 'all';
let knowledgeSearchTimer = null;

function renderVerificationHeader(metaLeft, providerEl, latencyEl, verification) {
  if (!metaLeft || !verification) return;
  providerEl.hidden = true;
  latencyEl.hidden = true;

  const existing = metaLeft.querySelector('.verification-status');
  if (existing) existing.remove();

  const tier = ['high', 'medium', 'low', 'disputed'].includes(verification.tier)
    ? verification.tier
    : 'medium';

  const statusWrap = document.createElement('span');
  statusWrap.className = `verification-status ${tier}`;

  const labelSpan = document.createElement('span');
  labelSpan.textContent = verification.label || 'Verificado';

  const sepSpan = document.createElement('span');
  sepSpan.className = 'routing-meta-sep';
  sepSpan.textContent = '·';

  const pctSpan = document.createElement('span');
  pctSpan.className = 'verification-pct';
  const pct = Math.round((Number(verification.confidence) || 0) * 100);
  pctSpan.textContent = `${pct}%`;

  statusWrap.appendChild(labelSpan);
  statusWrap.appendChild(sepSpan);
  statusWrap.appendChild(pctSpan);
  metaLeft.appendChild(statusWrap);
}

function renderContradictionsBox(container, contradictions) {
  if (!container) return;
  container.innerHTML = '';
  if (!Array.isArray(contradictions) || contradictions.length === 0) {
    container.hidden = true;
    return;
  }

  container.hidden = false;
  const title = document.createElement('div');
  title.className = 'contradictions-title';
  title.textContent = 'Fuentes con divergencias detectadas';
  container.appendChild(title);

  const list = document.createElement('ul');
  list.className = 'contradiction-list';
  contradictions.slice(0, 3).forEach((c) => {
    const li = document.createElement('li');
    li.className = 'contradiction-item';

    const srcs = document.createElement('div');
    srcs.className = 'contradiction-sources';
    srcs.textContent = `${c.sourceA || 'Fuente A'} vs ${c.sourceB || 'Fuente B'}`;

    const detail = document.createElement('div');
    detail.textContent = c.resolution || `${c.claimA || ''} / ${c.claimB || ''}`;

    li.appendChild(srcs);
    li.appendChild(detail);
    list.appendChild(li);
  });
  container.appendChild(list);
}

function renderDisputeBox(container, disputedEntry) {
  if (!container) return;
  container.innerHTML = '';
  if (!disputedEntry || !disputedEntry.id) {
    container.hidden = true;
    return;
  }

  container.hidden = false;
  const title = document.createElement('div');
  title.className = 'dispute-title';
  title.textContent = 'Corrección en disputa';
  container.appendChild(title);

  const desc = document.createElement('div');
  desc.className = 'dispute-desc';
  desc.textContent = `Tu nota guardada ("${disputedEntry.statement}") difiere de evidencia web reciente (${disputedEntry.disputeReason || 'conflicto detectado'}).`;
  container.appendChild(desc);

  const actions = document.createElement('div');
  actions.className = 'dispute-actions';

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'dispute-btn primary';
  confirmBtn.textContent = 'Confirmar mi dato';

  const acceptBtn = document.createElement('button');
  acceptBtn.type = 'button';
  acceptBtn.className = 'dispute-btn';
  acceptBtn.textContent = 'Aceptar dato web';

  const handleResolve = async (action) => {
    confirmBtn.disabled = true;
    acceptBtn.disabled = true;
    try {
      const res = await apiFetch(`/api/knowledge/${encodeURIComponent(disputedEntry.id)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      actions.innerHTML = '';
      const resolvedNote = document.createElement('div');
      resolvedNote.className = 'dispute-resolved-note';
      resolvedNote.textContent =
        action === 'confirm_user'
          ? 'Tu corrección fue confirmada y conservada en memoria.'
          : 'Se actualizó la memoria con el dato verificado en la web.';
      actions.appendChild(resolvedNote);
      fetchKnowledgeCount();
    } catch {
      confirmBtn.disabled = false;
      acceptBtn.disabled = false;
      showDockNotice('No se pudo resolver la disputa en este momento.');
    }
  };

  confirmBtn.addEventListener('click', () => handleResolve('confirm_user'));
  acceptBtn.addEventListener('click', () => handleResolve('accept_web'));

  actions.appendChild(confirmBtn);
  actions.appendChild(acceptBtn);
  container.appendChild(actions);
}

async function fetchKnowledgeCount() {
  if (!memoryCountNum) return;
  try {
    const res = await apiFetch('/api/knowledge?filter=all');
    if (!res.ok) return;
    const data = await res.json();
    const count = Number(data.totalActive ?? (Array.isArray(data.entries) ? data.entries.length : 0));
    memoryCountNum.textContent = String(count);
  } catch {
    // Silencioso
  }
}

function openKnowledgeModal() {
  if (!knowledgeModalBackdrop) return;
  knowledgeModalBackdrop.hidden = false;
  if (knowledgeClearConfirm) knowledgeClearConfirm.hidden = true;
  if (knowledgeClearBtn) knowledgeClearBtn.hidden = false;
  if (window.innerWidth <= 768) setSidebarOpen(false);
  fetchKnowledgeList();
  if (knowledgeSearchInput) knowledgeSearchInput.focus();
}

function closeKnowledgeModal() {
  if (!knowledgeModalBackdrop) return;
  knowledgeModalBackdrop.hidden = true;
  if (memoryOpenBtn) memoryOpenBtn.focus();
}

async function fetchKnowledgeList() {
  if (!knowledgeList) return;
  knowledgeList.innerHTML = '';
  const loadingMsg = document.createElement('div');
  loadingMsg.className = 'knowledge-state-msg';
  loadingMsg.textContent = 'Cargando memoria aprendida…';
  knowledgeList.appendChild(loadingMsg);

  try {
    const q = knowledgeSearchInput ? knowledgeSearchInput.value.trim() : '';
    const params = new URLSearchParams({ filter: activeKnowledgeFilter });
    if (q) params.set('q', q);

    const res = await apiFetch(`/api/knowledge?${params.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    const entries = Array.isArray(data.entries) ? data.entries : [];
    const totalActive = Number(data.totalActive ?? entries.length);
    if (memoryCountNum) memoryCountNum.textContent = String(totalActive);
    if (knowledgeSummaryMeta) {
      knowledgeSummaryMeta.textContent =
        totalActive === 1 ? '1 hecho vigente' : `${totalActive} hechos vigentes`;
    }

    if (knowledgeCapacityWarning) {
      if (data.vectorCapacityWarning) {
        knowledgeCapacityWarning.hidden = false;
        knowledgeCapacityWarning.textContent = `Capacidad de escaneo vectorial cerca del límite (${totalActive}/${data.vectorLimit || 2000}).${
          data.vectorPrefiltered ? ' Pre-filtro FTS5 activo.' : ''
        }`;
      } else {
        knowledgeCapacityWarning.hidden = true;
        knowledgeCapacityWarning.textContent = '';
      }
    }

    if (knowledgeBudgetMeta && data.budget) {
      const b = data.budget;
      knowledgeBudgetMeta.textContent = `Consultas web hoy: ${b.searchesUsed}/${b.searchesMax} · Juez crítico: ${b.judgeCallsUsed}/${b.judgeCallsMax}`;
    }

    renderKnowledgeList(entries);
  } catch {
    knowledgeList.innerHTML = '';
    const errBox = document.createElement('div');
    errBox.className = 'knowledge-state-msg';

    const msg = document.createElement('span');
    msg.textContent = 'No se pudo cargar la memoria aprendida.';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'knowledge-retry-btn';
    retryBtn.textContent = 'Reintentar';
    retryBtn.addEventListener('click', fetchKnowledgeList);

    errBox.appendChild(msg);
    errBox.appendChild(retryBtn);
    knowledgeList.appendChild(errBox);
  }
}

function renderKnowledgeList(entries) {
  if (!knowledgeList) return;
  knowledgeList.innerHTML = '';

  if (entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'knowledge-state-msg';
    empty.textContent =
      knowledgeSearchInput && knowledgeSearchInput.value.trim()
        ? 'No hay hechos guardados que coincidan con tu búsqueda.'
        : 'Aún no hay conocimiento guardado en esta categoría.';
    knowledgeList.appendChild(empty);
    return;
  }

  entries.forEach((entry) => {
    const item = document.createElement('article');
    item.className = 'knowledge-item';

    const head = document.createElement('div');
    head.className = 'knowledge-item-head';

    const meta = document.createElement('div');
    meta.className = 'knowledge-item-meta';

    const tierSpan = document.createElement('span');
    const tier = ['high', 'medium', 'low', 'disputed'].includes(entry.derivedTier)
      ? entry.derivedTier
      : 'medium';
    tierSpan.className = `knowledge-item-tier ${tier}`;
    tierSpan.textContent = entry.derivedLabel || 'Guardado';

    const sep1 = document.createElement('span');
    sep1.textContent = '·';

    const pctSpan = document.createElement('span');
    pctSpan.textContent = `${Math.round((Number(entry.confidence) || 0) * 100)}%`;

    const sep2 = document.createElement('span');
    sep2.textContent = '·';

    const topicSpan = document.createElement('span');
    topicSpan.textContent = entry.topicKey || 'hecho';

    const sep3 = document.createElement('span');
    sep3.textContent = '·';

    const dateSpan = document.createElement('span');
    dateSpan.textContent = typeof entry.updatedAt === 'string' ? entry.updatedAt.slice(0, 10) : '';

    meta.appendChild(tierSpan);
    meta.appendChild(sep1);
    meta.appendChild(pctSpan);
    meta.appendChild(sep2);
    meta.appendChild(topicSpan);
    meta.appendChild(sep3);
    meta.appendChild(dateSpan);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'knowledge-delete-btn';
    delBtn.textContent = 'Eliminar';
    delBtn.setAttribute('aria-label', `Eliminar recuerdo sobre ${entry.topicKey || 'hecho'}`);
    delBtn.addEventListener('click', async () => {
      delBtn.disabled = true;
      try {
        const res = await apiFetch(`/api/knowledge/${encodeURIComponent(entry.id)}`, {
          method: 'DELETE',
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        await fetchKnowledgeList();
      } catch {
        delBtn.disabled = false;
        showDockNotice('No se pudo eliminar este registro de memoria.');
      }
    });

    head.appendChild(meta);
    head.appendChild(delBtn);

    const stmt = document.createElement('p');
    stmt.className = 'knowledge-item-statement';
    stmt.textContent = entry.statement || '';

    item.appendChild(head);
    item.appendChild(stmt);

    if (entry.disputed && entry.disputeContext) {
      const disputePanel = document.createElement('div');
      disputePanel.className = 'knowledge-item-dispute';

      const disputeText = document.createElement('div');
      disputeText.textContent = `Conflicto con ${entry.disputeContext.webSource || 'fuente web'}: "${entry.disputeContext.webClaim || ''}"`;

      const disputeActions = document.createElement('div');
      disputeActions.className = 'dispute-actions';

      const keepBtn = document.createElement('button');
      keepBtn.type = 'button';
      keepBtn.className = 'dispute-btn primary';
      keepBtn.textContent = 'Confirmar mi dato';

      const webBtn = document.createElement('button');
      webBtn.type = 'button';
      webBtn.className = 'dispute-btn';
      webBtn.textContent = 'Aceptar dato web';

      const resolveItem = async (action) => {
        keepBtn.disabled = true;
        webBtn.disabled = true;
        try {
          const res = await apiFetch(`/api/knowledge/${encodeURIComponent(entry.id)}/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action }),
          });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          await fetchKnowledgeList();
        } catch {
          keepBtn.disabled = false;
          webBtn.disabled = false;
          showDockNotice('Error al resolver disputa.');
        }
      };

      keepBtn.addEventListener('click', () => resolveItem('confirm_user'));
      webBtn.addEventListener('click', () => resolveItem('accept_web'));

      disputeActions.appendChild(keepBtn);
      disputeActions.appendChild(webBtn);
      disputePanel.appendChild(disputeText);
      disputePanel.appendChild(disputeActions);
      item.appendChild(disputePanel);
    }

    if (Array.isArray(entry.evidenceUrls) && entry.evidenceUrls.length > 0) {
      const actionsRow = document.createElement('div');
      actionsRow.className = 'knowledge-item-actions';

      const linksWrap = document.createElement('div');
      linksWrap.className = 'knowledge-item-links';
      entry.evidenceUrls.slice(0, 3).forEach((rawUrl) => {
        if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl)) return;
        const a = document.createElement('a');
        a.className = 'knowledge-item-link';
        a.href = rawUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        try {
          a.textContent = new URL(rawUrl).hostname.replace(/^www\./, '');
        } catch {
          a.textContent = rawUrl;
        }
        linksWrap.appendChild(a);
      });
      actionsRow.appendChild(linksWrap);
      item.appendChild(actionsRow);
    }

    knowledgeList.appendChild(item);
  });
}

if (memoryOpenBtn) {
  memoryOpenBtn.addEventListener('click', openKnowledgeModal);
}
if (knowledgeCloseBtn) {
  knowledgeCloseBtn.addEventListener('click', closeKnowledgeModal);
}
if (knowledgeModalBackdrop) {
  knowledgeModalBackdrop.addEventListener('click', (e) => {
    if (e.target === knowledgeModalBackdrop) closeKnowledgeModal();
  });
}
if (knowledgeSearchInput) {
  knowledgeSearchInput.addEventListener('input', () => {
    clearTimeout(knowledgeSearchTimer);
    knowledgeSearchTimer = setTimeout(fetchKnowledgeList, 160);
  });
}
if (knowledgeTabs) {
  knowledgeTabs.querySelectorAll('.knowledge-tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      const nextFilter = tabBtn.getAttribute('data-filter') || 'all';
      activeKnowledgeFilter = nextFilter;
      knowledgeTabs.querySelectorAll('.knowledge-tab').forEach((btn) => {
        const isSelected = btn === tabBtn;
        btn.classList.toggle('active', isSelected);
        btn.setAttribute('aria-selected', String(isSelected));
      });
      fetchKnowledgeList();
    });
  });
}
if (knowledgeClearBtn && knowledgeClearConfirm && knowledgeClearYesBtn && knowledgeClearNoBtn) {
  knowledgeClearBtn.addEventListener('click', () => {
    knowledgeClearBtn.hidden = true;
    knowledgeClearConfirm.hidden = false;
  });
  knowledgeClearNoBtn.addEventListener('click', () => {
    knowledgeClearConfirm.hidden = true;
    knowledgeClearBtn.hidden = false;
  });
  knowledgeClearYesBtn.addEventListener('click', async () => {
    knowledgeClearYesBtn.disabled = true;
    try {
      const res = await apiFetch('/api/knowledge', { method: 'DELETE' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      knowledgeClearConfirm.hidden = true;
      knowledgeClearBtn.hidden = false;
      knowledgeClearYesBtn.disabled = false;
      await fetchKnowledgeList();
      showDockNotice('Tus correcciones guardadas fueron eliminadas.');
    } catch {
      knowledgeClearYesBtn.disabled = false;
      showDockNotice('No se pudo limpiar la memoria en este momento.');
    }
  });
}

// ── Modal Ajustes BYOK (localStorage) ────────────────────────────────────────
const settingsOpenBtn = $('settings-open-btn');
const settingsModalBackdrop = $('settings-modal-backdrop');
const settingsCloseBtn = $('settings-close-btn');
const settingsForm = $('settings-form');
const settingsClearBtn = $('settings-clear-btn');
const byokActiveCount = $('byok-active-count');
const byokGeminiInput = $('byok-gemini-input');
const byokGroqInput = $('byok-groq-input');
const byokOpenRouterInput = $('byok-openrouter-input');
const byokGeminiStatus = $('byok-gemini-status');
const byokGroqStatus = $('byok-groq-status');
const byokOpenRouterStatus = $('byok-openrouter-status');

function syncByokStatusUI() {
  const keys = loadByokKeys();
  const pairs = [
    [byokGeminiInput, byokGeminiStatus, keys.geminiKey],
    [byokGroqInput, byokGroqStatus, keys.groqKey],
    [byokOpenRouterInput, byokOpenRouterStatus, keys.openrouterKey],
  ];

  let count = 0;
  pairs.forEach(([inputEl, statusEl, val]) => {
    const hasVal = Boolean(val);
    if (hasVal) count++;
    if (inputEl && document.activeElement !== inputEl) {
      inputEl.value = val;
    }
    if (statusEl) {
      statusEl.textContent = hasVal ? 'Guardada en este navegador' : 'Usando servidor / Sin clave';
      statusEl.classList.toggle('saved', hasVal);
    }
  });

  if (byokActiveCount) {
    byokActiveCount.textContent = count > 0 ? `${count}/3` : 'BYOK';
  }
}

function openSettingsModal() {
  if (!settingsModalBackdrop) return;
  syncByokStatusUI();
  settingsModalBackdrop.hidden = false;
  if (window.innerWidth <= 768) setSidebarOpen(false);
  if (byokGeminiInput) byokGeminiInput.focus();
}

function closeSettingsModal() {
  if (!settingsModalBackdrop) return;
  settingsModalBackdrop.hidden = true;
  if (settingsOpenBtn) settingsOpenBtn.focus();
}

if (settingsOpenBtn) {
  settingsOpenBtn.addEventListener('click', openSettingsModal);
}
if (settingsCloseBtn) {
  settingsCloseBtn.addEventListener('click', closeSettingsModal);
}
if (settingsModalBackdrop) {
  settingsModalBackdrop.addEventListener('click', (e) => {
    if (e.target === settingsModalBackdrop) closeSettingsModal();
  });
}

document.querySelectorAll('.settings-toggle-vis-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const targetId = btn.getAttribute('data-target');
    const inputEl = targetId ? $(targetId) : null;
    if (!inputEl) return;
    const isHidden = inputEl.type === 'password';
    inputEl.type = isHidden ? 'text' : 'password';
    btn.textContent = isHidden ? 'Ocultar' : 'Ver';
  });
});

if (settingsForm) {
  settingsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    saveByokKeys({
      geminiKey: byokGeminiInput ? byokGeminiInput.value : '',
      groqKey: byokGroqInput ? byokGroqInput.value : '',
      openrouterKey: byokOpenRouterInput ? byokOpenRouterInput.value : '',
    });
    syncByokStatusUI();
    closeSettingsModal();
    await fetchHealth();
    showDockNotice('Ajustes BYOK guardados en este navegador.');
  });
}

if (settingsClearBtn) {
  settingsClearBtn.addEventListener('click', async () => {
    clearByokKeys();
    if (byokGeminiInput) byokGeminiInput.value = '';
    if (byokGroqInput) byokGroqInput.value = '';
    if (byokOpenRouterInput) byokOpenRouterInput.value = '';
    syncByokStatusUI();
    await fetchHealth();
    showDockNotice('Claves BYOK eliminadas del navegador.');
  });
}

// ── Boot Initialization ──────────────────────────────────────────────────────
syncByokStatusUI();
fetchHealth();
fetchKnowledgeCount();
startTypewriter();
fetchSessions().then(() => {
  if (activeSessionId && !isSessionDeleted(activeSessionId)) {
    const savedTitle = localStorage.getItem('nova_session_title') || 'Consulta anterior';
    loadSessionHistory({ session_id: activeSessionId, title: savedTitle });
  } else {
    startNewChat();
  }
});
fetchTelemetry();
setInterval(fetchTelemetry, 8000);

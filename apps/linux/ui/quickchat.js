// Pure stream helpers stay above browser bindings so the Node regression test can exercise the
// Gateway-compatible assembler without constructing a WebView.
function chatMessageText(message) {
  const content = message?.content;
  if (Array.isArray(content)) {
    const textBlocks = content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text);
    if (textBlocks.length > 0) {
      return textBlocks.join("\n\n");
    }
  }
  // Match the Control UI fallback contract in ui/src/lib/chat/message-extract.ts: typed content
  // blocks, then plain-string content, then top-level message.text.
  if (typeof content === "string") {
    return content;
  }
  return typeof message?.text === "string" ? message.text : Array.isArray(content) ? "" : null;
}

function assembleChatDelta(currentText, payload) {
  const snapshot = chatMessageText(payload?.message);
  if (snapshot !== null) {
    return snapshot;
  }
  if (typeof payload?.deltaText !== "string") {
    return currentText;
  }
  return payload.replace === true
    ? payload.deltaText
    : currentText === null ? null : `${currentText}${payload.deltaText}`;
}

const INLINE_WIDGET_DOCUMENTS_PATH = "/__openclaw__/canvas/documents";
const INLINE_WIDGET_MIN_HEIGHT = 160;
const INLINE_WIDGET_MAX_HEIGHT = 1200;
const INLINE_WIDGET_VIEWPORT_MAX_HEIGHT = 160;
const CANVAS_SURFACE_REFRESH_INTERVAL_MS = 8 * 60 * 1_000;
const CANVAS_SURFACE_REFRESH_RETRY_MS = 5_000;

function decodeRepeatedly(raw) {
  let value = raw;
  for (let index = 0; index < 8; index += 1) {
    let decoded;
    try {
      decoded = decodeURIComponent(value);
    } catch {
      return null;
    }
    if (decoded === value) {
      return decoded;
    }
    value = decoded;
  }
  return null;
}

function decodePathSegments(path) {
  const encoded = path.split("/");
  if (encoded[0] !== "" || encoded.slice(1).some((segment) => !segment)) {
    return null;
  }
  const segments = encoded.slice(1).map(decodeRepeatedly);
  if (segments.some((segment) =>
    segment === null || segment === "." || segment === ".." ||
    segment.includes("/") || segment.includes("\\"))) {
    return null;
  }
  return segments;
}

function canonicalInlineWidgetTarget(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const target = raw.trim();
  if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\")) {
    return null;
  }
  const path = target.split(/[?#]/u, 1)[0];
  if (!path.startsWith(`${INLINE_WIDGET_DOCUMENTS_PATH}/`)) {
    return null;
  }
  if (!decodePathSegments(path)) {
    return null;
  }
  try {
    const parsed = new URL(target, "http://openclaw.invalid");
    return parsed.origin === "http://openclaw.invalid" && parsed.pathname === path ? target : null;
  } catch {
    return null;
  }
}

function boundedWidgetKey(raw) {
  if (new TextEncoder().encode(raw).length <= 200) {
    return raw;
  }
  let hash = 2166136261;
  for (const character of raw) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `widget-${hash.toString(16).padStart(8, "0")}`;
}

function coerceInlineWidgetPreview(block) {
  const preview = block?.type === "canvas" ? block.preview : null;
  if (
    !preview ||
    preview.kind !== "canvas" ||
    preview.surface !== "assistant_message" ||
    preview.render !== "url" ||
    !["scripts", "strict"].includes(preview.sandbox)
  ) {
    return null;
  }
  const target = canonicalInlineWidgetTarget(preview.url);
  if (!target) {
    return null;
  }
  const preferredHeight = Number.isFinite(preview.preferredHeight)
    ? Math.min(
        Math.max(Math.trunc(preview.preferredHeight), INLINE_WIDGET_MIN_HEIGHT),
        INLINE_WIDGET_MAX_HEIGHT,
      )
    : 320;
  return {
    key: boundedWidgetKey(
      typeof preview.viewId === "string" && preview.viewId.trim() ? preview.viewId.trim() : target,
    ),
    title: typeof preview.title === "string" && preview.title.trim() ? preview.title.trim() : "Widget",
    target,
    preferredHeight,
    sandbox: preview.sandbox,
  };
}

function chatMessageWidgets(message) {
  const role = typeof message?.role === "string" ? message.role.trim().toLowerCase() : null;
  if (role !== "assistant" || !Array.isArray(message?.content)) {
    return [];
  }
  const emitted = new Set();
  return message.content
    .map(coerceInlineWidgetPreview)
    .filter(Boolean)
    .map((widget) => {
      let key = widget.key;
      let suffix = 2;
      while (emitted.has(key)) {
        key = `${widget.key}-${suffix}`;
        suffix += 1;
      }
      emitted.add(key);
      return key === widget.key ? widget : Object.assign({}, widget, { key });
    });
}

function isLoopbackHostname(rawHostname) {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "::1") {
    return true;
  }
  const octets = hostname.split(".");
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((octet) => /^\d{1,3}$/u.test(octet) && Number(octet) <= 255)
  );
}

function resolveInlineWidgetUrl(rawSurfaceUrl, rawTarget) {
  const target = canonicalInlineWidgetTarget(rawTarget);
  if (!target || typeof rawSurfaceUrl !== "string") {
    return null;
  }
  let surface;
  try {
    surface = new URL(rawSurfaceUrl.trim());
  } catch {
    return null;
  }
  const secureTransport =
    surface.protocol === "https:" ||
    (surface.protocol === "http:" && isLoopbackHostname(surface.hostname));
  if (
    !secureTransport ||
    surface.username ||
    surface.password ||
    surface.search ||
    surface.hash
  ) {
    return null;
  }
  const segments = decodePathSegments(surface.pathname);
  if (
    !segments ||
    segments.length < 3 ||
    segments.at(-3) !== "__openclaw__" ||
    segments.at(-2) !== "cap" ||
    !segments.at(-1)
  ) {
    return null;
  }
  return `${surface.origin}${surface.pathname}${target}`;
}

const tauri = window["__TAURI__"];
const { invoke } = tauri.core;
const { listen } = tauri.event;
const rendererSessionId =
  globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const rendererEpoch = Math.max(
  1,
  Math.trunc((globalThis.performance?.timeOrigin ?? Date.now()) * 1_000),
);

const elements = {
  agentAvatar: document.querySelector("#agent-avatar"),
  agentChip: document.querySelector("#agent-chip"),
  agentList: document.querySelector("#agent-list"),
  agentMenu: document.querySelector("#agent-menu"),
  composer: document.querySelector("#composer"),
  input: document.querySelector("#message"),
  reply: document.querySelector("#reply"),
  replyAgentName: document.querySelector("#reply-agent-name"),
  replyPrompt: document.querySelector("#reply-prompt"),
  replyError: document.querySelector("#reply-error"),
  replyScroll: document.querySelector("#reply-scroll"),
  replyState: document.querySelector("#reply-state"),
  replyText: document.querySelector("#reply-text"),
  replyThinking: document.querySelector("#reply-thinking"),
  replyWidgets: document.querySelector("#reply-widgets"),
  send: document.querySelector("#send"),
  sendIcon: document.querySelector("#send-icon"),
  toggleReply: document.querySelector("#toggle-reply"),
  openDashboard: document.querySelector("#open-dashboard"),
  shortcutCapture: document.querySelector("#shortcut-capture"),
  shortcutError: document.querySelector("#shortcut-error"),
  shortcutReset: document.querySelector("#shortcut-reset"),
  shortcutSettings: document.querySelector("#shortcut-settings"),
  shortcutSettingsButton: document.querySelector("#shortcut-settings-button"),
  shortcutValue: document.querySelector("#shortcut-value"),
  status: document.querySelector("#status"),
};

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let agents = [];
let activeIdentity;
let draftRecipient;
let selectingAgent = false;
let identityRequestSequence = 0;
let sending = false;
let draftStopTarget = null;
let accepted = false;
let hiding = false;
let hideTimer = null;
let acceptedTimer = null;
let visibilitySequence = 0;
let rendererAdmission = null;
let popoverSequence = 0;

let sendError = "";
let gatewayState = "down";
let gatewayGeneration = null;
let gatewayNotice = "";
let canvasSurfaceUrl = null;
let canvasSurfaceObservedUrl = null;
let canvasSurfaceRefreshedAt = 0;
let canvasSurfaceRetryAt = 0;
let canvasSurfaceRefreshPromise = null;
let canvasSurfaceRetryTimer = null;
let gatewayDisconnectSequence = 0;
let openPopover = null;
let menuIndex = 0;
let capturingShortcut = false;
let activeReply = null;
let replyExpanded = false;
let disclosureRevision = 0;
let pendingChatEvents = [];
let pendingChatTarget = null;
let pendingChatOverflow = false;

const MAX_PENDING_CHAT_EVENTS = 64;

function clearPendingChat() {
  pendingChatEvents = [];
  pendingChatTarget = null;
  pendingChatOverflow = false;
}

function friendlyError(error, fallback = "Could not send the message.") {
  if (typeof error === "string") {
    return error;
  }
  return error?.message || fallback;
}

function setError(message = "") {
  elements.status.textContent = message;
  elements.composer.classList.toggle("has-error", Boolean(message));
}

const GATEWAY_STATUS_MESSAGES = new Map([
  ["pairing-required", "Approve this device in OpenClaw (Nodes)"],
  ["credential-required", "Gateway requires a credential — open OpenClaw on the gateway host"],
  ["tls-failure", "Gateway TLS trust failed — check the certificate fingerprint"],
]);

function renderStatus() {
  if (gatewayState === "up") {
    setError(sendError);
    return;
  }
  const fallback = GATEWAY_STATUS_MESSAGES.get(gatewayState) || "Gateway unreachable — retrying";
  setError(gatewayState === "tls-failure" ? fallback : gatewayNotice || fallback);
}

function setGatewayState(payload) {
  if (!Number.isSafeInteger(payload?.gatewayGeneration) ||
      (gatewayGeneration !== null && payload.gatewayGeneration < gatewayGeneration)) {
    return;
  }
  const ownerChanged = gatewayGeneration !== payload.gatewayGeneration;
  gatewayGeneration = payload.gatewayGeneration;
  const wasUp = gatewayState === "up";
  gatewayState = payload?.state || "down";
  gatewayNotice = typeof payload?.notice === "string" ? payload.notice : "";
  if (typeof payload?.accent === "string") {
    document.documentElement.style.setProperty("--accent", payload.accent);
  } else {
    document.documentElement.style.removeProperty("--accent");
  }
  const nextCanvasSurfaceUrl =
    gatewayState === "up" && typeof payload?.canvasSurfaceUrl === "string"
      ? payload.canvasSurfaceUrl
      : null;
  if (ownerChanged || nextCanvasSurfaceUrl !== canvasSurfaceObservedUrl) {
    canvasSurfaceObservedUrl = nextCanvasSurfaceUrl;
    canvasSurfaceUrl = nextCanvasSurfaceUrl;
    canvasSurfaceRefreshedAt = nextCanvasSurfaceUrl ? Date.now() : 0;
    canvasSurfaceRetryAt = 0;
    window.clearTimeout(canvasSurfaceRetryTimer);
    canvasSurfaceRetryTimer = null;
    canvasSurfaceRefreshPromise = null;
  }
  if (ownerChanged || gatewayState !== "up") {
    gatewayDisconnectSequence += 1;
    terminalizeDisconnectedReply();
  }
  renderStatus();
  updateSendButton();
  if (activeReply?.widgets.length) {
    renderReplyWidgets();
  }
  if (gatewayState === "up" && (!wasUp || ownerChanged)) {
    if (activeReply?.pendingSilentFinal) {
      const final = activeReply.pendingSilentFinal;
      activeReply.pendingSilentFinal = null;
      void applyChatEvent(final);
    }
    recoverDisconnectedReply();
    void refreshAgents();
  }
}

function isSendBlocked(message) {
  return gatewayState !== "up" || !message || selectingAgent || sending || accepted ||
    (activeReply !== null && !activeReply.terminalState && message.toLowerCase() !== "/stop");
}

function updateSendButton() {
  const streaming = activeReply !== null && !activeReply.terminalState;
  elements.send.disabled = activeIdentity === null || isSendBlocked(elements.input.value.trim());
  elements.send.classList.toggle("sending", sending);
  elements.send.classList.toggle("accepted", accepted);
  elements.sendIcon.textContent = sending ? "" : accepted ? "✓" : "↑";
  elements.input.readOnly = sending || accepted;
  elements.agentChip.disabled = sending || accepted || selectingAgent || streaming;
}

function nameHue(name) {
  let hash = 0;
  for (const character of name) {
    hash = (hash * 31 + character.codePointAt(0)) >>> 0;
  }
  return hash % 360;
}

function renderAvatarFallback(target, identity) {
  const name = identity?.name?.trim() || identity?.id?.trim() || "Agent";
  const initial = [...name][0]?.toUpperCase() || "A";
  target.replaceChildren(document.createTextNode(identity?.emoji?.trim() || initial));
}

function renderAvatar(target, identity) {
  const name = identity?.name?.trim() || identity?.id?.trim() || "Agent";
  target.style.setProperty("--agent-hue", nameHue(name));
  const avatarUrl = identity?.avatarUrl?.trim();
  if (!avatarUrl || !/^(?:https?:|data:)/i.test(avatarUrl)) {
    renderAvatarFallback(target, identity);
    return;
  }
  const image = document.createElement("img");
  image.alt = "";
  image.draggable = false;
  image.addEventListener("error", () => {
    if (target.contains(image)) {
      renderAvatarFallback(target, identity);
    }
  });
  image.src = avatarUrl;
  target.replaceChildren(image);
}

function resetAccepted() {
  window.clearTimeout(acceptedTimer);
  acceptedTimer = null;
  accepted = false;
}

function clearReply() {
  activeReply = null;
  replyExpanded = false;
  resetReplyPresentation("");
  elements.replyThinking.hidden = true;
  scheduleWidgetSync();
}

function resetReplyPresentation(prompt) {
  renderReplyPresentation();
  elements.reply.classList.remove("has-error", "has-widgets", "is-terminal");
  elements.replyError.textContent = "";
  elements.replyState.textContent = "";
  elements.replyText.textContent = "";
  elements.replyPrompt.textContent = prompt;
  elements.replyWidgets.replaceChildren();
  elements.replyWidgets.hidden = true;
}

function renderReplyPresentation() {
  const expanded = activeReply !== null && replyExpanded;
  elements.reply.hidden = !expanded;
  elements.composer.classList.toggle("has-reply", expanded);
  elements.toggleReply.disabled = activeReply === null;
  elements.toggleReply.setAttribute("aria-expanded", String(expanded));
  elements.toggleReply.setAttribute("aria-label", expanded ? "Collapse reply" : "Expand reply");
  elements.toggleReply.title = expanded ? "Collapse reply" : "Expand reply";
}

function toggleReply() {
  if (!activeReply) return;
  disclosureRevision += 1;
  replyExpanded = !replyExpanded;
  closePopover(false, false);
  renderReplyPresentation();
  void invoke("quickchat_set_expanded", { expanded: replyExpanded });
  scheduleWidgetSync();
  elements.input.focus();
}

function scrollReplyToEnd() {
  window.requestAnimationFrame(() => {
    elements.replyScroll.scrollTop = elements.replyScroll.scrollHeight;
  });
}

function renderReplyText() {
  // Deliberately plain text: this small native surface avoids a Markdown dependency and preserves
  // whitespace, leaving Markdown punctuation visible instead of interpreting agent output.
  elements.replyText.textContent = activeReply?.text || "";
  if (activeReply?.widgets.length) {
    scheduleWidgetSync();
  }
  scrollReplyToEnd();
}

function canvasSurfaceNeedsRefresh() {
  const now = Date.now();
  return (
    Boolean(canvasSurfaceObservedUrl) &&
    now >= canvasSurfaceRetryAt &&
    (!canvasSurfaceUrl || now - canvasSurfaceRefreshedAt >= CANVAS_SURFACE_REFRESH_INTERVAL_MS)
  );
}

function scheduleCanvasSurfaceRetry() {
  window.clearTimeout(canvasSurfaceRetryTimer);
  if (!activeReply?.widgets.length || !canvasSurfaceObservedUrl) {
    canvasSurfaceRetryTimer = null;
    return;
  }
  const delay = Math.max(0, canvasSurfaceRetryAt - Date.now());
  canvasSurfaceRetryTimer = window.setTimeout(() => {
    canvasSurfaceRetryTimer = null;
    if (canvasSurfaceNeedsRefresh()) {
      void refreshCanvasSurface();
    }
  }, delay);
}

function refreshCanvasSurface() {
  if (canvasSurfaceRefreshPromise) {
    return canvasSurfaceRefreshPromise;
  }
  const requestedObservedUrl = canvasSurfaceObservedUrl;
  const requestedGeneration = gatewayGeneration;
  if (!requestedObservedUrl || Date.now() < canvasSurfaceRetryAt) {
    return Promise.resolve(canvasSurfaceUrl);
  }
  const settle = (refreshed) => {
    if (gatewayGeneration !== requestedGeneration ||
        canvasSurfaceObservedUrl !== requestedObservedUrl ||
        canvasSurfaceRefreshPromise !== pending) {
      return canvasSurfaceUrl;
    }
    const next = refreshed?.gatewayGeneration === requestedGeneration &&
      typeof refreshed.canvasSurfaceUrl === "string" && refreshed.canvasSurfaceUrl.trim()
      ? refreshed.canvasSurfaceUrl : null;
    if (next) {
      canvasSurfaceObservedUrl = next;
      canvasSurfaceUrl = next;
      canvasSurfaceRefreshedAt = Date.now();
      canvasSurfaceRetryAt = 0;
    } else {
      canvasSurfaceUrl = null;
      canvasSurfaceRetryAt = Date.now() + CANVAS_SURFACE_REFRESH_RETRY_MS;
    }
    return canvasSurfaceUrl;
  };
  const pending = invoke("quickchat_refresh_widget_surface", {
    gatewayGeneration: requestedGeneration,
    observedUrl: requestedObservedUrl,
  })
    .then(settle)
    .catch(() => settle(null))
    .finally(() => {
      if (gatewayGeneration !== requestedGeneration || canvasSurfaceRefreshPromise !== pending) {
        return;
      }
      canvasSurfaceRefreshPromise = null;
      if (activeReply?.widgets.length) {
        renderReplyWidgets();
      }
      if (
        activeReply?.widgets.length &&
        canvasSurfaceObservedUrl &&
        (!canvasSurfaceUrl || canvasSurfaceNeedsRefresh())
      ) {
        scheduleCanvasSurfaceRetry();
      }
    });
  canvasSurfaceRefreshPromise = pending;
  return canvasSurfaceRefreshPromise;
}

let widgetSyncScheduled = false;
let widgetSyncPromise = null;
let pendingWidgetSync = null;
let widgetSyncSequence = 0;

function widgetSyncIsCurrent(snapshot) {
  return !hiding &&
    snapshot.generation === visibilitySequence &&
    snapshot.sessionId === rendererSessionId &&
    snapshot.rendererEpoch === rendererEpoch &&
    snapshot.gatewayGeneration !== null &&
    snapshot.gatewayGeneration === gatewayGeneration &&
    snapshot.surfaceUrl === canvasSurfaceUrl;
}

function drainWidgetSync() {
  if (widgetSyncPromise || !pendingWidgetSync) {
    return;
  }
  const pending = (async () => {
    while (pendingWidgetSync) {
      const snapshot = pendingWidgetSync;
      const sequence = widgetSyncSequence;
      pendingWidgetSync = null;
      if (!widgetSyncIsCurrent(snapshot)) {
        continue;
      }
      try {
        await invoke("quickchat_sync_widgets", snapshot);
      } catch (error) {
        if (sequence === widgetSyncSequence && widgetSyncIsCurrent(snapshot)) {
          sendError = friendlyError(error, "Could not render the widget.");
          renderStatus();
        }
      }
    }
  })();
  widgetSyncPromise = pending;
  void pending.finally(() => {
    if (widgetSyncPromise === pending) {
      widgetSyncPromise = null;
      drainWidgetSync();
    }
  });
}

function scheduleWidgetSync() {
  // An upcoming frame supersedes even a captured snapshot waiting behind native work.
  widgetSyncSequence += 1;
  pendingWidgetSync = null;
  if (widgetSyncScheduled) {
    return;
  }
  widgetSyncScheduled = true;
  window.requestAnimationFrame(() => {
    widgetSyncScheduled = false;
    const widgets = activeReply?.widgets || [];
    const activeKey = activeReply?.activeWidgetKey ?? null;
    const host = elements.replyWidgets.querySelector(".inline-widget-host");
    const measured = host?.getBoundingClientRect();
    if (activeReply && !elements.reply.hidden && measured?.width > 0 && measured.height > 0) {
      activeReply.widgetRect = {
        x: measured.x, y: measured.y, width: measured.width, height: measured.height,
      };
    }
    // Native child WebViews retain their document state while the reply is collapsed.
    const rect = activeReply?.widgetRect;
    const layouts = [];
    const owner = gatewayGeneration;
    const surface = canvasSurfaceUrl;
    if (activeReply?.gatewayGeneration === owner && gatewayState === "up" &&
        rect && rect.width > 0 && rect.height > 0) {
      for (const widget of widgets) {
        const url = resolveInlineWidgetUrl(surface, widget.target);
        if (!url) {
          continue;
        }
        layouts.push({
          key: widget.key,
          url,
          sandbox: widget.sandbox,
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          visible: widget.key === activeKey && !openPopover && !elements.reply.hidden,
        });
      }
    }
    pendingWidgetSync = {
      widgets: layouts,
      hasWidgets: widgets.length > 0,
      expanded: !elements.reply.hidden || Boolean(openPopover),
      sessionId: rendererSessionId,
      rendererEpoch,
      generation: visibilitySequence,
      gatewayGeneration: owner,
      surfaceUrl: surface,
    };
    drainWidgetSync();
  });
}

function renderReplyWidgets() {
  elements.replyWidgets.replaceChildren();
  const widgets = activeReply?.widgets || [];
  elements.replyWidgets.hidden = widgets.length === 0;
  elements.reply.classList.toggle("has-widgets", widgets.length > 0);
  if (widgets.length === 0) {
    scheduleWidgetSync();
    return;
  }

  const activeKey = widgets.some((widget) => widget.key === activeReply.activeWidgetKey)
    ? activeReply.activeWidgetKey
    : widgets[0].key;
  activeReply.activeWidgetKey = activeKey;
  if (widgets.length > 1) {
    const tabs = document.createElement("div");
    tabs.className = "inline-widget-tabs";
    for (const widget of widgets) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "inline-widget-tab";
      tab.classList.toggle("active", widget.key === activeKey);
      tab.textContent = widget.title;
      tab.addEventListener("click", () => {
        if (activeReply?.widgets.some((candidate) => candidate.key === widget.key)) {
          activeReply.activeWidgetKey = widget.key;
          renderReplyWidgets();
        }
      });
      tabs.append(tab);
    }
    elements.replyWidgets.append(tabs);
  }

  const widget = widgets.find((candidate) => candidate.key === activeKey) ?? widgets[0];
  const card = document.createElement("section");
  card.className = "inline-widget";
  card.dataset.widgetKey = widget.key;
  const title = document.createElement("div");
  title.className = "inline-widget-title";
  title.textContent = widget.title;
  card.append(title);

  if (activeReply.gatewayGeneration !== gatewayGeneration ||
      !resolveInlineWidgetUrl(canvasSurfaceUrl, widget.target)) {
    const unavailable = document.createElement("div");
    unavailable.className = "inline-widget-unavailable";
    unavailable.textContent = "Widget unavailable until the Gateway reconnects.";
    card.append(unavailable);
  } else {
    const host = document.createElement("div");
    host.className = "inline-widget-host";
    host.style.height = `${Math.min(widget.preferredHeight, INLINE_WIDGET_VIEWPORT_MAX_HEIGHT)}px`;
    card.append(host);
  }
  elements.replyWidgets.append(card);
  scheduleWidgetSync();
  scrollReplyToEnd();
}

function updateReplyWidgets(message) {
  if (!Array.isArray(message?.content)) {
    return;
  }
  const role = typeof message?.role === "string" ? message.role.trim().toLowerCase() : null;
  if (role !== "assistant") {
    return;
  }
  const widgets = chatMessageWidgets(message);
  const changed = JSON.stringify(widgets) !== JSON.stringify(activeReply?.widgets || []);
  if (activeReply && changed) {
    activeReply.widgets = widgets;
    if (!widgets.some((widget) => widget.key === activeReply.activeWidgetKey)) {
      activeReply.activeWidgetKey = widgets[0]?.key ?? null;
    }
    if (widgets.length && canvasSurfaceNeedsRefresh()) {
      const refresh = refreshCanvasSurface();
      canvasSurfaceUrl = null;
      renderReplyWidgets();
      void refresh;
    } else {
      renderReplyWidgets();
    }
  }
}

function terminalizeDisconnectedReply() {
  if (!activeReply || activeReply.terminalState) {
    return;
  }
  // Chat events are not replayed after a socket gap. Unlock the composer instead of leaving a
  // reply waiting forever for a terminal frame that may have been lost while disconnected.
  activeReply.terminalState = "disconnected";
  elements.replyThinking.hidden = true;
  elements.reply.classList.add("has-error", "is-terminal");
  elements.replyState.textContent = "Interrupted";
  elements.replyError.textContent = "Connection lost before the reply completed.";
  scrollReplyToEnd();
}

function chatRunMatches(target, payload) {
  return Boolean(target) &&
    payload?.gatewayGeneration === target.gatewayGeneration &&
    payload?.runId === target.runId && payload?.sessionKey === target.sessionKey &&
    (target.agentId == null || payload?.agentId === target.agentId);
}

function startReply(target, prompt, expanded) {
  activeReply = {
    runId: target.runId,
    gatewayGeneration: target.gatewayGeneration,
    sessionKey: target.sessionKey,
    agentId: typeof target.agentId === "string" ? target.agentId : null,
    terminalState: null,
    text: null,
    textIncomplete: false,
    widgets: [],
    activeWidgetKey: null,
    widgetRect: null,
  };
  replyExpanded = expanded;
  resetReplyPresentation(prompt);
  elements.replyThinking.textContent = reducedMotion.matches ? "…" : "Thinking…";
  elements.replyThinking.hidden = false;
  elements.replyAgentName.textContent = target.agentName;
  void invoke("quickchat_set_expanded", { expanded });
  scheduleWidgetSync();
}

async function applyChatEvent(payload, confirmedSilent = false) {
  if (!activeReply) {
    return;
  }
  // The chat.send ACK owns this reply. Exact runId equality is primary; the routing target remains
  // a secondary guard so concurrent turns from other surfaces never enter this reply area.
  if (activeReply.gatewayGeneration !== gatewayGeneration || !chatRunMatches(activeReply, payload)) {
    return;
  }
  if (activeReply.terminalState) {
    const resumesStream = payload.state === "delta" && assembleChatDelta(null, payload) !== null;
    if (activeReply.terminalState !== "disconnected" ||
        (!resumesStream && !["final", "aborted", "error"].includes(payload.state))) {
      return;
    }
    if (!confirmedSilent && payload.state === "final" && assembleChatDelta(null, payload) === null) {
      // An omitted message alone cannot distinguish silence from text missed during the gap.
      if (payload.message !== undefined || payload.deltaText !== undefined) return;
      // The replacement socket delivers events while its startup requests are still pending.
      if (gatewayState !== "up") {
        activeReply.pendingSilentFinal = payload;
        return;
      }
      const reply = activeReply;
      const silent = await invoke("quickchat_confirm_silent_reply", {
        runId: reply.runId,
        gatewayGeneration: reply.gatewayGeneration,
      }).catch(() => false);
      if (!silent || activeReply !== reply || reply.gatewayGeneration !== gatewayGeneration ||
          reply.terminalState !== "disconnected") return;
    }
    elements.reply.classList.remove("has-error");
    elements.replyError.textContent = "";
    if (resumesStream) {
      activeReply.terminalState = null;
      elements.reply.classList.remove("is-terminal");
      elements.replyState.textContent = "";
      updateSendButton();
    }
  }

  activeReply.textIncomplete ||= payload.missingTextBaseline === true;
  updateReplyWidgets(payload?.message);
  const hasTextUpdate =
    typeof payload?.deltaText === "string" || chatMessageText(payload?.message) !== null;
  if (hasTextUpdate) {
    const nextText = assembleChatDelta(activeReply.text, payload);
    if (nextText !== null) {
      activeReply.text = nextText;
      activeReply.textIncomplete = false;
      renderReplyText();
    } else if (payload.deltaText) {
      activeReply.textIncomplete = true;
    }
  }

  if (payload?.state === "delta") {
    elements.replyThinking.hidden = true;
    return;
  }
  if (!["final", "aborted", "error"].includes(payload?.state)) {
    return;
  }

  activeReply.terminalState = payload.state;
  elements.replyThinking.hidden = true;
  elements.reply.classList.add("is-terminal");
  if (payload.state === "final") {
    if (activeReply.textIncomplete) {
      elements.reply.classList.add("has-error");
      elements.replyState.textContent = "Incomplete";
      elements.replyError.textContent = "Reply text is incomplete. Open OpenClaw to recover it.";
    } else {
      elements.replyState.textContent = "";
    }
  } else if (payload.state === "aborted") {
    activeReply.text = `${activeReply.text || ""}${activeReply.text ? "\n\n" : ""}(stopped)`;
    elements.replyState.textContent = "Stopped";
    renderReplyText();
  } else {
    elements.reply.classList.add("has-error");
    elements.replyState.textContent = "Error";
    elements.replyError.textContent =
      typeof payload.errorMessage === "string" && payload.errorMessage.trim()
        ? window.plainTextProviderRejection(payload.errorMessage)
        : "Gateway reply failed.";
    scrollReplyToEnd();
  }
  updateSendButton();
}

function recoverDisconnectedReply() {
  const reply = activeReply;
  if (reply?.terminalState !== "disconnected" || reply.gatewayGeneration !== gatewayGeneration ||
      gatewayState !== "up") {
    return;
  }
  void invoke("quickchat_recover_reply", { runId: reply.runId }).then((messages) => {
    if (activeReply === reply && reply.terminalState === "disconnected" &&
        reply.gatewayGeneration === gatewayGeneration) {
      applyRecoveredReply(reply, messages);
    }
  }).catch(() => {}); // Without a complete snapshot, keep the interruption and the editable draft.
}

function applyRecoveredReply(result, messages) {
  if (!Array.isArray(messages)) {
    throw new Error("The completed reply could not be recovered.");
  }
  if (messages.length === 0) {
    // The Gateway confirmed silence. There is no history snapshot to replace buffered text.
    applyChatEvent({ ...result, state: "final" }, true);
    return;
  }
  const last = messages[messages.length - 1];
  const failure = last.openclawRunError;
  const stopped = last.openclawAbort?.aborted === true;
  const stoppedSnapshot = stopped && last.quickChatSourceReply !== true;
  const content = [];
  for (const message of messages) {
    if (failure && message === last) {
      continue;
    }
    const text = chatMessageText(message);
    // The saved stop is a snapshot of the stream, including its earlier commentary.
    if (text && (!stoppedSnapshot || message === last || message.quickChatSourceReply === true)) {
      content.push({ type: "text", text });
    }
    if (Array.isArray(message.content)) {
      content.push(...message.content.filter((block) => block?.type === "canvas"));
    }
  }
  if (activeReply?.textIncomplete) {
    activeReply.terminalState = null;
    elements.reply.classList.remove("has-error");
    elements.replyError.textContent = "";
  }
  applyChatEvent({
    gatewayGeneration: result.gatewayGeneration,
    sessionKey: result.sessionKey,
    agentId: result.agentId,
    runId: result.runId,
    state: failure ? "error" : stopped ? "aborted" : "final",
    errorMessage: failure?.desktopSummary || failure?.summary,
    message: failure && content.length === 0 ? undefined : { role: "assistant", content },
  });
}

function prepareChatSend(payload) {
  if (!sending || payload?.gatewayGeneration !== gatewayGeneration ||
      typeof payload.runId !== "string" || !payload.runId ||
      typeof payload.sessionKey !== "string" || !payload.sessionKey) {
    return;
  }
  pendingChatTarget = payload;
  pendingChatEvents = pendingChatEvents.filter((event) => chatRunMatches(payload, event));
}

function handleChatEvent(payload) {
  if (sending && !chatRunMatches(activeReply, payload)) {
    // The Gateway may stream before the chat.send ack reaches invoke; replay only after the native
    // command returns the accepted routing target, then apply the same session/run filters.
    if (pendingChatTarget && !chatRunMatches(pendingChatTarget, payload)) {
      return;
    }
    const previousIndex = pendingChatEvents.findIndex((event) =>
      event.gatewayGeneration === payload?.gatewayGeneration &&
      event.runId === payload?.runId && event.sessionKey === payload?.sessionKey &&
      event.agentId === payload?.agentId);
    const previous = pendingChatEvents[previousIndex];
    if (["final", "error", "aborted"].includes(previous?.state)) {
      return;
    }
    const text = assembleChatDelta(chatMessageText(previous?.message), payload);
    const message = payload?.message ?? previous?.message;
    const buffered = {
      ...payload,
      missingTextBaseline: text === null &&
        (previous?.missingTextBaseline === true || Boolean(payload?.deltaText)),
      message: text === null ? message : {
        ...message,
        role: message?.role ?? "assistant",
        content: [
          { type: "text", text },
          ...(Array.isArray(message?.content)
            ? message.content.filter((block) => block?.type !== "text") : []),
        ],
      },
    };
    if (previousIndex !== -1) {
      pendingChatEvents.splice(previousIndex, 1);
    }
    if (pendingChatEvents.length === MAX_PENDING_CHAT_EVENTS) {
      pendingChatEvents.shift();
      pendingChatOverflow = true;
    }
    pendingChatEvents.push(buffered);
    return;
  }
  applyChatEvent(payload);
}

function renderIdentity(identity) {
  const name = identity?.name?.trim() || "Agent";
  activeIdentity = identity;
  if (elements.input.value.trim()) draftRecipient ??= identity?.recipient;
  renderAvatar(elements.agentAvatar, identity === null ? { name: "?" } : identity);
  elements.agentChip.title = identity === null ? "Choose agent" : name;
  elements.input.placeholder = identity === null ? "Choose an agent to send" : `Message ${name}`;
  updateSendButton();
  renderAgentList();
}

function renderAgentList() {
  elements.agentList.replaceChildren();
  for (const [index, agent] of agents.entries()) {
    const option = document.createElement("button");
    option.className = "agent-option";
    option.type = "button";
    option.dataset.agentId = agent.id;
    option.setAttribute("role", "menuitemradio");
    const active = agent.id === activeIdentity?.id;
    option.setAttribute("aria-checked", String(active));
    option.tabIndex = index === menuIndex ? 0 : -1;

    const avatar = document.createElement("span");
    avatar.className = "agent-avatar-mini";
    avatar.setAttribute("aria-hidden", "true");
    renderAvatar(avatar, agent);
    const name = document.createElement("span");
    name.className = "agent-option-name";
    name.textContent = agent.name;
    const check = document.createElement("span");
    check.className = "agent-check";
    check.setAttribute("aria-hidden", "true");
    check.textContent = active ? "✓" : "";
    option.append(avatar, name, check);
    option.addEventListener("click", () => {
      void selectAgent(agent.id);
    });
    elements.agentList.append(option);
  }
}

async function refreshIdentity(owner = gatewayGeneration) {
  const sequence = ++identityRequestSequence;
  try {
    const identity = await invoke("quickchat_identity");
    if (gatewayGeneration === owner && sequence === identityRequestSequence) renderIdentity(identity);
  } catch {
    if (gatewayGeneration === owner && sequence === identityRequestSequence) {
      renderIdentity(undefined);
    }
  }
}

async function refreshAgents() {
  const owner = gatewayGeneration;
  try {
    const next = await invoke("quickchat_agents");
    if (gatewayGeneration !== owner) return;
    agents = next;
  } catch {
    if (gatewayGeneration !== owner) return;
    agents = [];
  }
  await refreshIdentity(owner);
}

async function selectAgent(agentId) {
  if (selectingAgent || sending || accepted || (activeReply && !activeReply.terminalState)) {
    return;
  }
  selectingAgent = true;
  identityRequestSequence += 1;
  const owner = gatewayGeneration;
  updateSendButton();
  try {
    const identity = await invoke("quickchat_select_agent", { agentId });
    if (gatewayGeneration !== owner) return;
    identityRequestSequence += 1;
    if (activeIdentity?.id !== identity.id) clearReply();
    draftRecipient = undefined;
    renderIdentity(identity);
    sendError = "";
    renderStatus();
    closePopover();
  } catch (error) {
    if (gatewayGeneration !== owner) return;
    sendError = friendlyError(error, "Could not select that agent.");
    renderStatus();
  } finally {
    selectingAgent = false;
    updateSendButton();
  }
}

function resetShortcutCapture() {
  capturingShortcut = false;
  elements.shortcutCapture.textContent = "Press new shortcut";
}

function setPopoverVisibility(kind) {
  openPopover = kind;
  elements.agentMenu.hidden = kind !== "agents";
  elements.shortcutSettings.hidden = kind !== "shortcut";
  elements.agentChip.setAttribute("aria-expanded", String(kind === "agents"));
  elements.shortcutSettingsButton.setAttribute("aria-expanded", String(kind === "shortcut"));
  document.body.classList.toggle("overlay-open", Boolean(kind));
  if (kind !== "shortcut") {
    resetShortcutCapture();
  }
  if (activeReply?.widgets.length) {
    scheduleWidgetSync();
  }
}

async function openNamedPopover(kind) {
  if (openPopover === kind) {
    closePopover();
    return;
  }
  const sequence = ++popoverSequence;
  try {
    await invoke("quickchat_set_expanded", { expanded: true });
  } catch (error) {
    sendError = friendlyError(error, "Could not open Quick Chat settings.");
    renderStatus();
    return;
  }
  if (sequence !== popoverSequence) {
    return;
  }
  setPopoverVisibility(kind);
  positionPopover(kind);
  if (kind === "agents") {
    const selectedIndex = agents.findIndex((agent) => agent.id === activeIdentity?.id);
    menuIndex = Math.max(selectedIndex, 0);
    renderAgentList();
    elements.agentList.querySelectorAll(".agent-option")[menuIndex]?.focus();
  } else {
    elements.shortcutError.textContent = "";
    elements.shortcutCapture.focus();
  }
}

function positionPopover(kind) {
  const popover = kind === "agents" ? elements.agentMenu : elements.shortcutSettings;
  const anchor = kind === "agents" ? elements.agentChip : elements.shortcutSettingsButton;
  const bounds = anchor.getBoundingClientRect();
  const below = elements.reply.hidden
    ? elements.composer.getBoundingClientRect().bottom + 8
    : bounds.bottom + 8;
  const height = popover.getBoundingClientRect().height;
  const above = below + height > window.innerHeight - 8 && bounds.top > height + 8;
  popover.style.top = above ? "auto" : `${below}px`;
  popover.style.bottom = above ? `${window.innerHeight - bounds.top + 8}px` : "auto";
}

function closePopover(focusInput = true, compact = true) {
  ++popoverSequence;
  setPopoverVisibility(null);
  if (compact) {
    void invoke("quickchat_set_expanded", { expanded: !elements.reply.hidden });
  }
  if (focusInput) {
    elements.input.focus();
  }
}

function focusMenuOption(index) {
  const options = [...elements.agentList.querySelectorAll(".agent-option")];
  if (options.length === 0) {
    return;
  }
  menuIndex = (index + options.length) % options.length;
  for (const [optionIndex, option] of options.entries()) {
    option.tabIndex = optionIndex === menuIndex ? 0 : -1;
  }
  options[menuIndex].focus();
}

function renderShortcutStatus(shortcut) {
  const supported = shortcut?.supported === true;
  elements.shortcutSettingsButton.hidden = !supported;
  elements.shortcutValue.textContent = shortcut?.accelerator || "";
  if (!supported && openPopover === "shortcut") {
    closePopover();
  }
}

async function refreshShortcutStatus() {
  try {
    renderShortcutStatus(await invoke("quickchat_shortcut"));
  } catch {
    renderShortcutStatus({ supported: false });
  }
}

function acceleratorFromEvent(event) {
  if (event.code !== "Space" && !/^(?:Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-9]|2[0-4]))$/.test(event.code)) {
    return null;
  }
  const parts = [
    ["Ctrl", event.ctrlKey],
    ["Alt", event.altKey],
    ["Shift", event.shiftKey],
    ["Super", event.metaKey],
  ].filter(([, pressed]) => pressed).map(([modifier]) => modifier);
  if (parts.length === 0) {
    return null;
  }
  parts.push(event.code);
  return parts.join("+");
}

async function saveShortcut(accelerator) {
  elements.shortcutError.textContent = "";
  try {
    const status = await invoke("quickchat_set_shortcut", { accelerator });
    renderShortcutStatus(status);
    resetShortcutCapture();
  } catch (error) {
    elements.shortcutError.textContent = friendlyError(
      error,
      "Could not update the Quick Chat shortcut.",
    );
    resetShortcutCapture();
    elements.shortcutCapture.focus();
  }
}

async function invokeVisibility(method, generation) {
  if (rendererAdmission) {
    await rendererAdmission;
    if (visibilitySequence !== generation) {
      return false;
    }
  }
  return invoke(method, { sessionId: rendererSessionId, rendererEpoch, generation });
}

async function requestHide() {
  if (hiding) {
    return;
  }
  const operationGeneration = ++visibilitySequence;
  hiding = true;
  clearPendingChat();
  closePopover(false, false);
  document.body.classList.remove("shown");
  window.clearTimeout(hideTimer);
  hideTimer = window.setTimeout(
    () => {
      void (async () => {
        try {
          const hidden = await invokeVisibility("quickchat_hide", operationGeneration);
          if (visibilitySequence !== operationGeneration) {
            return;
          }
          if (hidden !== true) {
            document.body.classList.add("shown");
            return;
          }
          resetAccepted();
          clearReply();
        } catch (error) {
          if (visibilitySequence === operationGeneration) {
            sendError = friendlyError(error);
            renderStatus();
            document.body.classList.add("shown");
            elements.input.focus();
          }
        } finally {
          if (visibilitySequence === operationGeneration) {
            hiding = false;
          }
        }
      })();
    },
    reducedMotion.matches ? 45 : 120,
  );
}

function reveal() {
  const operationGeneration = ++visibilitySequence;
  void invokeVisibility("quickchat_activate", operationGeneration)
    .then((activated) => {
      if (activated !== true && visibilitySequence === operationGeneration) {
        document.body.classList.remove("shown");
        return;
      }
      if (
        activated === true &&
        visibilitySequence === operationGeneration &&
        activeReply?.widgets.length
      ) {
        scheduleWidgetSync();
      }
    })
    .catch(() => {});
  window.clearTimeout(hideTimer);
  resetAccepted();
  hiding = false;
  setPopoverVisibility(null);
  renderStatus();
  updateSendButton();
  document.body.classList.remove("shown");
  window.requestAnimationFrame(() => {
    document.body.classList.add("shown");
    elements.input.focus();
  });
  if (gatewayState === "up") {
    void refreshAgents();
  }
  void refreshShortcutStatus();
}

async function send(openDashboard) {
  const message = elements.input.value.trim();
  if (isSendBlocked(message)) {
    return;
  }
  if (activeIdentity === null) {
    await openNamedPopover("agents");
    return;
  }
  sending = true;
  const sendDisconnectSequence = gatewayDisconnectSequence;
  const sendVisibilitySequence = visibilitySequence;
  const sendGeneration = gatewayGeneration;
  const sendDisclosureRevision = disclosureRevision;
  clearPendingChat();
  sendError = "";
  renderStatus();
  updateSendButton();
  try {
    let expectedReply = draftStopTarget;
    if (
      !expectedReply && message.toLowerCase() === "/stop" && activeReply &&
      (!activeReply.terminalState || activeReply.terminalState === "disconnected")
    ) {
      expectedReply = {
        gatewayGeneration: activeReply.gatewayGeneration,
        sessionKey: activeReply.sessionKey,
        agentId: activeReply.agentId,
      };
      // The first typed stop is session-wide; replay may only stop the original run.
      draftStopTarget = { ...expectedReply, retryRunId: activeReply.runId };
    }
    const displayedRecipient = activeIdentity?.recipient;
    const recipientChanged = draftRecipient !== undefined && (
      draftRecipient.agentId !== displayedRecipient?.agentId ||
      draftRecipient.gateway.endpoint !== displayedRecipient?.gateway?.endpoint ||
      draftRecipient.gateway.ownership !== displayedRecipient?.gateway?.ownership
    );
    const result = await invoke("quickchat_send", {
      message,
      displayedRecipient: recipientChanged ? undefined : displayedRecipient,
      expectedReply,
    });
    if (!result || typeof result.sessionKey !== "string") {
      throw new Error("Gateway accepted the message without a routing target.");
    }
    const stopReceipt = typeof result.aborted === "boolean";
    if (!stopReceipt && (typeof result.runId !== "string" || !result.runId)) {
      throw new Error("Gateway accepted the message without a run ID.");
    }
    if (result.gatewayGeneration !== sendGeneration || gatewayGeneration !== sendGeneration) {
      throw new Error("Gateway changed before the Quick Chat reply was accepted.");
    }
    if (!stopReceipt && pendingChatTarget && !chatRunMatches(pendingChatTarget, result)) {
      throw new Error("Gateway acknowledged a different Quick Chat reply.");
    }
    sending = false;
    sendError = "";
    elements.input.value = "";
    draftRecipient = undefined;
    draftStopTarget = null;
    if (visibilitySequence !== sendVisibilitySequence || hiding) {
      clearPendingChat();
      updateSendButton();
      return;
    }
    accepted = true;
    if (!stopReceipt) {
      startReply(result, message,
        sendDisclosureRevision === disclosureRevision ? true : replyExpanded);
      activeReply.textIncomplete = pendingChatOverflow;
      for (const payload of pendingChatEvents) {
        applyChatEvent(payload);
      }
      if (result.recoveredMessages && (!activeReply.terminalState || activeReply.textIncomplete)) {
        applyRecoveredReply(result, result.recoveredMessages);
      }
      if (gatewayDisconnectSequence !== sendDisconnectSequence || gatewayState !== "up") {
        terminalizeDisconnectedReply();
        recoverDisconnectedReply();
      }
    }
    clearPendingChat();
    updateSendButton();
    if (openDashboard) {
      void showDashboard(result.runId);
    }
    acceptedTimer = window.setTimeout(() => {
      accepted = false;
      acceptedTimer = null;
      updateSendButton();
    }, 450);
  } catch (error) {
    sending = false;
    clearPendingChat();
    if (visibilitySequence !== sendVisibilitySequence || hiding) {
      updateSendButton();
      return;
    }
    if (error?.recipient) {
      draftRecipient = error.recipient;
      renderIdentity(error);
      sendError = `Draft kept. Check the connection, then send again to ${elements.agentChip.title}.`;
    } else {
      sendError = friendlyError(error);
    }
    renderStatus();
    updateSendButton();
    elements.input.focus();
    // A strict send failure can mean the pinned agent vanished; re-sync the chip.
    void refreshAgents();
  }
}

async function showDashboard(runId = null) {
  try {
    await invoke("quickchat_show_dashboard", { runId });
  } catch (error) {
    sendError = friendlyError(error, "Could not open OpenClaw.");
    renderStatus();
  }
}

window.addEventListener("resize", scheduleWidgetSync);
elements.input.addEventListener("input", () => {
  draftRecipient = elements.input.value.trim() ? draftRecipient ?? activeIdentity?.recipient : undefined;
  draftStopTarget = null;
  sendError = "";
  renderStatus();
  updateSendButton();
});
elements.input.addEventListener("keydown", (event) => {
  // oxlint-disable-next-line unicorn/prefer-keyboard-event-key -- keyCode 229 covers WebView IME events when isComposing/key are unreliable.
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    if (openPopover) {
      closePopover();
    } else {
      void requestHide();
    }
    return;
  }
  if (event.key === "Enter" && !event.shiftKey && !openPopover) {
    event.preventDefault();
    void send(event.ctrlKey || event.metaKey);
  }
});
elements.agentChip.addEventListener("click", () => {
  void openNamedPopover("agents");
});
elements.toggleReply.addEventListener("click", toggleReply);
elements.openDashboard.addEventListener("click", () => { void showDashboard(); });
elements.shortcutSettingsButton.addEventListener("click", () => {
  void openNamedPopover("shortcut");
});
elements.shortcutCapture.addEventListener("click", () => {
  capturingShortcut = true;
  elements.shortcutError.textContent = "";
  elements.shortcutCapture.textContent = "Press keys…";
  elements.shortcutCapture.focus();
});
elements.shortcutReset.addEventListener("click", () => {
  void saveShortcut(null);
});
elements.send.addEventListener("click", () => {
  void send(false);
});

document.addEventListener(
  "keydown",
  (event) => {
    if (!openPopover) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePopover();
      return;
    }
    if (openPopover === "agents") {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        focusMenuOption(menuIndex + (event.key === "ArrowDown" ? 1 : -1));
      } else if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        elements.agentList.querySelectorAll(".agent-option")[menuIndex]?.click();
      }
      return;
    }
    if (openPopover === "shortcut" && capturingShortcut) {
      const accelerator = acceleratorFromEvent(event);
      if (!accelerator) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void saveShortcut(accelerator);
    }
  },
  true,
);

document.addEventListener("pointerdown", (event) => {
  if (!openPopover) {
    return;
  }
  const target = event.target;
  const insidePopover =
    elements.agentMenu.contains(target) ||
    elements.agentChip.contains(target) ||
    elements.shortcutSettings.contains(target) ||
    elements.shortcutSettingsButton.contains(target);
  if (!insidePopover) {
    closePopover(false);
  }
});

async function initializeRenderer() {
  await listen("quickchat:shown", () => {
    reveal();
  });
  await listen("quickchat:hide-requested", () => {
    void requestHide();
  });
  await listen("quickchat:gateway-state", (event) => {
    setGatewayState(event.payload);
  });
  await listen("quickchat:chat-event", (event) => {
    handleChatEvent(event.payload);
  });
  await listen("quickchat:send-prepared", (event) => {
    prepareChatSend(event.payload);
  });
  return invoke("quickchat_ready", {
    sessionId: rendererSessionId,
    rendererEpoch,
  });
}

// Startup is a barrier; native session and generation checks still authorize each operation.
const readySequence = visibilitySequence;
rendererAdmission = initializeRenderer();
try {
  const shouldShow = await rendererAdmission;
  rendererAdmission = null;
  if (visibilitySequence === readySequence) {
    if (shouldShow) {
      reveal();
    } else {
      void requestHide();
    }
  }
} catch {
  rendererAdmission = null;
  void requestHide();
}

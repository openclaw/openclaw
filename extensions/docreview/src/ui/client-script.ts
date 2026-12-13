/**
 * Client script for the OpenReview page. Plain JS, served inline; no build step.
 * State is carried by data-state attributes and aria-pressed, never by
 * explanatory text; copy stays English like the Control UI.
 */
export const REVIEW_PAGE_SCRIPT = `
(function () {
  "use strict";
  var BASE = window.__OPENREVIEW_BASE__ || "/plugins/docreview";
  var INITIAL = window.__OPENREVIEW_INITIAL_DOCUMENT__ || "";
  var THEME_TOKENS = [
    "surface", "card", "elevated", "text", "text-strong", "muted", "border", "border-strong",
    "accent", "accent-fill", "accent-fg", "ok", "warn", "danger", "info", "radius", "radius-full",
    "scrollbar-size", "scrollbar-thumb-inset", "scrollbar-thumb", "scrollbar-thumb-hover",
    "font-body", "font-mono"
  ];
  var FORMAT_LABELS = { txt: "Text", md: "Markdown", tex: "LaTeX", docx: "Word", pdf: "PDF" };
  var TOOL_LABELS = {
    highlight: "Highlight", underline: "Underline", strikethrough: "Strikethrough",
    comment: "Comment", note: "Note", "text-box": "Text box"
  };
  var TOOLS_REQUIRING_BODY = { comment: true, note: true, "text-box": true };
  var TRIAGE_LABELS = { accepted: "Accept", rejected: "Reject", edited: "Edit" };
  var DECISION_LABELS = { accept: "Accept", rework: "Rework", reject: "Reject", hold: "Hold" };
  var DECISION_TONES = { accept: "toned-ok", rework: "toned-warn", reject: "toned-danger", hold: "toned-muted" };
  var INFO = {
    verdict: "Accept is refused while remarks are still open unless you acknowledge them; a rejected remark counts as decided. Write-back applies accepted and edited remarks.",
    speech: "Per remark attaches one remark to each spoken mark. Whole session records the review and aligns the transcript to the remarks afterwards.",
    writeback: "Creates a new revision next to the untouched original. Remarks that cannot be placed safely are skipped with a reason. Word and PDF get an annotated copy."
  };
  var ICONS = {
    check: '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-check"></use></svg>',
    x: '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-x"></use></svg>',
    pencil: '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-pencil"></use></svg>'
  };
  var state = {
    documentId: null,
    documents: [],
    tool: "highlight",
    review: null,
    verdictChoice: null,
    editingId: null,
    statusTimer: null
  };

  function el(id) { return document.getElementById(id); }
  function slot(name) { return document.querySelector('[data-slot="' + name + '"]'); }
  function region(name) { return document.querySelector('[data-region="' + name + '"]'); }
  function show(node, visible) { if (node) { node.hidden = !visible; } }
  function each(nodes, run) { Array.prototype.forEach.call(nodes, run); }

  function api(path, options) {
    return fetch(BASE + path, options).then(function (response) {
      var status = response.status;
      return response.text().then(function (text) {
        var body = null;
        if (text.length > 0) {
          try { body = JSON.parse(text); } catch (error) { body = null; }
        }
        return { ok: response.ok, status: status, body: body };
      });
    });
  }
  function post(path, payload) {
    return api(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
  }
  // Status first: a gateway 401/403 body names neither the cause nor the way
  // out, so the page states both itself.
  var AUTH_ERRORS = {
    401: "Not signed in for this request (HTTP 401). Open OpenReview from the signed-in " +
      "Control UI tab over HTTPS/Tailscale Serve or loopback; a plain-HTTP LAN origin " +
      "cannot carry the tab's read grant.",
    403: "The Gateway refused this action (HTTP 403): the signed-in session lacks the " +
      "scope it needs. Sign in as an operator and retry from the Control UI tab."
  };
  function errorOf(result, fallback) {
    if (result && AUTH_ERRORS[result.status]) { return AUTH_ERRORS[result.status]; }
    if (result && result.body && typeof result.body.error === "string" && result.body.error.length > 0) {
      return result.body.error;
    }
    if (result && typeof result.status === "number" && result.status >= 400) {
      return "The request failed with HTTP " + result.status + ".";
    }
    return fallback;
  }
  function networkError() { return "Network error. Check the Gateway and try again."; }

  function status(text) {
    var node = el("app-status");
    node.textContent = text;
    if (state.statusTimer) { clearTimeout(state.statusTimer); }
    state.statusTimer = setTimeout(function () { node.textContent = ""; }, 6000);
  }

  function setRegion(name, mode, message) {
    var node = region(name);
    node.setAttribute("data-state", mode);
    node.setAttribute("aria-busy", mode === "loading" ? "true" : "false");
    each(["empty", "loading", "error", "ready"], function (candidate) {
      show(node.querySelector('[data-slot="' + candidate + '"]'), candidate === mode);
    });
    if (mode === "empty" && typeof message === "string") {
      var empty = node.querySelector('[data-slot="empty"]');
      if (empty) { empty.textContent = message; }
    }
    if (mode === "error") {
      var text = node.querySelector('[data-slot="error"] .error-text');
      if (text) { text.textContent = message || "The request failed."; }
    }
  }
  function setReviewFailure(message) {
    setRegion("review", "error", message);
    setRegion("remarks", "error", message);
    setRegion("verdict", "error", message);
  }

  function formatLabel(format) { return FORMAT_LABELS[format] || String(format || "").toUpperCase(); }
  function toolLabel(tool) { return TOOL_LABELS[tool] || tool; }
  function shortId(id) { return typeof id === "string" ? id.slice(0, 12) : ""; }
  function clip(text, max) { return text.length > max ? text.slice(0, max - 1) + "\\u2026" : text; }
  function shortDate(iso) {
    var at = new Date(iso);
    if (!isFinite(at.getTime())) { return ""; }
    return at.toLocaleDateString("en", { day: "numeric", month: "short" });
  }
  function isOpen(annotation) {
    return annotation.resolution === "open" && annotation.triage !== "rejected";
  }
  function openCount() {
    return state.review && Array.isArray(state.review.annotations)
      ? state.review.annotations.filter(isOpen).length
      : 0;
  }

  // The Control UI posts a full theme snapshot into every plugin tab frame; the
  // baked palette in the page stands only until the first message arrives.
  var hostThemeKeys = [];
  window.addEventListener("message", function (event) {
    if (window.parent === window || event.source !== window.parent) { return; }
    var data = event.data;
    if (!data || data.type !== "openclaw:widget-theme" ||
        typeof data.tokens !== "object" || data.tokens === null) { return; }
    var root = document.documentElement;
    root.dataset.hostTheme = "true";
    each(hostThemeKeys, function (key) { root.style.removeProperty("--" + key); });
    hostThemeKeys = [];
    each(THEME_TOKENS, function (key) {
      var value = data.tokens[key];
      if (typeof value === "string" && value.trim().length > 0 && value.length <= 256) {
        root.style.setProperty("--" + key, value.trim());
        hostThemeKeys.push(key);
      }
    });
    if (data.mode === "light" || data.mode === "dark") {
      root.setAttribute("data-theme-mode", data.mode);
    }
  });

  function loadDocuments() {
    setRegion("documents", "loading");
    el("documents-refresh").disabled = true;
    api("/api/documents").then(function (result) {
      el("documents-refresh").disabled = false;
      if (!result.ok) {
        setRegion("documents", "error", errorOf(result, "Could not load documents."));
        return;
      }
      state.documents = Array.isArray(result.body.documents) ? result.body.documents : [];
      renderDocumentList();
      setRegion("documents", state.documents.length ? "ready" : "empty");
    }, function () {
      el("documents-refresh").disabled = false;
      setRegion("documents", "error", networkError());
    });
  }

  function ingest() {
    var input = el("ingest-path");
    var error = slot("ingest-error");
    error.textContent = "";
    var path = input.value.trim();
    if (path.length === 0) {
      error.textContent = "Enter the absolute path of a file to review.";
      input.focus();
      return;
    }
    var button = el("ingest-submit");
    button.disabled = true;
    button.textContent = "Ingesting\\u2026";
    post("/api/ingest", { path: path }).then(function (result) {
      button.disabled = false;
      button.textContent = "Ingest";
      if (!result.ok) {
        error.textContent = errorOf(result, "Could not ingest the file.");
        input.focus();
        return;
      }
      input.value = "";
      status("Ingested " + result.body.name + ".");
      loadDocuments();
      navigate(result.body.documentId);
    }, function () {
      button.disabled = false;
      button.textContent = "Ingest";
      error.textContent = networkError();
    });
  }

  function renderDocumentList() {
    var host = el("documents");
    host.textContent = "";
    state.documents.forEach(function (entry) {
      var item = document.createElement("li");
      var button = document.createElement("button");
      button.type = "button";
      button.className = "doc-item";
      button.dataset.id = entry.id;
      var name = document.createElement("span");
      name.className = "doc-name";
      name.textContent = entry.name;
      name.title = entry.name;
      var meta = document.createElement("span");
      meta.className = "doc-item-meta";
      var parts = [formatLabel(entry.format)];
      if (typeof entry.openAnnotations === "number" && entry.openAnnotations > 0) {
        parts.push(entry.openAnnotations + " open");
        meta.classList.add("has-open");
      } else if (typeof entry.annotations === "number" && entry.annotations > 0) {
        parts.push(entry.annotations + " remarks");
      }
      meta.textContent = parts.join(" \\u00b7 ");
      button.appendChild(name);
      button.appendChild(meta);
      button.addEventListener("click", function () { navigate(entry.id); });
      item.appendChild(button);
      host.appendChild(item);
    });
    markSelectedDocument();
  }

  function markSelectedDocument() {
    each(document.querySelectorAll(".doc-item"), function (button) {
      if (button.dataset.id === state.documentId) {
        button.setAttribute("aria-current", "true");
      } else {
        button.removeAttribute("aria-current");
      }
    });
  }

  function reviewIdFromHash() {
    var match = /^#\\/review\\/(.+)$/.exec(window.location.hash || "");
    if (!match) { return ""; }
    try { return decodeURIComponent(match[1]); } catch (error) { return ""; }
  }
  function canonicalUrl(id) {
    var hash = "#/review/" + encodeURIComponent(id);
    if (window.location.hash === hash) { return; }
    try {
      history.replaceState(null, "", hash);
    } catch (error) {
      // Opaque-origin frames can refuse the history write; the hash assignment still works.
      window.location.hash = hash;
    }
  }
  function navigate(id) {
    if (!id) { return; }
    var hash = "#/review/" + encodeURIComponent(id);
    if (window.location.hash === hash) {
      loadReview(id);
      return;
    }
    window.location.hash = hash;
  }

  function loadReview(id, after) {
    state.documentId = id;
    state.editingId = null;
    canonicalUrl(id);
    markSelectedDocument();
    setControlsEnabled(false);
    setRegion("review", "loading");
    setRegion("remarks", "loading");
    setRegion("verdict", "loading");
    el("doc").textContent = "";
    api("/api/review?documentId=" + encodeURIComponent(id)).then(function (result) {
      if (state.documentId !== id) { return; }
      if (!result.ok) {
        setReviewFailure(errorOf(result, "Could not load this review."));
        return;
      }
      state.review = result.body;
      renderReview();
      setRegion("review", "ready");
      setRegion(
        "remarks",
        (state.review.annotations || []).length ? "ready" : "empty",
        "No remarks yet. Select text in the document and add one."
      );
      setRegion("verdict", "ready");
      if (after) { after(); }
    }, function () {
      if (state.documentId !== id) { return; }
      setReviewFailure(networkError());
    });
  }
  function refreshReview(after) {
    if (state.documentId) { loadReview(state.documentId, after); }
  }

  function renderReview() {
    var review = state.review;
    var entry = review.document || {};
    document.title = (entry.name || "Review") + " - OpenReview";
    slot("document-name").textContent = entry.name || "Untitled document";
    slot("document-format").textContent = formatLabel(entry.format);
    var revision = slot("document-revision");
    revision.textContent = shortId(review.revisionId);
    revision.title = "Current revision: " + (review.revisionId || "none");
    el("speech").value = review.speechMode || "off";
    slot("annotate-error").textContent = "";
    slot("writeback-error").textContent = "";
    slot("selection").hidden = true;
    renderDocText();
    renderRemarks();
    renderVerdict();
    renderRevisionNote(review);
    setControlsEnabled(true);
  }

  function renderDocText() {
    var review = state.review;
    var host = el("doc");
    host.textContent = "";
    var text = typeof review.text === "string" ? review.text : "";
    var noText = slot("no-text");
    if (text.length === 0) {
      show(host, false);
      show(noText, true);
      return;
    }
    show(host, true);
    show(noText, false);
    host.appendChild(buildTextNodes(text, review.annotations || []));
  }

  // Marks only where the anchors are reliable: text ranges over the extracted
  // text. Office XML offsets and PDF rectangles stay in the remark list.
  function buildTextNodes(text, annotations) {
    var ranges = [];
    annotations.forEach(function (annotation) {
      var anchor = annotation.anchor || {};
      var range = anchor.kind === "text-quote" ? anchor.range : null;
      if (!range || typeof range.start !== "number" || typeof range.end !== "number") { return; }
      var start = Math.max(0, Math.min(text.length, range.start));
      var end = Math.max(start, Math.min(text.length, range.end));
      if (end <= start) { return; }
      ranges.push({ start: start, end: end, annotation: annotation });
    });
    ranges.sort(function (left, right) { return left.start - right.start || right.end - left.end; });
    var fragment = document.createDocumentFragment();
    var cursor = 0;
    ranges.forEach(function (entry) {
      if (entry.start < cursor) { return; }
      if (entry.start > cursor) {
        fragment.appendChild(document.createTextNode(text.slice(cursor, entry.start)));
      }
      var mark = document.createElement("mark");
      mark.className = "mark mark-" + entry.annotation.tool;
      mark.dataset.annotationId = entry.annotation.id;
      var origin = entry.annotation.origin === "agent" ? "Agent" : "Human";
      var remark = entry.annotation.body ? ": " + entry.annotation.body : "";
      mark.title = toolLabel(entry.annotation.tool) + " (" + origin + ")" + remark;
      mark.appendChild(document.createTextNode(text.slice(entry.start, entry.end)));
      fragment.appendChild(mark);
      cursor = entry.end;
    });
    if (cursor < text.length) {
      fragment.appendChild(document.createTextNode(text.slice(cursor)));
    }
    return fragment;
  }

  function renderRemarks() {
    var annotations = state.review.annotations || [];
    var host = el("annotations");
    host.textContent = "";
    var open = annotations.filter(isOpen).length;
    slot("remarks-count").textContent = annotations.length
      ? annotations.length + (annotations.length === 1 ? " remark" : " remarks") + " \\u00b7 " + open + " open"
      : "";
    annotations.forEach(function (annotation) { host.appendChild(buildRemarkCard(annotation)); });
  }

  function buildRemarkCard(annotation) {
    var card = document.createElement("li");
    card.className = "remark";
    card.dataset.annotationId = annotation.id;
    card.tabIndex = -1;

    var head = document.createElement("div");
    head.className = "remark-head";
    var origin = document.createElement("span");
    origin.className = "origin origin-" + annotation.origin;
    origin.textContent = annotation.origin === "agent" ? "Agent" : "Human";
    origin.title = "Added by " + (annotation.author || annotation.origin);
    var tool = document.createElement("span");
    tool.className = "remark-tool";
    tool.textContent = toolLabel(annotation.tool);
    var time = document.createElement("time");
    time.className = "remark-time";
    time.textContent = shortDate(annotation.createdAt);
    time.dateTime = annotation.createdAt || "";
    time.title = annotation.createdAt || "";
    head.appendChild(origin);
    head.appendChild(tool);
    head.appendChild(time);

    var body = document.createElement("p");
    body.className = "remark-body";
    body.textContent = annotation.body || "(no remark)";

    card.appendChild(head);
    card.appendChild(body);

    if (annotation.proposal && typeof annotation.proposal.replacement === "string") {
      var proposal = document.createElement("p");
      proposal.className = "remark-proposal";
      var label = document.createElement("b");
      label.textContent = "Proposal: ";
      proposal.appendChild(label);
      proposal.appendChild(document.createTextNode(annotation.proposal.replacement));
      proposal.title = "Replacement text for write-back";
      card.appendChild(proposal);
    }

    card.appendChild(buildTriageRow(annotation));

    var form = buildEditForm(annotation);
    form.hidden = true;
    card.appendChild(form);

    var error = document.createElement("p");
    error.className = "field-error";
    error.setAttribute("aria-live", "assertive");
    card.appendChild(error);

    return card;
  }

  function buildTriageRow(annotation) {
    var group = document.createElement("div");
    group.className = "triage";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Triage");
    ["accepted", "rejected", "edited"].forEach(function (target) {
      var button = document.createElement("button");
      button.type = "button";
      button.dataset.triage = target;
      var pressed = annotation.triage === target;
      button.setAttribute("aria-pressed", pressed ? "true" : "false");
      if (pressed && target !== "edited") { button.disabled = true; }
      button.innerHTML = ICONS[target === "accepted" ? "check" : target === "rejected" ? "x" : "pencil"] +
        "<span>" + TRIAGE_LABELS[target] + "</span>";
      if (target === "edited") {
        button.title = "Edit the remark text";
        button.addEventListener("click", function () { openEditForm(annotation.id); });
      } else {
        button.addEventListener("click", function () { triage(annotation.id, target); });
      }
      group.appendChild(button);
    });
    return group;
  }

  function buildEditForm(annotation) {
    var form = document.createElement("form");
    form.className = "edit-form";
    var textarea = document.createElement("textarea");
    textarea.setAttribute("aria-label", "Edit remark");
    textarea.value = annotation.body || "";
    var row = document.createElement("div");
    row.className = "row";
    var cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", function () { closeEditForm(annotation.id); });
    var save = document.createElement("button");
    save.type = "submit";
    save.textContent = "Save";
    row.appendChild(cancel);
    row.appendChild(save);
    form.appendChild(textarea);
    form.appendChild(row);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      triage(annotation.id, "edited", textarea.value);
    });
    textarea.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeEditForm(annotation.id);
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        triage(annotation.id, "edited", textarea.value);
      }
    });
    return form;
  }

  function findCard(annotationId) {
    var cards = document.querySelectorAll(".remark");
    for (var index = 0; index < cards.length; index += 1) {
      if (cards[index].dataset.annotationId === annotationId) { return cards[index]; }
    }
    return null;
  }

  function openEditForm(annotationId) {
    if (state.editingId && state.editingId !== annotationId) { closeEditForm(state.editingId); }
    var card = findCard(annotationId);
    if (!card) { return; }
    var form = card.querySelector(".edit-form");
    if (!form) { return; }
    form.hidden = false;
    state.editingId = annotationId;
    var textarea = form.querySelector("textarea");
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  function closeEditForm(annotationId) {
    var card = findCard(annotationId);
    if (state.editingId === annotationId) { state.editingId = null; }
    if (!card) { return; }
    var form = card.querySelector(".edit-form");
    if (form) { form.hidden = true; }
    var edit = card.querySelector('[data-triage="edited"]');
    if (edit) { edit.focus(); }
  }

  function triage(annotationId, target, body) {
    var card = findCard(annotationId);
    if (!card || !state.documentId || card.getAttribute("aria-busy") === "true") { return; }
    card.setAttribute("aria-busy", "true");
    var payload = { annotationId: annotationId, state: target, origin: "human" };
    if (target === "edited" && typeof body === "string") { payload.body = body; }
    post("/api/triage", payload).then(function (result) {
      if (card.isConnected) { card.setAttribute("aria-busy", "false"); }
      if (!result.ok) {
        var error = card.querySelector(".field-error");
        if (error) { error.textContent = errorOf(result, "Triage failed."); }
        return;
      }
      status(target === "edited" ? "Remark edited." : target === "accepted" ? "Remark accepted." : "Remark rejected.");
      refreshReview(function () { restoreFocus(annotationId); });
    }, function () {
      if (card.isConnected) { card.setAttribute("aria-busy", "false"); }
      var error = card.querySelector(".field-error");
      if (error) { error.textContent = networkError(); }
    });
  }

  function restoreFocus(annotationId) {
    var card = findCard(annotationId);
    if (card) { card.focus(); }
  }

  function renderVerdict() {
    var verdict = state.review.verdict;
    var latest = slot("verdict-latest");
    latest.textContent = "";
    latest.title = "";
    if (verdict) {
      var decision = document.createElement("span");
      decision.className = "decision " + (DECISION_TONES[verdict.decision] || "toned-muted");
      decision.textContent = DECISION_LABELS[verdict.decision] || verdict.decision;
      latest.appendChild(decision);
      latest.appendChild(document.createTextNode(
        " \\u00b7 " + (verdict.decidedBy || "reviewer") +
        " \\u00b7 " + shortDate(verdict.decidedAt) +
        (verdict.note ? " \\u00b7 " + verdict.note : "")
      ));
      var open = Array.isArray(verdict.unresolvedAnnotationIds) ? verdict.unresolvedAnnotationIds.length : 0;
      latest.title = "Decided " + (verdict.decidedAt || "") + (open ? " with " + open + " open remark(s)" : "");
    } else {
      latest.textContent = "No verdict yet.";
    }
    updateVerdictControls();
  }

  function updateVerdictControls() {
    each(document.querySelectorAll(".decisions button"), function (button) {
      button.setAttribute("aria-pressed", button.dataset.decision === state.verdictChoice ? "true" : "false");
    });
    var open = openCount();
    if (state.verdictChoice === "accept" && open > 0) {
      slot("ack-text").textContent = "Acknowledge " + open + " open " + (open === 1 ? "remark" : "remarks") + ".";
      show(slot("ack"), true);
    } else {
      show(slot("ack"), false);
      el("verdict-ack").checked = false;
    }
  }

  function recordVerdict() {
    if (!state.documentId || !state.review) { return; }
    var error = slot("verdict-error");
    error.textContent = "";
    var decision = state.verdictChoice;
    if (!decision) {
      error.textContent = "Choose accept, rework, reject or hold first.";
      return;
    }
    var open = openCount();
    var acknowledged = el("verdict-ack").checked;
    if (decision === "accept" && open > 0 && !acknowledged) {
      error.textContent = "Accept leaves " + open + " open " + (open === 1 ? "remark" : "remarks") +
        ". Acknowledge them or choose another decision.";
      return;
    }
    var button = el("verdict-record");
    button.disabled = true;
    var payload = { documentId: state.documentId, decision: decision };
    var note = el("verdict-note").value.trim();
    if (note.length > 0) { payload.note = note; }
    if (decision === "accept" && acknowledged) { payload.acknowledgedOpenAnnotations = true; }
    post("/api/verdict", payload).then(function (result) {
      button.disabled = false;
      if (!result.ok) {
        error.textContent = errorOf(result, "Could not record the verdict.");
        return;
      }
      status("Verdict recorded.");
      state.verdictChoice = null;
      el("verdict-note").value = "";
      el("verdict-ack").checked = false;
      refreshReview();
    }, function () {
      button.disabled = false;
      error.textContent = networkError();
    });
  }

  function saveSpeechMode() {
    if (!state.documentId) { return; }
    var select = el("speech");
    var previous = (state.review && state.review.speechMode) || "off";
    select.disabled = true;
    post("/api/speech-mode", { documentId: state.documentId, mode: select.value }).then(function (result) {
      select.disabled = false;
      if (!result.ok) {
        status(errorOf(result, "Could not save the speech mode."));
        select.value = previous;
        return;
      }
      if (state.review) { state.review.speechMode = select.value; }
      status("Speech mode saved.");
    }, function () {
      select.disabled = false;
      select.value = previous;
      status(networkError());
    });
  }

  function writeBack() {
    if (!state.documentId) { return; }
    var button = el("writeback");
    var error = slot("writeback-error");
    error.textContent = "";
    button.disabled = true;
    button.textContent = "Writing back\\u2026";
    post("/api/writeback", { documentId: state.documentId }).then(function (result) {
      button.disabled = false;
      button.textContent = "Write back revision";
      if (!result.ok) {
        error.textContent = errorOf(result, "Write-back failed.");
        return;
      }
      var applied = Array.isArray(result.body.appliedAnnotationIds) ? result.body.appliedAnnotationIds.length : 0;
      var skipped = Array.isArray(result.body.skipped) ? result.body.skipped : [];
      status("Revision created.");
      refreshReview(function () {
        var note = slot("revision-note");
        note.textContent = "Revision " + shortId(result.body.id) + " \\u00b7 " + applied + " applied" +
          (skipped.length ? " \\u00b7 " + skipped.length + " skipped" : "");
        if (skipped.length) {
          note.title = skipped.map(function (entry) {
            return entry.annotationId + ": " + entry.reason;
          }).join("\\n");
        }
      });
    }, function () {
      button.disabled = false;
      button.textContent = "Write back revision";
      error.textContent = networkError();
    });
  }

  function renderRevisionNote(review) {
    var note = slot("revision-note");
    var revisions = review.revisions || [];
    var latest = revisions.length ? revisions[revisions.length - 1] : null;
    if (!latest) {
      note.textContent = "No revision yet.";
      note.title = "";
      return;
    }
    var applied = Array.isArray(latest.appliedAnnotationIds) ? latest.appliedAnnotationIds.length : 0;
    note.textContent = "Revision " + shortId(latest.id) + " \\u00b7 " + applied + " applied";
    note.title = "Revision " + latest.id + " created " + (latest.createdAt || "");
  }

  function exportReview(format) {
    if (!state.documentId) { return; }
    var button = document.querySelector('[data-export="' + format + '"]');
    var error = slot("writeback-error");
    error.textContent = "";
    if (button) { button.disabled = true; }
    api("/api/export?documentId=" + encodeURIComponent(state.documentId) + "&format=" + format)
      .then(function (result) {
        if (button) { button.disabled = false; }
        if (!result.ok) {
          error.textContent = errorOf(result, "Export failed.");
          return;
        }
        var name = ((state.review && state.review.document && state.review.document.name) || "review")
          .replace(/\\.[^.]+$/, "");
        try {
          var blob = new Blob([result.body.content], {
            type: format === "json" ? "application/json" : "text/markdown"
          });
          var url = URL.createObjectURL(blob);
          var anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = name + "-review." + (format === "json" ? "json" : "md");
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
          setTimeout(function () { URL.revokeObjectURL(url); }, 0);
        } catch (downloadError) {
          // A sandboxed frame may block the download; the export still exists server-side.
        }
        status("Exported " + format + (result.body.path ? " to " + result.body.path : "") + ".");
      }, function () {
        if (button) { button.disabled = false; }
        error.textContent = networkError();
      });
  }

  function selectionOffsets() {
    var container = el("doc");
    if (!container || container.hidden) { return null; }
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) { return null; }
    var range = selection.getRangeAt(0);
    if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) { return null; }
    var pre = document.createRange();
    pre.selectNodeContents(container);
    pre.setEnd(range.startContainer, range.startOffset);
    var start = pre.toString().length;
    var text = selection.toString();
    if (text.length === 0) { return null; }
    return { start: start, end: start + text.length, quote: text };
  }

  document.addEventListener("selectionchange", function () {
    if (!state.review) { return; }
    var preview = slot("selection");
    var anchor = selectionOffsets();
    if (!anchor) {
      show(preview, false);
      preview.textContent = "";
      return;
    }
    preview.textContent = "Selected: \\u201c" + clip(anchor.quote.replace(/\\s+/g, " "), 90) + "\\u201d";
    show(preview, true);
  });

  function annotate() {
    var error = slot("annotate-error");
    error.textContent = "";
    if (!state.documentId || !state.review) { return; }
    var anchor = selectionOffsets();
    if (!anchor) {
      error.textContent = "Select text in the document first.";
      el("doc").focus();
      return;
    }
    var tool = state.tool;
    var body = el("remark").value.trim();
    if (TOOLS_REQUIRING_BODY[tool] && body.length === 0) {
      error.textContent = "A " + toolLabel(tool).toLowerCase() + " needs its remark text.";
      el("remark").focus();
      return;
    }
    var payload = { documentId: state.documentId, tool: tool, body: body };
    if (state.review.document && state.review.document.format === "docx") {
      payload.part = "word/document.xml";
      payload.start = anchor.start;
      payload.end = anchor.end;
      payload.quote = anchor.quote;
    } else {
      payload.quote = anchor.quote;
      payload.range = { start: anchor.start, end: anchor.end };
    }
    var replacement = el("replacement").value;
    if (replacement.length > 0) { payload.proposal = { replacement: replacement }; }
    var button = el("annotate");
    button.disabled = true;
    button.textContent = "Adding\\u2026";
    post("/api/annotations", payload).then(function (result) {
      button.disabled = false;
      button.textContent = "Add remark";
      if (!result.ok) {
        error.textContent = errorOf(result, "Could not add the remark.");
        return;
      }
      el("remark").value = "";
      el("replacement").value = "";
      var preview = slot("selection");
      show(preview, false);
      preview.textContent = "";
      status("Remark added.");
      refreshReview();
    }, function () {
      button.disabled = false;
      button.textContent = "Add remark";
      error.textContent = networkError();
    });
  }

  function setControlsEnabled(enabled) {
    el("remark").disabled = !enabled;
    el("replacement").disabled = !enabled;
    el("annotate").disabled = !enabled;
    el("writeback").disabled = !enabled;
    el("speech").disabled = !enabled;
    el("verdict-note").disabled = !enabled;
    el("verdict-record").disabled = !enabled;
    each(document.querySelectorAll("[data-export]"), function (button) { button.disabled = !enabled; });
    each(document.querySelectorAll(".decisions button"), function (button) { button.disabled = !enabled; });
  }

  var activeInfo = null;
  function openInfo(button) {
    var text = INFO[button.dataset.info];
    if (!text) { return; }
    var popover = el("info-popover");
    popover.textContent = text;
    show(popover, true);
    var rect = button.getBoundingClientRect();
    var width = popover.offsetWidth;
    var left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
    var top = rect.bottom + 6;
    if (top + popover.offsetHeight > window.innerHeight - 8) {
      top = Math.max(8, rect.top - popover.offsetHeight - 6);
    }
    popover.style.left = left + "px";
    popover.style.top = top + "px";
    if (activeInfo && activeInfo !== button) { activeInfo.setAttribute("aria-expanded", "false"); }
    activeInfo = button;
    button.setAttribute("aria-expanded", "true");
  }
  function closeInfo() {
    if (!activeInfo) { return; }
    activeInfo.setAttribute("aria-expanded", "false");
    activeInfo = null;
    show(el("info-popover"), false);
  }
  function bindInfoButtons() {
    each(document.querySelectorAll("[data-info]"), function (button) {
      button.setAttribute("aria-expanded", "false");
      button.addEventListener("mouseenter", function () { openInfo(button); });
      button.addEventListener("mouseleave", function () {
        if (document.activeElement !== button) { closeInfo(); }
      });
      button.addEventListener("focus", function () { openInfo(button); });
      button.addEventListener("blur", function () { closeInfo(); });
      button.addEventListener("click", function (event) {
        event.preventDefault();
        if (activeInfo === button) { closeInfo(); button.focus(); } else { openInfo(button); }
      });
    });
  }

  function bindStaticHandlers() {
    each(document.querySelectorAll("[data-tool]"), function (button) {
      button.addEventListener("click", function () {
        state.tool = button.dataset.tool;
        each(document.querySelectorAll("[data-tool]"), function (other) {
          other.setAttribute("aria-pressed", other === button ? "true" : "false");
        });
      });
    });
    el("annotate").addEventListener("click", annotate);
    el("writeback").addEventListener("click", writeBack);
    el("speech").addEventListener("change", saveSpeechMode);
    el("documents-refresh").addEventListener("click", loadDocuments);
    el("ingest-form").addEventListener("submit", function (event) {
      event.preventDefault();
      ingest();
    });
    el("verdict-record").addEventListener("click", recordVerdict);
    each(document.querySelectorAll("[data-export]"), function (button) {
      button.addEventListener("click", function () { exportReview(button.dataset.export); });
    });
    each(document.querySelectorAll(".decisions button"), function (button) {
      button.addEventListener("click", function () {
        state.verdictChoice = button.dataset.decision;
        updateVerdictControls();
      });
    });
    each(document.querySelectorAll("[data-action]"), function (button) {
      button.addEventListener("click", function () {
        if (button.dataset.action === "documents-retry") { loadDocuments(); }
        if (button.dataset.action === "review-retry" ||
            button.dataset.action === "remarks-retry" ||
            button.dataset.action === "verdict-retry") {
          if (state.documentId) { loadReview(state.documentId); }
        }
      });
    });
    bindInfoButtons();
    document.addEventListener("keydown", function (event) {
      if (event.key !== "Escape") { return; }
      if (activeInfo) {
        closeInfo();
        return;
      }
      if (state.editingId) { closeEditForm(state.editingId); }
    });
    window.addEventListener("hashchange", function () {
      var id = reviewIdFromHash();
      if (id && id !== state.documentId) { loadReview(id); }
    });
    window.addEventListener("resize", closeInfo);
  }

  document.addEventListener("DOMContentLoaded", function () {
    bindStaticHandlers();
    loadDocuments();
    var initial = reviewIdFromHash() || INITIAL;
    if (initial) { loadReview(initial); }
  });
})();
`;

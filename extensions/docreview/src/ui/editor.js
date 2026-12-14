// Shared by the native bundle and the standalone page's inline script.
// Keep this module self-contained. Only the transport and navigation differ.
export function mountReviewEditor(root, { client, signal, href, navigate, canWrite }) {
  const document = root.ownerDocument;
  const window = document.defaultView;
  const listeners = new window.AbortController();
  const on = (node, type, listener) =>
    node.addEventListener(type, listener, { signal: listeners.signal });
  let selection = null;
  let generation = 0;
  let reviewRequest = 0;
  let loadingList = false;
  let refreshList = false;
  let writing = false;
  const active = () => !signal.aborted && !listeners.signal.aborted;
  const el = (id) => root.querySelector("#" + id);
  const slot = (name) => root.querySelector('[data-slot="' + name + '"]');
  const each = (nodes, run) => nodes.forEach(run);

  const FORMAT_LABELS = {
    text: "Text",
    markdown: "Markdown",
    latex: "LaTeX",
    docx: "Word",
    pdf: "PDF",
  };
  const TOOL_LABELS = {
    highlight: "Highlight",
    underline: "Underline",
    strikethrough: "Strikethrough",
    comment: "Comment",
    note: "Note",
    "text-box": "Text box",
  };
  const TOOLS_REQUIRING_BODY = { comment: true, note: true, "text-box": true };
  const TRIAGE_LABELS = { accepted: "Accept", rejected: "Reject", edited: "Edit" };
  const DECISION_LABELS = { accept: "Accept", rework: "Rework", reject: "Reject", hold: "Hold" };
  const DECISION_TONES = {
    accept: "toned-ok",
    rework: "toned-warn",
    reject: "toned-danger",
    hold: "toned-muted",
  };
  const INFO = {
    verdict:
      "Accept is refused while remarks are still open unless you acknowledge them; a rejected remark counts as decided. Write-back applies accepted and edited remarks.",
    speech:
      "Per remark attaches one remark to each spoken mark. Whole session records the review and aligns the transcript to the remarks afterwards.",
    writeback:
      "Creates a new revision next to the untouched original. Remarks that cannot be placed safely are skipped with a reason. Word and PDF get an annotated copy.",
  };
  const ICONS = {
    check:
      '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-check"></use></svg>',
    x: '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-x"></use></svg>',
    pencil:
      '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-pencil"></use></svg>',
  };
  const state = {
    documentId: null,
    documents: [],
    tool: "highlight",
    review: null,
    verdictChoice: null,
    editingId: null,
    statusTimer: null,
  };

  function show(node, visible) {
    if (node) {
      node.hidden = !visible;
    }
  }
  function status(text) {
    const node = el("app-status");
    node.textContent = text;
    if (state.statusTimer) {
      window.clearTimeout(state.statusTimer);
    }
    state.statusTimer = window.setTimeout(function () {
      if (active()) node.textContent = "";
    }, 6000);
  }

  function setRegion(name, mode, message) {
    const node = root.querySelector('[data-region="' + name + '"]');
    node.setAttribute("data-state", mode);
    node.setAttribute("aria-busy", mode === "loading" ? "true" : "false");
    each(["empty", "loading", "error", "ready"], function (candidate) {
      show(node.querySelector('[data-slot="' + candidate + '"]'), candidate === mode);
    });
    if (mode === "empty" && typeof message === "string") {
      const empty = node.querySelector('[data-slot="empty"]');
      if (empty) {
        empty.textContent = message;
      }
    }
    if (mode === "error") {
      const text = node.querySelector('[data-slot="error"] .error-text');
      if (text) {
        text.textContent = message || "The request failed.";
      }
    }
  }
  function setReviewFailure(message) {
    setRegion("review", "error", message);
    setRegion("remarks", "error", message);
    setRegion("verdict", "error", message);
  }

  function formatLabel(format) {
    return FORMAT_LABELS[format] || String(format || "").toUpperCase();
  }
  function toolLabel(tool) {
    return TOOL_LABELS[tool] || tool;
  }
  function shortId(id) {
    return typeof id === "string" ? id.slice(0, 12) : "";
  }
  function clip(text, max) {
    return text.length > max ? text.slice(0, max - 1) + "\u2026" : text;
  }
  function shortDate(iso) {
    const at = new Date(iso);
    if (!Number.isFinite(at.getTime())) {
      return "";
    }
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

  function message(error) {
    return error?.message || "OpenReview request failed.";
  }

  async function loadDocuments() {
    if (!active()) return;
    if (loadingList) {
      refreshList = true;
      return;
    }
    loadingList = true;
    setRegion("documents", "loading");
    el("documents-refresh").disabled = true;
    try {
      const rows = await client.list();
      if (!active()) return;
      state.documents = rows;
      renderDocumentList();
      setRegion("documents", rows.length ? "ready" : "empty");
    } catch (error) {
      if (active()) setRegion("documents", "error", message(error));
    } finally {
      if (active()) {
        loadingList = false;
        el("documents-refresh").disabled = false;
        if (refreshList) {
          refreshList = false;
          void loadDocuments();
        }
      }
    }
  }

  // A completion belongs to this selection, even if the user goes A -> B -> A.
  async function write(run, success, failure) {
    if (!canWrite || writing || !active()) return;
    const owner = generation;
    writing = true;
    updateControls();
    try {
      const result = await run();
      if (active() && generation === owner) success(result);
    } catch (error) {
      if (active() && generation === owner) failure(message(error));
    } finally {
      if (active() && generation === owner) {
        writing = false;
        updateControls();
      }
    }
  }

  function ingest() {
    if (!canWrite || writing || !active()) return;
    const input = el("ingest-path");
    const error = slot("ingest-error");
    error.textContent = "";
    const path = input.value.trim();
    if (path.length === 0) {
      error.textContent = "Enter the absolute path of a file to review.";
      input.focus();
      return;
    }

    el("ingest-submit").textContent = "Ingesting…";
    void write(
      () => client.ingest(path),
      (result) => {
        el("ingest-submit").textContent = "Ingest";
        input.value = "";
        status("Ingested " + result.name + ".");
        void loadDocuments();
        navigate(result.documentId);
      },
      (reason) => {
        el("ingest-submit").textContent = "Ingest";
        error.textContent = reason;
        input.focus();
      },
    );
  }

  function renderDocumentList() {
    const host = el("documents");
    host.textContent = "";
    state.documents.forEach(function (entry) {
      const item = document.createElement("li");
      const button = document.createElement("a");
      button.href = href(entry.id);
      button.className = "doc-item";
      button.dataset.id = entry.id;
      const name = document.createElement("span");
      name.className = "doc-name";
      name.textContent = entry.name;
      name.title = entry.name;
      const meta = document.createElement("span");
      meta.className = "doc-item-meta";
      const parts = [formatLabel(entry.format)];
      if (typeof entry.openAnnotations === "number" && entry.openAnnotations > 0) {
        parts.push(entry.openAnnotations + " open");
        meta.classList.add("has-open");
      } else if (typeof entry.annotations === "number" && entry.annotations > 0) {
        parts.push(entry.annotations + " remarks");
      }
      meta.textContent = parts.join(" \u00b7 ");
      button.appendChild(name);
      button.appendChild(meta);
      button.addEventListener("click", (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button)
          return;
        event.preventDefault();
        if (active()) navigate(entry.id);
      });
      item.appendChild(button);
      host.appendChild(item);
    });
    markSelectedDocument();
  }

  function markSelectedDocument() {
    each(root.querySelectorAll(".doc-item"), function (button) {
      if (button.dataset.id === state.documentId) {
        button.setAttribute("aria-current", "true");
      } else {
        button.removeAttribute("aria-current");
      }
    });
  }

  function select(documentId) {
    const id = documentId || null;
    if (!active() || state.documentId === id) return;
    generation++;
    writing = false;
    state.documentId = id;
    state.review = null;
    state.verdictChoice = null;
    state.editingId = null;
    selection = null;
    closeInfo();
    for (const field of ["remark", "replacement", "verdict-note"]) el(field).value = "";
    el("verdict-ack").checked = false;
    el("ingest-submit").textContent = "Ingest";
    el("annotate").textContent = "Add remark";
    el("writeback").textContent = "Write back revision";
    el("annotations").replaceChildren();
    el("doc").replaceChildren();
    el("app-status").textContent = "";
    slot("remarks-count").textContent = "";
    slot("verdict-error").textContent = "";
    markSelectedDocument();
    updateControls();
    if (id) {
      void loadReview(id);
    } else {
      ++reviewRequest;
      setRegion("review", "empty");
      setRegion("verdict", "empty");
      setRegion("remarks", "empty", "Select a document to review its remarks.");
    }
  }

  async function loadReview(id, after) {
    if (!active()) return;
    const request = ++reviewRequest;
    state.review = null;
    state.editingId = null;
    selection = null;
    updateControls();
    for (const name of ["review", "remarks", "verdict"]) setRegion(name, "loading");
    try {
      const review = await client.review(id);
      if (!active() || reviewRequest !== request) return;
      state.review = review;
      renderReview();
      setRegion("review", "ready");
      setRegion(
        "remarks",
        (state.review.annotations || []).length ? "ready" : "empty",
        "No remarks yet. Select text in the document and add one.",
      );
      setRegion("verdict", "ready");
      if (after) {
        after();
      }
    } catch (error) {
      if (active() && reviewRequest === request) setReviewFailure(message(error));
    }
  }

  function refreshReview(after) {
    if (state.documentId) {
      loadReview(state.documentId, after);
    }
  }

  function renderReview() {
    const review = state.review;
    const entry = review.document || {};

    slot("document-name").textContent = entry.name || "Untitled document";
    slot("document-format").textContent = formatLabel(entry.format);
    const revision = slot("document-revision");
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
    updateControls();
  }

  function renderDocText() {
    const review = state.review;
    const host = el("doc");
    host.textContent = "";
    const text = typeof review.text === "string" ? review.text : "";
    const noText = slot("no-text");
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
    const ranges = [];
    annotations.forEach(function (annotation) {
      const anchor = annotation.anchor || {};
      const range = anchor.kind === "text-quote" ? anchor.range : null;
      if (!range || typeof range.start !== "number" || typeof range.end !== "number") {
        return;
      }
      const start = Math.max(0, Math.min(text.length, range.start));
      const end = Math.max(start, Math.min(text.length, range.end));
      if (end <= start) {
        return;
      }
      ranges.push({ start: start, end: end, annotation: annotation });
    });
    ranges.sort(function (left, right) {
      return left.start - right.start || right.end - left.end;
    });
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    ranges.forEach(function (entry) {
      if (entry.start < cursor) {
        return;
      }
      if (entry.start > cursor) {
        fragment.appendChild(document.createTextNode(text.slice(cursor, entry.start)));
      }
      const mark = document.createElement("mark");
      mark.className = "mark mark-" + entry.annotation.tool;
      mark.dataset.annotationId = entry.annotation.id;
      const origin = entry.annotation.origin === "agent" ? "Agent" : "Human";
      const remark = entry.annotation.body ? ": " + entry.annotation.body : "";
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
    const annotations = state.review.annotations || [];
    const host = el("annotations");
    host.textContent = "";
    const open = annotations.filter(isOpen).length;
    slot("remarks-count").textContent = annotations.length
      ? annotations.length +
        (annotations.length === 1 ? " remark" : " remarks") +
        " \u00b7 " +
        open +
        " open"
      : "";
    annotations.forEach(function (annotation) {
      host.appendChild(buildRemarkCard(annotation));
    });
  }

  function buildRemarkCard(annotation) {
    const card = document.createElement("li");
    card.className = "remark";
    card.dataset.annotationId = annotation.id;
    card.tabIndex = -1;

    const head = document.createElement("div");
    head.className = "remark-head";
    const origin = document.createElement("span");
    origin.className = "origin origin-" + annotation.origin;
    origin.textContent = annotation.origin === "agent" ? "Agent" : "Human";
    origin.title = "Added by " + (annotation.author || annotation.origin);
    const tool = document.createElement("span");
    tool.className = "remark-tool";
    tool.textContent = toolLabel(annotation.tool);
    const time = document.createElement("time");
    time.className = "remark-time";
    time.textContent = shortDate(annotation.createdAt);
    time.dateTime = annotation.createdAt || "";
    time.title = annotation.createdAt || "";
    head.appendChild(origin);
    head.appendChild(tool);
    head.appendChild(time);

    const body = document.createElement("p");
    body.className = "remark-body";
    body.textContent = annotation.body || "(no remark)";

    card.appendChild(head);
    card.appendChild(body);

    if (annotation.proposal && typeof annotation.proposal.replacement === "string") {
      const proposal = document.createElement("p");
      proposal.className = "remark-proposal";
      const label = document.createElement("b");
      label.textContent = "Proposal: ";
      proposal.appendChild(label);
      proposal.appendChild(document.createTextNode(annotation.proposal.replacement));
      proposal.title = "Replacement text for write-back";
      card.appendChild(proposal);
    }

    card.appendChild(buildTriageRow(annotation));

    const form = buildEditForm(annotation);
    form.hidden = true;
    card.appendChild(form);

    const error = document.createElement("p");
    error.className = "field-error";
    error.setAttribute("aria-live", "assertive");
    card.appendChild(error);

    return card;
  }

  function buildTriageRow(annotation) {
    const group = document.createElement("div");
    group.className = "triage";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Triage");
    ["accepted", "rejected", "edited"].forEach(function (target) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.triage = target;
      const pressed = annotation.triage === target;
      button.setAttribute("aria-pressed", pressed ? "true" : "false");

      button.innerHTML =
        ICONS[target === "accepted" ? "check" : target === "rejected" ? "x" : "pencil"] +
        "<span>" +
        TRIAGE_LABELS[target] +
        "</span>";
      if (target === "edited") {
        button.title = "Edit the remark text";
        button.addEventListener("click", function () {
          openEditForm(annotation.id);
        });
      } else {
        button.addEventListener("click", function () {
          triage(annotation.id, target);
        });
      }
      group.appendChild(button);
    });
    return group;
  }

  function buildEditForm(annotation) {
    const form = document.createElement("form");
    form.className = "edit-form";
    const textarea = document.createElement("textarea");
    textarea.setAttribute("aria-label", "Edit remark");
    textarea.value = annotation.body || "";
    const row = document.createElement("div");
    row.className = "row";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", function () {
      closeEditForm(annotation.id);
    });
    const save = document.createElement("button");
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
    const cards = root.querySelectorAll(".remark");
    for (let index = 0; index < cards.length; index += 1) {
      if (cards[index].dataset.annotationId === annotationId) {
        return cards[index];
      }
    }
    return null;
  }

  function openEditForm(annotationId) {
    if (state.editingId && state.editingId !== annotationId) {
      closeEditForm(state.editingId);
    }
    const card = findCard(annotationId);
    if (!card) {
      return;
    }
    const form = card.querySelector(".edit-form");
    if (!form) {
      return;
    }
    form.hidden = false;
    state.editingId = annotationId;
    const textarea = form.querySelector("textarea");
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  function closeEditForm(annotationId) {
    const card = findCard(annotationId);
    if (state.editingId === annotationId) {
      state.editingId = null;
    }
    if (!card) {
      return;
    }
    const form = card.querySelector(".edit-form");
    if (form) {
      form.hidden = true;
    }
    const edit = card.querySelector('[data-triage="edited"]');
    if (edit) {
      edit.focus();
    }
  }

  function triage(annotationId, target, body) {
    const card = findCard(annotationId);
    if (!card || !state.review || !canWrite || writing) return;
    const input = { annotationId, state: target, origin: "human" };
    if (target === "edited") input.body = body;
    card.setAttribute("aria-busy", "true");
    void write(
      () => client.triage(input),
      () => {
        status(
          target === "edited"
            ? "Remark edited."
            : target === "accepted"
              ? "Remark accepted."
              : "Remark rejected.",
        );
        refreshReview(() => restoreFocus(annotationId));
      },
      (reason) => {
        card.setAttribute("aria-busy", "false");
        card.querySelector(".field-error").textContent = reason;
      },
    );
  }

  function restoreFocus(annotationId) {
    const card = findCard(annotationId);
    if (card) {
      card.focus();
    }
  }

  function renderVerdict() {
    const verdict = state.review.verdict;
    const latest = slot("verdict-latest");
    latest.textContent = "";
    latest.title = "";
    if (verdict) {
      const decision = document.createElement("span");
      decision.className = "decision " + (DECISION_TONES[verdict.decision] || "toned-muted");
      decision.textContent = DECISION_LABELS[verdict.decision] || verdict.decision;
      latest.appendChild(decision);
      latest.appendChild(
        document.createTextNode(
          " \u00b7 " +
            (verdict.decidedBy || "reviewer") +
            " \u00b7 " +
            shortDate(verdict.decidedAt) +
            (verdict.note ? " \u00b7 " + verdict.note : ""),
        ),
      );
      const open = Array.isArray(verdict.unresolvedAnnotationIds)
        ? verdict.unresolvedAnnotationIds.length
        : 0;
      latest.title =
        "Decided " + (verdict.decidedAt || "") + (open ? " with " + open + " open remark(s)" : "");
    } else {
      latest.textContent = "No verdict yet.";
    }
    updateVerdictControls();
  }

  function updateVerdictControls() {
    each(root.querySelectorAll(".decisions button"), function (button) {
      button.setAttribute(
        "aria-pressed",
        button.dataset.decision === state.verdictChoice ? "true" : "false",
      );
    });
    const open = openCount();
    if (state.verdictChoice === "accept" && open > 0) {
      slot("ack-text").textContent =
        "Acknowledge " + open + " open " + (open === 1 ? "remark" : "remarks") + ".";
      show(slot("ack"), true);
    } else {
      show(slot("ack"), false);
      el("verdict-ack").checked = false;
    }
  }

  function recordVerdict() {
    if (!state.documentId || !state.review) {
      return;
    }
    const error = slot("verdict-error");
    error.textContent = "";
    const decision = state.verdictChoice;
    if (!decision) {
      error.textContent = "Choose accept, rework, reject or hold first.";
      return;
    }
    const open = openCount();
    const acknowledged = el("verdict-ack").checked;
    if (decision === "accept" && open > 0 && !acknowledged) {
      error.textContent =
        "Accept leaves " +
        open +
        " open " +
        (open === 1 ? "remark" : "remarks") +
        ". Acknowledge them or choose another decision.";
      return;
    }

    const payload = { documentId: state.documentId, decision: decision };
    const note = el("verdict-note").value.trim();
    if (note.length > 0) {
      payload.note = note;
    }
    if (decision === "accept" && acknowledged) {
      payload.acknowledgedOpenAnnotations = true;
    }

    void write(
      () => client.verdict(payload),
      () => {
        status("Verdict recorded.");
        state.verdictChoice = null;
        el("verdict-note").value = "";
        el("verdict-ack").checked = false;
        refreshReview();
      },
      (reason) => {
        error.textContent = reason;
      },
    );
  }

  function saveSpeechMode() {
    if (!state.review) return;
    const select = el("speech");
    const previous = state.review.speechMode;
    const mode = select.value;
    void write(
      () => client.setSpeechMode({ documentId: state.documentId, mode }),
      () => {
        state.review.speechMode = mode;
        status("Speech mode saved.");
      },
      (reason) => {
        select.value = previous;
        status(reason);
      },
    );
  }

  function writeBack() {
    if (!state.review || !canWrite || writing) return;
    const button = el("writeback");
    const error = slot("writeback-error");
    error.textContent = "";
    button.textContent = "Writing back…";
    void write(
      () => client.writeBack({ documentId: state.documentId }),
      (result) => {
        button.textContent = "Write back revision";
        const applied = Array.isArray(result.appliedAnnotationIds)
          ? result.appliedAnnotationIds.length
          : 0;
        const skipped = Array.isArray(result.skipped) ? result.skipped : [];
        status("Revision created.");
        refreshReview(function () {
          const note = slot("revision-note");
          note.textContent =
            "Revision " +
            shortId(result.id) +
            " \u00b7 " +
            applied +
            " applied" +
            (skipped.length ? " \u00b7 " + skipped.length + " skipped" : "");
          if (skipped.length) {
            note.title = skipped
              .map(function (entry) {
                return entry.annotationId + ": " + entry.reason;
              })
              .join("\n");
          }
        });
      },
      (reason) => {
        button.textContent = "Write back revision";
        error.textContent = reason;
      },
    );
  }

  function renderRevisionNote(review) {
    const note = slot("revision-note");
    const revisions = review.revisions || [];
    const latest = revisions.length ? revisions[revisions.length - 1] : null;
    if (!latest) {
      note.textContent = "No revision yet.";
      note.title = "";
      return;
    }
    const applied = Array.isArray(latest.appliedAnnotationIds)
      ? latest.appliedAnnotationIds.length
      : 0;
    note.textContent = "Revision " + shortId(latest.id) + " \u00b7 " + applied + " applied";
    note.title = "Revision " + latest.id + " created " + (latest.createdAt || "");
  }

  function exportReview(format) {
    if (!state.review) return;
    const error = slot("writeback-error");
    error.textContent = "";
    void write(
      () => client.export({ documentId: state.documentId, format }),
      (result) => {
        const name = state.review.document.name.replace(/\.[^.]+$/u, "");
        const blob = new window.Blob([result.content], {
          type: format === "json" ? "application/json" : "text/markdown",
        });
        const url = window.URL.createObjectURL(blob);
        try {
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = name + "-review." + (format === "json" ? "json" : "md");
          root.appendChild(anchor);
          anchor.click();
          anchor.remove();
        } finally {
          window.URL.revokeObjectURL(url);
        }
        status("Exported " + format + (result.path ? " to " + result.path : "") + ".");
      },
      (reason) => {
        error.textContent = reason;
      },
    );
  }

  // Selection is not a bubbling event. Capture it at the document pane before
  // focusing the remark field collapses the browser selection.
  function captureSelection() {
    if (!state.review || !active()) return;
    const container = el("doc");
    const current = root.getSelection?.() ?? window.getSelection();
    const range = current?.rangeCount ? current.getRangeAt(0) : null;
    const preview = slot("selection");
    if (
      !range ||
      range.collapsed ||
      !container.contains(range.startContainer) ||
      !container.contains(range.endContainer)
    ) {
      selection = null;
      show(preview, false);
      return;
    }
    const pre = document.createRange();
    pre.selectNodeContents(container);
    pre.setEnd(range.startContainer, range.startOffset);
    const start = pre.toString().length;
    const quote = range.toString();
    selection = { start, end: start + quote.length, quote };
    preview.textContent = "Selected: “" + clip(quote.replace(/\s+/gu, " "), 90) + "”";
    show(preview, true);
  }

  function annotate() {
    if (!canWrite || writing) return;
    const error = slot("annotate-error");
    error.textContent = "";
    if (!state.documentId || !state.review) {
      return;
    }
    if (!selection) captureSelection();
    const anchor = selection;
    if (!anchor) {
      error.textContent = "Select text in the document first.";
      el("doc").focus();
      return;
    }
    const tool = state.tool;
    const body = el("remark").value.trim();
    if (TOOLS_REQUIRING_BODY[tool] && body.length === 0) {
      error.textContent = "A " + toolLabel(tool).toLowerCase() + " needs its remark text.";
      el("remark").focus();
      return;
    }
    const payload = { documentId: state.documentId, tool: tool, body: body };
    if (state.review.document && state.review.document.format === "docx") {
      payload.part = "word/document.xml";
      payload.start = anchor.start;
      payload.end = anchor.end;
      payload.quote = anchor.quote;
    } else {
      payload.quote = anchor.quote;
      payload.range = { start: anchor.start, end: anchor.end };
    }
    const replacement = el("replacement").value;
    if (replacement.length > 0) {
      payload.proposal = { replacement: replacement };
    }
    const button = el("annotate");

    button.textContent = "Adding\u2026";

    void write(
      () => client.annotate(payload),
      () => {
        button.textContent = "Add remark";
        el("remark").value = "";
        el("replacement").value = "";
        status("Remark added.");
        refreshReview();
      },
      (reason) => {
        button.textContent = "Add remark";
        error.textContent = reason;
      },
    );
  }

  function updateControls() {
    const disabled = !canWrite || writing;
    el("ingest-submit").disabled = disabled;
    el("ingest-path").disabled = disabled;
    for (const control of root.querySelectorAll(
      ".pane-editor button:not([data-info],[data-action]), .pane-remarks button:not([data-info],[data-action]), .pane-editor input, .pane-remarks input, textarea, select",
    )) {
      control.disabled =
        disabled ||
        !state.review ||
        (control.dataset.triage &&
          control.dataset.triage !== "edited" &&
          control.getAttribute("aria-pressed") === "true");
    }
  }

  let activeInfo = null;
  function openInfo(button) {
    const text = INFO[button.dataset.info];
    if (!text) {
      return;
    }
    const popover = el("info-popover");
    popover.textContent = text;
    show(popover, true);
    const rect = button.getBoundingClientRect();
    const width = popover.offsetWidth;
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
    let top = rect.bottom + 6;
    if (top + popover.offsetHeight > window.innerHeight - 8) {
      top = Math.max(8, rect.top - popover.offsetHeight - 6);
    }
    popover.style.left = left + "px";
    popover.style.top = top + "px";
    if (activeInfo && activeInfo !== button) {
      activeInfo.setAttribute("aria-expanded", "false");
    }
    activeInfo = button;
    button.setAttribute("aria-expanded", "true");
  }
  function closeInfo() {
    if (!activeInfo) {
      return;
    }
    activeInfo.setAttribute("aria-expanded", "false");
    activeInfo = null;
    show(el("info-popover"), false);
  }
  function bindInfoButtons() {
    each(root.querySelectorAll("[data-info]"), function (button) {
      button.setAttribute("aria-expanded", "false");
      on(button, "mouseenter", function () {
        openInfo(button);
      });
      on(button, "mouseleave", function () {
        if (root.activeElement !== button) {
          closeInfo();
        }
      });
      on(button, "focus", function () {
        openInfo(button);
      });
      on(button, "blur", function () {
        closeInfo();
      });
      on(button, "click", function (event) {
        event.preventDefault();
        if (activeInfo === button) {
          closeInfo();
          button.focus();
        } else {
          openInfo(button);
        }
      });
    });
  }

  function bindStaticHandlers() {
    each(root.querySelectorAll("[data-tool]"), function (button) {
      on(button, "click", function () {
        state.tool = button.dataset.tool;
        each(root.querySelectorAll("[data-tool]"), function (other) {
          other.setAttribute("aria-pressed", other === button ? "true" : "false");
        });
      });
    });
    on(el("doc"), "pointerup", captureSelection);
    on(el("doc"), "keyup", captureSelection);
    on(el("annotate"), "click", annotate);
    on(el("writeback"), "click", writeBack);
    on(el("speech"), "change", saveSpeechMode);
    on(el("documents-refresh"), "click", loadDocuments);
    on(el("ingest-form"), "submit", function (event) {
      event.preventDefault();
      ingest();
    });
    on(el("verdict-record"), "click", recordVerdict);
    each(root.querySelectorAll("[data-export]"), function (button) {
      on(button, "click", function () {
        exportReview(button.dataset.export);
      });
    });
    each(root.querySelectorAll(".decisions button"), function (button) {
      on(button, "click", function () {
        state.verdictChoice = button.dataset.decision;
        updateVerdictControls();
      });
    });
    each(root.querySelectorAll("[data-action]"), function (button) {
      on(button, "click", function () {
        if (button.dataset.action === "documents-retry") {
          loadDocuments();
        }
        if (
          button.dataset.action === "review-retry" ||
          button.dataset.action === "remarks-retry" ||
          button.dataset.action === "verdict-retry"
        ) {
          if (state.documentId) {
            loadReview(state.documentId);
          }
        }
      });
    });
    bindInfoButtons();
    on(root, "keydown", function (event) {
      if (event.key !== "Escape") {
        return;
      }
      if (activeInfo) {
        closeInfo();
        return;
      }
      if (state.editingId) {
        closeEditForm(state.editingId);
      }
    });
  }

  bindStaticHandlers();
  updateControls();
  void loadDocuments();
  return {
    select,
    setWritable(value) {
      if (active() && canWrite !== value) {
        canWrite = value;
        updateControls();
      }
    },
    dispose() {
      listeners.abort();
      window.clearTimeout(state.statusTimer);
      root.replaceChildren();
    },
  };
}

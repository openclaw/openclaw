// Shared by the native bundle and the standalone page's inline script.
// Keep this module self-contained. Only the transport and navigation differ;
// live speech exists only where the transport provides a recorder.
export function mountReviewEditor(
  root,
  { client, signal, href, navigate, canWrite: initialWrite, speech: createSpeech },
) {
  const document = root.ownerDocument;
  const window = document.defaultView;
  const listeners = new window.AbortController();
  const on = (node, type, listener) =>
    node.addEventListener(type, listener, { signal: listeners.signal });
  let canWrite = initialWrite;
  let selection = null;
  let generation = 0;
  let waiting = null;
  let reviewRequest = 0;
  let loadingList = false;
  let refreshList = false;
  let writing = false;
  // Shown while speech is being saved before "Einarbeiten" starts the agent.
  let revising = "";
  let prePoll = null;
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
      "Live review records until you stop it: select text to talk about that passage, or speak with nothing selected for general notes. Mark & speak opens the microphone when you select text and saves after a short pause. The Gateway's configured transcription turns speech into text; OpenReview keeps the text, not the audio. With both off, OpenReview never uses the microphone.",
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
    // A PDF opens on its rendered pages; its text view selects passages for remarks.
    view: "pages",
    verdictChoice: null,
    editingId: null,
    statusTimer: null,
    // Last pre-review state of the open document (docreview.preannotation.status).
    preannotation: null,
  };
  // The rendered pages of the open PDF. Images load as pages scroll into view and
  // never outlive the document they were requested for.
  let pdfPages = null;
  const SPEECH_VIA = { live: "session-audio", mark: "dictation" };
  const live = {
    mode: "manual",
    phase: "idle",
    // New audio binds to this target; results keep the target they were captured for.
    target: null,
    general: null,
    interim: "",
    // Targets whose provider text is still arriving, current or not.
    captions: new Set(),
    error: "",
    // Targets whose save failed; their later segments wait behind it until Retry.
    blocked: new Set(),
    // Targets with segments still to save, blocked or not; emptied as they save.
    open: new Set(),
  };
  const speech = createSpeech
    ? createSpeech({
        onPartial: showInterim,
        onFinal: saveSpoken,
        onLevel: showLevel,
        onPhase(phase) {
          live.phase = phase;
          renderLive();
        },
        onPause() {
          if (live.mode === "mark") {
            void finishMarkCapture();
          }
        },
        onIdle() {
          if (live.mode === "mark") {
            void finishMarkCapture();
          }
        },
        onError(reason, stopped, target) {
          live.error = reason;
          if (target) {
            target.interim = "";
            live.interim = "";
            live.captions.delete(target);
            decorateLive();
          }
          // A late failure of an earlier recording leaves the running one alone.
          if (stopped && live.mode !== "manual") {
            stopSpeech();
          }
          renderLive();
        },
      })
    : null;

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
      if (active()) {
        node.textContent = "";
      }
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
  // Where a remark sits in the previewed text: a text range, or a range of the Word text
  // the preview shows (the same extraction write-back uses).
  function spanOf(anchor) {
    if (!anchor) {
      return null;
    }
    if (anchor.kind === "text-quote") {
      return anchor.range || null;
    }
    return anchor.kind === "office-range" && anchor.part === "word/document.xml"
      ? { start: anchor.start, end: anchor.end }
      : null;
  }
  function occurrenceOf(quote, range) {
    const text = state.review && typeof state.review.text === "string" ? state.review.text : "";
    if (!range || !text) {
      return null;
    }
    let count = 0;
    let index = 0;
    for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + quote.length)) {
      count += 1;
      if (at <= range.start) {
        index = count;
      }
    }
    return count > 1 && index > 0 ? { index, count } : null;
  }
  function isSpoken(annotation) {
    return annotation.via === "dictation" || annotation.via === "session-audio";
  }
  function isGeneral(annotation) {
    return annotation.anchor && annotation.anchor.kind === "document";
  }
  function isOpen(annotation) {
    return annotation.resolution === "open" && annotation.triage !== "rejected";
  }
  function openCount() {
    return state.review && Array.isArray(state.review.annotations)
      ? state.review.annotations.filter(isOpen).length
      : 0;
  }

  function errorMessage(error) {
    return error?.message || "OpenReview request failed.";
  }

  async function loadDocuments() {
    if (!active()) {
      return;
    }
    if (loadingList) {
      refreshList = true;
      return;
    }
    loadingList = true;
    setRegion("documents", "loading");
    el("documents-refresh").disabled = true;
    try {
      const rows = await client.list();
      if (!active()) {
        return;
      }
      state.documents = rows;
      renderDocumentList();
      setRegion("documents", rows.length ? "ready" : "empty");
    } catch (error) {
      if (active()) {
        setRegion("documents", "error", errorMessage(error));
      }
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
    if (!canWrite || writing || !active()) {
      return;
    }
    const owner = generation;
    writing = true;
    updateControls();
    try {
      const result = await run();
      if (active() && generation === owner) {
        success(result);
      }
    } catch (error) {
      if (active() && generation === owner) {
        failure(errorMessage(error));
      }
    } finally {
      if (active() && generation === owner) {
        writing = false;
        updateControls();
      }
    }
  }

  function ingest() {
    if (!canWrite || writing || !active()) {
      return;
    }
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
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button) {
          return;
        }
        event.preventDefault();
        if (active()) {
          navigate(entry.id);
        }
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
    if (!active() || state.documentId === id) {
      return;
    }
    generation++;
    stopWaiting();
    stopPrePoll();
    state.preannotation = null;
    revising = "";
    writing = false;
    stopSpeech();
    state.documentId = id;
    state.review = null;
    state.view = "pages";
    disposePages();
    el("pages").replaceChildren();
    state.verdictChoice = null;
    state.editingId = null;
    selection = null;
    closeInfo();
    for (const field of ["remark", "replacement", "verdict-note"]) {
      el(field).value = "";
    }
    el("verdict-ack").checked = false;
    el("ingest-submit").textContent = "Ingest";
    el("annotate").textContent = "Add remark";
    el("writeback").textContent = "Write back revision";
    el("revision-history").open = false;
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

  // A refresh after a write keeps the page in place; remarks saved while it
  // loaded (speech) are kept, since remarks are never removed.
  async function loadReview(id, after, refresh) {
    if (!active()) {
      return;
    }
    const request = ++reviewRequest;
    const previous = refresh && state.review ? state.review.annotations || [] : [];
    if (!refresh) {
      state.review = null;
      selection = null;
      updateControls();
      for (const name of ["review", "remarks", "verdict"]) {
        setRegion(name, "loading");
      }
    }
    try {
      const review = await client.review(id);
      if (!active() || reviewRequest !== request) {
        return;
      }
      const fresh = new Map((review.annotations || []).map((entry) => [entry.id, entry]));
      for (const entry of previous) {
        const known = fresh.get(entry.id);
        if (!known || (entry.history || []).length > (known.history || []).length) {
          fresh.set(entry.id, entry);
        }
      }
      review.annotations = [...fresh.values()];
      // A refresh after another remark's write keeps an open edit and its unsaved text.
      if (
        !refresh ||
        !fresh.has(state.editingId) ||
        fresh.get(state.editingId).resolution === "done"
      ) {
        state.editingId = null;
      }
      if (state.review && state.review.revisionId !== review.revisionId) {
        selection = null;
        stopSpeech();
        stopWaiting();
        state.verdictChoice = null;
        el("verdict-ack").checked = false;
        status("New revision loaded. Review the diff before continuing.");
        el("revision-history").open = true;
        void loadDocuments();
      }
      state.review = review;
      renderReview();
      setRegion("review", "ready");
      setRegion("verdict", "ready");
      if (after) {
        after();
      }
      void loadPreannotation(true);
    } catch (error) {
      if (active() && reviewRequest === request) {
        setReviewFailure(errorMessage(error));
      }
    }
  }

  function refreshReview(after) {
    if (state.documentId) {
      void loadReview(state.documentId, after, true);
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
    const scrollTop = host.scrollTop;
    host.textContent = "";
    const text = typeof review.text === "string" ? review.text : "";
    const noText = slot("no-text");
    const pdf = review.document && review.document.format === "pdf";
    show(slot("view-switch"), pdf && !review.previewError);
    each(root.querySelectorAll("[data-view]"), function (button) {
      button.setAttribute("aria-pressed", button.dataset.view === state.view ? "true" : "false");
    });
    const textView = root.querySelector('[data-view="text"]');
    textView.disabled = !text;
    textView.title = text ? "" : "This PDF has no selectable text (scanned pages).";
    show(el("pages"), pdf && state.view === "pages");
    if (pdf && state.view === "pages") {
      show(host, false);
      show(noText, false);
      renderPages();
      return;
    }
    if (text.length === 0) {
      show(host, false);
      show(noText, true);
      return;
    }
    show(host, true);
    show(noText, false);
    host.appendChild(buildTextNodes(text, review.annotations || []));
    host.scrollTop = scrollTop;
    decorateLive();
  }

  // Builds the page boxes once per document (select() clears them); a refresh only
  // redraws the remark marks.
  function renderPages() {
    const host = el("pages");
    const review = state.review;
    if (!pdfPages) {
      pdfPages = {
        documentId: state.documentId,
        width: 0,
        figures: [],
        urls: [],
        queue: new Set(),
        loading: 0,
        observer: null,
      };
      const sizes = Array.isArray(review.pages) ? review.pages : [];
      if (review.previewError || sizes.length === 0) {
        const note = document.createElement("p");
        note.className = "region-note";
        note.textContent = review.previewError
          ? "This PDF's pages can't be shown: " +
            review.previewError +
            ". Remarks and the review record stay available."
          : "This PDF has no pages to show.";
        host.appendChild(note);
        return;
      }
      const view = pdfPages;
      view.observer = new window.IntersectionObserver(
        function (entries) {
          entries.forEach(function (entry) {
            const page = Number(entry.target.dataset.page);
            if (entry.isIntersecting && !entry.target.dataset.state) {
              view.queue.add(page);
            } else {
              view.queue.delete(page);
            }
          });
          pumpPages(view);
        },
        { root: host, rootMargin: "100% 0px" },
      );
      sizes.forEach(function (size, index) {
        const figure = document.createElement("figure");
        figure.className = "pdf-page";
        figure.dataset.page = String(index + 1);
        // The box keeps the page's shape before its image arrives, so nothing shifts.
        figure.style.aspectRatio = size.width + " / " + size.height;
        const note = document.createElement("figcaption");
        note.className = "pdf-page-note";
        note.textContent = "Page " + (index + 1);
        figure.appendChild(note);
        host.appendChild(figure);
        view.figures.push(figure);
        view.observer.observe(figure);
      });
    }
    drawPageMarks();
    decorateLive();
  }

  // Two pages render at a time; a page scrolled away before its turn waits until it returns.
  function pumpPages(view) {
    for (const page of view.queue) {
      if (view.loading >= 2) {
        return;
      }
      view.queue.delete(page);
      void loadPage(view, page);
    }
  }

  async function loadPage(view, page) {
    const figure = view.figures[page - 1];
    const note = figure.querySelector(".pdf-page-note");
    figure.dataset.state = "loading";
    note.textContent = "Loading page " + page + "…";
    view.loading += 1;
    // One width per document, measured once a page is on screen, keeps page requests
    // alike; the images scale with the pane.
    view.width ||= Math.min(
      1600,
      Math.ceil(((figure.clientWidth || 800) * (window.devicePixelRatio || 1)) / 200) * 200,
    );
    try {
      const result = await client.page({ documentId: view.documentId, page, width: view.width });
      if (pdfPages !== view || !active()) {
        return;
      }
      const bytes = Uint8Array.from(window.atob(result.data), (char) => char.charCodeAt(0));
      const url = window.URL.createObjectURL(new window.Blob([bytes], { type: result.mimeType }));
      view.urls.push(url);
      const image = document.createElement("img");
      image.alt = "Page " + page + " of " + view.figures.length;
      image.draggable = false;
      image.src = url;
      figure.prepend(image);
      figure.dataset.state = "ready";
      view.observer.unobserve(figure);
    } catch (error) {
      if (pdfPages !== view || !active()) {
        return;
      }
      figure.dataset.state = "error";
      note.textContent = "Page " + page + " couldn't be shown: " + errorMessage(error);
      const retry = document.createElement("button");
      retry.type = "button";
      retry.dataset.pageRetry = "";
      retry.textContent = "Retry";
      retry.addEventListener("click", function () {
        delete figure.dataset.state;
        view.queue.add(page);
        pumpPages(view);
      });
      note.appendChild(retry);
    } finally {
      view.loading -= 1;
      if (pdfPages === view && active()) {
        pumpPages(view);
      }
    }
  }

  function disposePages() {
    if (!pdfPages) {
      return;
    }
    pdfPages.observer?.disconnect();
    pdfPages.urls.forEach((url) => window.URL.revokeObjectURL(url));
    pdfPages = null;
  }

  // Where a page rectangle sits on its rendered page, in percent of the page box. Page
  // rectangles are user space from the bottom left and the page shows its visible box from
  // that box's origin. A rotated page, or one whose box origin is unknown, gets no mark;
  // its remark names the page instead.
  function pagePlacement(anchor) {
    const pages = (state.review && state.review.pages) || [];
    const size = anchor && anchor.kind === "pdf-rect" ? pages[anchor.page - 1] : null;
    if (!size || size.rotation || typeof size.x !== "number" || typeof size.y !== "number") {
      return null;
    }
    const { x, y, width, height } = anchor.rect;
    return {
      left: ((x - size.x) / size.width) * 100 + "%",
      top: ((size.y + size.height - y - height) / size.height) * 100 + "%",
      width: (width / size.width) * 100 + "%",
      height: (height / size.height) * 100 + "%",
    };
  }

  function drawPageMarks() {
    each(el("pages").querySelectorAll("mark.pdf-rect"), (mark) => mark.remove());
    (state.review.annotations || []).forEach(function (annotation) {
      const placement = pagePlacement(annotation.anchor);
      const figure = placement && pdfPages.figures[annotation.anchor.page - 1];
      if (!figure) {
        return;
      }
      const mark = document.createElement("mark");
      mark.className = "mark mark-" + annotation.tool + " pdf-rect";
      mark.dataset.annotationId = annotation.id;
      mark.title = markTitle(annotation);
      Object.assign(mark.style, placement);
      figure.appendChild(mark);
    });
  }

  // Marks only where the anchors are reliable: text ranges over the extracted
  // text. Office XML offsets stay in the remark list; PDF rectangles mark the pages.
  function buildTextNodes(text, annotations) {
    const ranges = [];
    annotations.forEach(function (annotation) {
      if (annotation.revisionId !== state.review.revisionId) {
        return;
      }
      const range = spanOf(annotation.anchor);
      if (!range || typeof range.start !== "number" || typeof range.end !== "number") {
        return;
      }
      const start = Math.max(0, Math.min(text.length, range.start));
      const end = Math.max(start, Math.min(text.length, range.end));
      if (end <= start) {
        return;
      }
      ranges.push({ start, end, annotation });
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
      mark.title = markTitle(entry.annotation);
      mark.appendChild(document.createTextNode(text.slice(entry.start, entry.end)));
      fragment.appendChild(mark);
      cursor = entry.end;
    });
    if (cursor < text.length) {
      fragment.appendChild(document.createTextNode(text.slice(cursor)));
    }
    return fragment;
  }

  function markTitle(annotation) {
    const origin = annotation.origin === "agent" ? "Agent" : "Human";
    const remark = annotation.body ? ": " + annotation.body : "";
    return toolLabel(annotation.tool) + " (" + origin + ")" + remark;
  }

  // An open edit form survives updates: its card is moved, not rebuilt.
  function renderRemarks() {
    const annotations = state.review.annotations || [];
    const host = el("annotations");
    const editing = state.editingId ? findCard(state.editingId) : null;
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
      host.appendChild(
        editing && annotation.id === state.editingId ? editing : buildRemarkCard(annotation),
      );
    });
    setRegion(
      "remarks",
      annotations.length ? "ready" : "empty",
      "No remarks yet. Select text in the document and add one.",
    );
    decorateLive();
    // The first saved remark enables "Einarbeiten" at once, with no reload.
    updateRevisionControls();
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
    tool.textContent = isGeneral(annotation) ? "General note" : toolLabel(annotation.tool);
    const time = document.createElement("time");
    time.className = "remark-time";
    time.textContent = shortDate(annotation.createdAt);
    time.dateTime = annotation.createdAt || "";
    time.title = annotation.createdAt || "";
    head.appendChild(origin);
    head.appendChild(tool);
    if (isSpoken(annotation)) {
      const spoken = document.createElement("span");
      spoken.className = "remark-spoken";
      spoken.textContent = "Spoken";
      head.appendChild(spoken);
    }
    head.appendChild(time);
    card.appendChild(head);

    const quote = annotation.anchor && annotation.anchor.quote;
    if (typeof quote === "string" && quote.trim()) {
      const line = document.createElement("p");
      line.className = "remark-quote";
      line.textContent = "\u201c" + clip(quote.replace(/\s+/gu, " ").trim(), 140) + "\u201d";
      line.title = quote;
      // A repeated passage names which occurrence the remark belongs to.
      const occurrence =
        annotation.revisionId === state.review.revisionId &&
        occurrenceOf(quote, spanOf(annotation.anchor));
      if (occurrence) {
        line.textContent += " (" + occurrence.index + " of " + occurrence.count + ")";
      }
      card.appendChild(line);
    }
    if (annotation.anchor && annotation.anchor.kind === "pdf-rect") {
      const line = document.createElement("p");
      line.className = "remark-quote";
      line.textContent =
        "Area on page " +
        annotation.anchor.page +
        (pagePlacement(annotation.anchor) ? "" : " (can't be drawn on the page view)");
      card.appendChild(line);
    }

    const body = document.createElement("p");
    body.className = "remark-body";
    body.textContent =
      annotation.body || (isSpoken(annotation) ? "Nothing said yet." : "(no remark)");
    card.appendChild(body);

    const interim = document.createElement("p");
    interim.className = "remark-interim";
    interim.hidden = true;
    card.appendChild(interim);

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

    const result = document.createElement("p");
    result.className = "action-note";
    const skipped = state.review.currentRevision?.skipped?.find(
      (entry) => entry.annotationId === annotation.id,
    );
    result.textContent = [
      annotation.revisionId,
      annotation.resolution === "done" ? "Applied" : annotation.triage,
      skipped && "Skipped: " + skipped.reason,
    ]
      .filter(Boolean)
      .join(" · ");
    card.appendChild(result);
    if (annotation.resolution === "done") {
      return card;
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

  // The edit carries the text it started from, so speech saved meanwhile is kept after it.
  function buildEditForm(annotation) {
    const form = document.createElement("form");
    form.className = "edit-form";
    const textarea = document.createElement("textarea");
    textarea.setAttribute("aria-label", "Edit remark");
    const base = annotation.body || "";
    textarea.value = base;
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
      triage(annotation.id, "edited", textarea.value, base);
    });
    textarea.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeEditForm(annotation.id);
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        triage(annotation.id, "edited", textarea.value, base);
      }
    });
    return form;
  }

  function findCard(annotationId) {
    const cards = root.querySelectorAll(".remark");
    for (const card of cards) {
      if (card.dataset.annotationId === annotationId) {
        return card;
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

  function triage(annotationId, target, body, baseBody) {
    const card = findCard(annotationId);
    if (!card || !state.review || !canWrite || writing) {
      return;
    }
    const input = { annotationId, state: target, origin: "human" };
    if (target === "edited") {
      Object.assign(input, { body, baseBody });
    }
    card.setAttribute("aria-busy", "true");
    void write(
      () => client.triage(input),
      () => {
        if (state.editingId === annotationId) {
          state.editingId = null;
        }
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

    const payload = { documentId: state.documentId, decision };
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

  function writeBack() {
    if (!state.review || !canWrite || writing) {
      return;
    }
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

  // ---- Automatic pre-review ------------------------------------------------
  // The state belongs to the document. It is polled while a run is active, and a
  // finished run refreshes the review so its pending suggestions appear in place.

  function stopPrePoll() {
    if (prePoll) {
      window.clearTimeout(prePoll);
      prePoll = null;
    }
  }

  function preannotationText(entry) {
    if (!entry || !entry.status) {
      return "";
    }
    if (entry.enabled === false) {
      return "Automatic suggestions are off in the plugin config.";
    }
    const model = entry.model || "the configured agent model";
    switch (entry.status) {
      case "none":
        return "No automatic suggestions yet.";
      case "queued":
        return "Suggestions are queued\u2026";
      case "running":
        return "Suggestions are running with " + model + "\u2026";
      case "done": {
        const placed = typeof entry.count === "number" ? entry.count : 0;
        const rest = entry.dropped > 0 ? " \u00b7 " + entry.dropped + " not placed" : "";
        return "Suggestions ready: " + placed + rest;
      }
      case "failed":
        return "Suggestions failed: " + (entry.reason || "unknown error");
      case "unavailable":
        return "Suggestions unavailable: " + (entry.reason || model + " not reachable");
      case "skipped":
        return "Suggestions skipped: " + (entry.reason || "not possible for this file");
      default:
        return "";
    }
  }

  function renderPreannotation() {
    const box = slot("preannotation");
    if (!box) {
      return;
    }
    const supported = typeof client.preAnnotationStatus === "function";
    show(box, Boolean(state.review) && supported);
    if (!state.review || !supported) {
      return;
    }
    const entry = state.preannotation;
    const text = preannotationText(entry);
    const node = slot("preannotation-state");
    node.textContent = text;
    node.title = Array.isArray(entry?.droppedReasons) ? entry.droppedReasons.join("\n") : "";
    const button = el("preannotate");
    const busy = Boolean(entry) && ["queued", "running"].includes(entry.status);
    const off = Boolean(entry) && entry.enabled === false;
    const reason = !canWrite
      ? "Requires write access."
      : off
        ? "Automatic suggestions are off in the plugin config."
        : busy
          ? "Suggestions are already being generated."
          : !entry
            ? "Loading the suggestion state\u2026"
            : "";
    button.disabled = Boolean(reason) || writing || Boolean(waiting);
    button.title =
      reason ||
      "Generate pending suggestions for this document with " +
        ((entry && entry.model) || "the configured model");
  }

  async function loadPreannotation(follow) {
    const documentId = state.documentId;
    if (!documentId || !active() || typeof client.preAnnotationStatus !== "function") {
      return;
    }
    try {
      const next = await client.preAnnotationStatus(documentId);
      if (!active() || state.documentId !== documentId) {
        return;
      }
      const before = state.preannotation;
      state.preannotation = next && next.status ? next : { status: "none" };
      renderPreannotation();
      if (["queued", "running"].includes(state.preannotation.status)) {
        watchPreannotation();
        return;
      }
      if (follow && before && ["queued", "running"].includes(before.status) && state.review) {
        if (state.preannotation.status === "done") {
          status("Suggestions ready: " + (state.preannotation.count ?? 0) + ".");
        }
        refreshReview();
      }
    } catch {
      if (!active() || state.documentId !== documentId) {
        return;
      }
      if (!state.preannotation) {
        // Nothing loaded yet: name the failure and keep the button usable instead of
        // leaving a dead "Loading the suggestion state…".
        state.preannotation = {
          status: "failed",
          enabled: true,
          reason: "The suggestion state could not be loaded.",
        };
        renderPreannotation();
        return;
      }
      if (follow) {
        watchPreannotation();
      }
    }
  }

  function watchPreannotation() {
    stopPrePoll();
    const entry = state.preannotation;
    const documentId = state.documentId;
    if (!entry || !["queued", "running"].includes(entry.status) || !active()) {
      return;
    }
    prePoll = window.setTimeout(function () {
      prePoll = null;
      if (!active() || state.documentId !== documentId) {
        return;
      }
      void loadPreannotation(true);
    }, 2000);
  }

  function generateSuggestions() {
    if (!state.review || !canWrite || writing || !active()) {
      return;
    }
    const documentId = state.documentId;
    const error = slot("writeback-error");
    error.textContent = "";
    void write(
      () => client.requestPreAnnotation(documentId),
      (next) => {
        if (state.documentId !== documentId) {
          return;
        }
        state.preannotation = next && next.status ? next : { status: "queued" };
        renderPreannotation();
        watchPreannotation();
        status("Generating suggestions\u2026");
      },
      (reason) => {
        if (state.documentId !== documentId) {
          return;
        }
        error.textContent = "Suggestions could not start: " + reason;
      },
    );
  }

  function updateRevisionControls() {
    const review = state.review;
    const origin = review?.origin;
    let reason = "";
    if (!canWrite) {
      reason = "Requires write access.";
    } else if (!client.dockAvailable) {
      reason = "Open in the Control UI to use the agent dock.";
    } else if (!origin || !review.reviewToken) {
      reason = "Review context unavailable.";
    } else if (!["text", "markdown", "latex"].includes(review.document.format)) {
      reason = "Word and PDF: use Write back revision for an annotated copy.";
    } else if (waiting) {
      reason = "Waiting for a revision. See the dock for progress.";
    } else if (
      !review.annotations.some(
        (entry) => isOpen(entry) && ["accepted", "edited"].includes(entry.triage),
      )
    ) {
      reason = "No open accepted or edited remarks.";
    }
    const button = el("revise");
    // Available during live review and Mark & speak too; a click settles the speech first.
    button.disabled = Boolean(reason) || writing;
    button.title = reason || "Apply remarks in a new revision with " + origin.agentId;
    slot("agent-note").textContent = [
      origin && "Agent: " + origin.agentId + (origin.fallback ? " (fallback)" : ""),
      revising,
      reason,
    ]
      .filter(Boolean)
      .join(" · ");
    el("refresh-review").disabled = writing || !review;
    show(el("stop-waiting"), Boolean(waiting));
  }

  function stopWaiting() {
    if (waiting) {
      window.clearTimeout(waiting.timer);
    }
    waiting = null;
  }

  // Check only the revision pointer while the agent works. Never replay a send.
  function watchRevision(review) {
    const job = { deadline: Date.now() + 15 * 60_000 };
    waiting = job;
    const current = () => active() && waiting === job;
    async function check() {
      if (!current()) {
        return;
      }
      try {
        const id = await client.revisionId(review.document.id);
        if (!current()) {
          return;
        }
        if (id !== review.revisionId) {
          await loadReview(review.document.id, null, true);
          if (!current()) {
            return;
          }
        }
      } catch {
        // A temporary disconnect need not interrupt the agent.
      }
      if (!current()) {
        return;
      }
      if (Date.now() >= job.deadline) {
        stopWaiting();
        updateControls();
        slot("writeback-error").textContent =
          "No new revision detected. Check the dock and refresh before retrying.";
        return;
      }
      job.timer = window.setTimeout(check, 4000);
    }
    job.timer = window.setTimeout(check, 1500);
  }

  // Closes the microphone and waits until every spoken segment is saved on its remark.
  // A failed save holds the start: nothing half-saved goes into the agent's remark list.
  async function settleSpeech() {
    if (!speech) {
      return;
    }
    if (live.mode !== "manual" || live.phase !== "idle" || live.open.size) {
      revising = "Saving speech before applying remarks\u2026";
      status("Saving speech before applying remarks\u2026");
      updateRevisionControls();
    }
    stopSpeech();
    await speech.stop();
    const deadline = Date.now() + 30_000;
    while (active() && (live.open.size || live.phase === "saving")) {
      if (live.blocked.size) {
        throw new Error(
          "What you said could not be saved. Use Retry in the live bar before applying remarks.",
        );
      }
      if (Date.now() >= deadline) {
        throw new Error("The speech is still being saved. Wait a moment and retry.");
      }
      await new Promise(function (resolve) {
        window.setTimeout(resolve, 100);
      });
    }
  }

  function startRevision() {
    if (el("revise").disabled) {
      return;
    }
    const review = state.review;
    const current = () => active() && state.review === review;
    const error = slot("writeback-error");
    error.textContent = "";
    let started = false;
    void write(
      async () => {
        await settleSpeech();
        if (!current()) {
          revising = "";
          return;
        }
        // Speech saves update cards in place. Fetch their new review token before dispatch.
        const snapshot = review.speechChanged ? await client.review(review.document.id) : review;
        if (!current()) {
          revising = "";
          return;
        }
        if (
          snapshot.revisionId !== review.revisionId ||
          snapshot.origin.agentId !== review.origin.agentId ||
          snapshot.origin.sessionKey !== review.origin.sessionKey
        ) {
          throw new Error("Review changed. Refresh before starting.");
        }
        started = (await client.startRevision(snapshot, current)) === true;
        revising = "";
        updateRevisionControls();
      },
      () => {
        if (started && current()) {
          watchRevision(review);
        }
      },
      (reason) => {
        revising = "";
        renderLive();
        error.textContent = reason + " Check the dock before retrying.";
      },
    );
  }

  function renderRevisionNote(review) {
    const history = slot("history");
    history.replaceChildren();
    const revisions = new Map((review.revisions || []).map((entry) => [entry.id, entry]));
    if (review.currentRevision) {
      revisions.set(review.revisionId, review.currentRevision);
    }
    const latest = revisions.get(review.revisionId);
    slot("revision-note").textContent =
      "History & diff · " +
      (latest?.appliedAnnotationIds?.length || 0) +
      " applied · " +
      (latest?.skipped?.length || 0) +
      " skipped";
    for (const entry of [...revisions.values()].toReversed()) {
      const row = document.createElement("p");
      row.textContent = [
        entry.id === review.revisionId && "Current",
        entry.id,
        entry.createdAt,
        ...(entry.appliedAnnotationIds || []).map((id) => "Applied: " + id),
        ...(entry.skipped || []).map((item) => item.annotationId + ": " + item.reason),
      ]
        .filter(Boolean)
        .join(" · ");
      history.appendChild(row);
      if (entry.diff?.patch) {
        const patch = document.createElement("pre");
        patch.textContent = entry.diff.patch;
        history.appendChild(patch);
      }
    }
  }

  function exportReview(format) {
    if (!state.review) {
      return;
    }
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

  // Offsets count the document text only: live captions are CSS, not text nodes.
  function docSelection() {
    const container = el("doc");
    const current = root.getSelection?.() ?? window.getSelection();
    const range = current?.rangeCount ? current.getRangeAt(0) : null;
    if (
      !range ||
      range.collapsed ||
      !container.contains(range.startContainer) ||
      !container.contains(range.endContainer)
    ) {
      return null;
    }
    const pre = document.createRange();
    pre.selectNodeContents(container);
    pre.setEnd(range.startContainer, range.startOffset);
    const start = pre.toString().length;
    const quote = range.toString();
    return quote.trim() ? { start, end: start + quote.length, quote } : null;
  }

  // Selection is not a bubbling event. Capture it at the document pane before
  // focusing the remark field collapses the browser selection.
  function captureSelection() {
    if (!state.review || !active()) {
      return;
    }
    const preview = slot("selection");
    selection = docSelection();
    if (!selection) {
      show(preview, false);
      return;
    }
    preview.textContent = "Selected: “" + clip(selection.quote.replace(/\s+/gu, " "), 90) + "”";
    show(preview, true);
  }

  function anchorPayload(anchor) {
    return state.review.document && state.review.document.format === "docx"
      ? { part: "word/document.xml", start: anchor.start, end: anchor.end, quote: anchor.quote }
      : { quote: anchor.quote, range: { start: anchor.start, end: anchor.end } };
  }

  function annotate() {
    if (!canWrite || writing) {
      return;
    }
    const error = slot("annotate-error");
    error.textContent = "";
    if (!state.documentId || !state.review) {
      return;
    }
    if (!selection) {
      captureSelection();
    }
    const anchor = selection;
    if (!anchor) {
      const paged = !el("pages").hidden;
      error.textContent = !paged
        ? "Select text in the document first."
        : state.review.text
          ? "Switch to Text to select a passage for a remark."
          : "This PDF has no selectable text, so a remark can't point at a passage.";
      el(paged ? "pages" : "doc").focus();
      return;
    }
    const tool = state.tool;
    const body = el("remark").value.trim();
    if (TOOLS_REQUIRING_BODY[tool] && body.length === 0) {
      error.textContent = "A " + toolLabel(tool).toLowerCase() + " needs its remark text.";
      el("remark").focus();
      return;
    }
    const payload = {
      documentId: state.documentId,
      tool,
      body,
      ...anchorPayload(anchor),
    };
    const replacement = el("replacement").value;
    if (replacement.length > 0) {
      payload.proposal = { replacement };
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

  // ---- Live speech -------------------------------------------------------
  // Manual never opens the microphone. Live review and Mark & speak start only
  // from an explicit click, never from a restored or reloaded page.

  function passageTarget(anchor) {
    const known = (state.review.annotations || []).find((entry) => {
      const span =
        entry.revisionId === state.review.revisionId &&
        isOpen(entry) &&
        isSpoken(entry) &&
        spanOf(entry.anchor);
      return span && span.start === anchor.start && span.end === anchor.end;
    });
    const target = {
      documentId: state.documentId,
      kind: "passage",
      anchor,
      payload: anchorPayload(anchor),
      via: SPEECH_VIA[live.mode],
      annotationId: known ? known.id : null,
      interim: "",
      queue: [],
      saving: Promise.resolve(),
    };
    // The highlight is saved at once; what is said fills it in.
    target.ready = known
      ? Promise.resolve(known.id)
      : client
          .annotate({
            documentId: target.documentId,
            tool: "highlight",
            body: "",
            via: target.via,
            ...target.payload,
          })
          .then((annotation) => {
            target.annotationId = annotation.id;
            applyAnnotation(annotation);
            return annotation.id;
          })
          .catch((error) => {
            if (active()) {
              live.error = "Couldn't mark the passage: " + errorMessage(error);
              renderLive();
            }
            return null;
          });
    return target;
  }

  function generalTarget() {
    if (!live.general || live.general.documentId !== state.documentId) {
      live.general = {
        documentId: state.documentId,
        kind: "general",
        via: SPEECH_VIA[live.mode],
        annotationId: null,
        ready: Promise.resolve(null),
        interim: "",
        queue: [],
        saving: Promise.resolve(),
      };
    }
    return live.general;
  }

  // Segments arrive in the order they were spoken. Each target saves its own segments one
  // after another; a failed save holds the later segments of that remark until Retry, so
  // a retry never lands after speech that followed it. Segment ids make a retry idempotent.
  // A passage selected again gets a new target; its speech joins the remark's open queue.
  function saveSpoken(target, text, segment) {
    const owner =
      (target.annotationId &&
        [...live.open].find((open) => open.annotationId === target.annotationId)) ||
      target;
    if (owner !== target && live.captions.delete(target)) {
      owner.interim = target.interim;
      target.interim = "";
      live.captions.add(owner);
      if (active() && owner.documentId === state.documentId) {
        decorateLive();
      }
    }
    owner.queue.push({ text, segment, via: target.via });
    live.open.add(owner);
    owner.saving = owner.saving.then(() => drainSpoken(owner));
    return owner.saving;
  }

  async function drainSpoken(target) {
    while (target.queue.length && !live.blocked.has(target)) {
      const { text, segment, via } = target.queue[0];
      const annotationId = target.annotationId || (await target.ready);
      const input = {
        documentId: target.documentId,
        segmentId: segment.id,
        capturedAt: segment.capturedAt,
        text,
        via,
      };
      if (annotationId) {
        input.annotationId = annotationId;
      } else if (target.kind === "general") {
        input.general = true;
      } else {
        Object.assign(input, target.payload);
      }
      try {
        const annotation = await client.dictate(input);
        target.queue.shift();
        target.annotationId = annotation.id;
        target.ready = Promise.resolve(annotation.id);
        target.interim = "";
        live.captions.delete(target);
        live.interim = "";
        applyAnnotation(annotation);
      } catch (error) {
        live.blocked.add(target);
        live.error = "Couldn't save what you said: " + errorMessage(error);
      }
    }
    if (!target.queue.length) {
      live.open.delete(target);
    }
    if (active()) {
      renderLive();
    }
  }

  async function retryUnsaved() {
    const targets = [...live.blocked];
    live.blocked.clear();
    live.error = "";
    renderLive();
    for (const target of targets) {
      target.saving = target.saving.then(() => drainSpoken(target));
      await target.saving;
    }
  }

  // Speech results update one record in place; the document keeps its scroll
  // and the user's selection unless a new mark has to be drawn.
  function applyAnnotation(annotation) {
    if (!active() || !state.review || annotation.documentId !== state.documentId) {
      return;
    }
    state.review.speechChanged = true;
    const list = state.review.annotations || (state.review.annotations = []);
    const index = list.findIndex((entry) => entry.id === annotation.id);
    const previous = index < 0 ? null : list[index];
    if (index < 0) {
      list.push(annotation);
    } else {
      list[index] = annotation;
    }
    if (!previous || previous.tool !== annotation.tool) {
      renderDocText();
    } else {
      const mark = root.querySelector('mark[data-annotation-id="' + annotation.id + '"]');
      if (mark) {
        mark.title = markTitle(annotation);
      }
    }
    renderRemarks();
  }

  function showInterim(target, text) {
    target.interim = text;
    live.interim = text;
    live.captions.add(target);
    if (active() && target.documentId === state.documentId) {
      decorateLive();
    }
    renderLive();
  }

  function decorateLive() {
    const current = live.target && live.target.documentId === state.documentId ? live.target : null;
    const targets = new Set(
      [current, ...live.captions].filter(
        (target) => target && target.documentId === state.documentId,
      ),
    );
    each(root.querySelectorAll("mark[data-target], mark[data-live]"), function (mark) {
      mark.removeAttribute("data-target");
      mark.removeAttribute("data-live");
    });
    each(root.querySelectorAll(".remark"), function (card) {
      card.removeAttribute("data-target");
      const interim = card.querySelector(".remark-interim");
      if (interim) {
        interim.hidden = true;
      }
    });
    for (const target of targets) {
      if (!target.annotationId) {
        continue;
      }
      const mark = root.querySelector('mark[data-annotation-id="' + target.annotationId + '"]');
      const card = findCard(target.annotationId);
      if (target === current) {
        mark?.setAttribute("data-target", "");
        card?.setAttribute("data-target", "true");
      }
      if (target.interim) {
        mark?.setAttribute("data-live", clip(target.interim, 240));
        const interim = card?.querySelector(".remark-interim");
        if (interim) {
          interim.textContent = target.interim;
          interim.hidden = false;
        }
      }
    }
  }

  function showLevel(level) {
    if (!active()) {
      return;
    }
    each(root.querySelectorAll(".live-meter i"), function (bar, index) {
      bar.style.height =
        Math.max(3, Math.round(14 * Math.min(1, level * (1.6 - index * 0.25)))) + "px";
    });
  }

  function renderLive() {
    const bar = el("live-bar");
    if (!bar || !active()) {
      return;
    }
    updateRevisionControls();
    const usable = Boolean(speech) && canWrite && Boolean(state.review) && !waiting && !writing;
    const hasText = Boolean(
      state.review && typeof state.review.text === "string" && state.review.text,
    );
    const listening = live.phase === "listening" || live.phase === "starting";
    bar.dataset.mode = live.mode;
    bar.dataset.phase = live.phase;
    const toggle = el("live-toggle");
    toggle.setAttribute("aria-pressed", live.mode === "live" ? "true" : "false");
    toggle.disabled = live.mode !== "live" && !usable;
    slot("live-toggle-label").textContent =
      live.mode === "live" ? "Stop live review" : "Start live review";
    const mark = el("mark-toggle");
    mark.setAttribute("aria-pressed", live.mode === "mark" ? "true" : "false");
    mark.disabled = live.mode !== "mark" && (!usable || !hasText);
    const reason = !speech
      ? "Live speech runs in the OpenReview tab of the Control UI."
      : !canWrite
        ? "This connection is read-only, so speech stays off."
        : "";
    toggle.title = reason;
    mark.title = reason || (hasText ? "" : "Mark & speak needs a text preview to select from.");
    slot("live-state").textContent =
      reason ||
      (live.phase === "starting"
        ? "Starting the microphone…"
        : live.phase === "listening"
          ? "Listening"
          : live.phase === "saving"
            ? "Saving what you said…"
            : live.mode === "mark"
              ? "Armed: select text, then speak"
              : "Microphone off");
    const target = live.target && live.target.documentId === state.documentId ? live.target : null;
    const showTarget = Boolean(target) && (live.mode === "live" || listening);
    show(slot("live-target"), showTarget);
    if (showTarget) {
      slot("live-target-label").textContent =
        target.kind === "general"
          ? "To general notes"
          : "To \u201c" + clip(target.anchor.quote.replace(/\s+/gu, " ").trim(), 60) + "\u201d";
    }
    show(el("live-general"), live.mode === "live" && Boolean(target) && target.kind === "passage");
    const interim = slot("live-interim");
    interim.textContent = live.interim;
    show(interim, Boolean(live.interim) && live.phase !== "idle");
    const failure = slot("live-error");
    failure.querySelector(".error-text").textContent = live.error;
    show(failure, Boolean(live.error));
    show(el("live-retry"), live.blocked.size > 0);
  }

  async function startLive() {
    if (!speech || !canWrite || !state.review) {
      return;
    }
    if (live.mode === "mark") {
      stopSpeech();
    }
    live.mode = "live";
    live.error = "";
    live.general = null;
    const anchor = docSelection();
    live.target = anchor ? passageTarget(anchor) : generalTarget();
    renderLive();
    decorateLive();
    await speech.start(live.target);
  }

  function armMark() {
    if (!speech || !canWrite || !state.review) {
      return;
    }
    if (live.mode === "live") {
      stopSpeech();
    }
    live.mode = "mark";
    live.error = "";
    renderLive();
  }

  // Mark & speak: the pause saved the remark; release the microphone and stay armed.
  async function finishMarkCapture() {
    live.target = null;
    renderLive();
    decorateLive();
    await speech.stop();
  }

  // Releases the microphone now; captured speech still saves to its own target.
  function stopSpeech() {
    live.mode = "manual";
    live.target = null;
    live.general = null;
    live.interim = "";
    if (speech) {
      void speech.stop();
    }
    renderLive();
    decorateLive();
  }

  function retargetGeneral() {
    if (live.mode !== "live" || !speech) {
      return;
    }
    live.target = generalTarget();
    speech.retarget(live.target);
    renderLive();
    decorateLive();
  }

  // A settled selection in the document moves where new speech goes.
  function followSelection(pointer) {
    if (live.mode === "manual" || !speech || !state.review || !active()) {
      return;
    }
    const anchor = docSelection();
    if (!anchor) {
      if (pointer && live.mode === "live") {
        retargetGeneral();
      }
      return;
    }
    const current = live.target;
    if (
      current &&
      current.kind === "passage" &&
      current.anchor.start === anchor.start &&
      current.anchor.end === anchor.end
    ) {
      return;
    }
    live.target = passageTarget(anchor);
    renderLive();
    decorateLive();
    void speech.start(live.target);
  }

  function updateControls() {
    const disabled = !canWrite || writing;
    el("ingest-submit").disabled = disabled;
    el("ingest-path").disabled = disabled;
    for (const control of root.querySelectorAll(
      ".pane-editor button:not([data-info],[data-action],[data-speech],[data-view],[data-page-retry]), .pane-remarks button:not([data-info],[data-action]), .pane-editor input, .pane-remarks input, textarea, select",
    )) {
      control.disabled =
        disabled ||
        Boolean(waiting) ||
        !state.review ||
        (control.dataset.triage &&
          control.dataset.triage !== "edited" &&
          control.getAttribute("aria-pressed") === "true");
    }
    renderLive();
    renderPreannotation();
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
    each(root.querySelectorAll("[data-view]"), function (button) {
      on(button, "click", function () {
        if (!state.review || state.view === button.dataset.view) {
          return;
        }
        state.view = button.dataset.view;
        selection = null;
        show(slot("selection"), false);
        renderDocText();
      });
    });
    let settle = null;
    on(el("doc"), "pointerup", function () {
      captureSelection();
      followSelection(true);
    });
    // Keyboard selections settle before they move the target.
    on(el("doc"), "keyup", function () {
      captureSelection();
      window.clearTimeout(settle);
      settle = window.setTimeout(() => followSelection(false), 400);
    });
    on(el("live-toggle"), "click", function () {
      if (live.mode === "live") {
        stopSpeech();
      } else {
        void startLive();
      }
    });
    on(el("mark-toggle"), "click", function () {
      if (live.mode === "mark") {
        stopSpeech();
      } else {
        armMark();
      }
    });
    on(el("live-general"), "click", retargetGeneral);
    on(el("live-retry"), "click", () => void retryUnsaved());
    on(el("annotate"), "click", annotate);
    on(el("writeback"), "click", writeBack);
    on(el("revise"), "click", startRevision);
    on(el("preannotate"), "click", generateSuggestions);
    on(el("stop-waiting"), "click", () => {
      stopWaiting();
      updateControls();
      status("Auto-refresh stopped. The agent may still be working in the dock.");
    });
    on(el("refresh-review"), "click", () => refreshReview());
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
          void loadDocuments();
        }
        if (
          button.dataset.action === "review-retry" ||
          button.dataset.action === "remarks-retry" ||
          button.dataset.action === "verdict-retry"
        ) {
          if (state.documentId) {
            void loadReview(state.documentId);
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
        if (!value) {
          stopSpeech();
        }
        updateControls();
      }
    },
    dispose() {
      stopWaiting();
      stopPrePoll();
      speech?.dispose();
      disposePages();
      listeners.abort();
      window.clearTimeout(state.statusTimer);
      root.replaceChildren();
    },
  };
}

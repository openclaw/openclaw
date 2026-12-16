/** Standalone HTTP adapter for existing bookmarks. Native pages never load this script. */
export const REVIEW_PAGE_SCRIPT = String.raw`
(function () {
  "use strict";
  const base = window.__OPENREVIEW_BASE__;
  const initial = window.__OPENREVIEW_INITIAL_DOCUMENT__;
  const lifetime = new AbortController();

  async function request(path, payload) {
    let response;
    try {
      response = await fetch(base + path, {
        signal: lifetime.signal,
        ...(payload ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        } : {})
      });
    } catch {
      throw new Error("Network error. Check the Gateway and try again.");
    }
    if (response.status === 401) {
      throw new Error("Not signed in for this request (HTTP 401). Open OpenReview from the signed-in Control UI or authenticate this HTTP request.");
    }
    if (response.status === 403) {
      throw new Error("The Gateway refused this action (HTTP 403). Check access or open OpenReview in the Control UI.");
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || !body) throw new Error(body?.error || "The request failed with HTTP " + response.status + ".");
    return body;
  }
  const client = {
    list: async () => (await request("/api/documents")).documents,
    review: async id => {
      const review = await request("/api/review?documentId=" + encodeURIComponent(id));
      return review;
    },
    page: ({documentId, page, width}) => request("/api/page?documentId=" + encodeURIComponent(documentId) + "&page=" + page + "&width=" + width),
    ingest: path => request("/api/ingest", {path}),
    annotate: input => request("/api/annotations", input),
    triage: input => request("/api/triage", input),
    writeBack: input => request("/api/writeback", input),
    verdict: input => request("/api/verdict", input),
    export: ({documentId, format}) => request("/api/export?documentId=" + encodeURIComponent(documentId) + "&format=" + format),
  };
  const href = id => "#/review/" + encodeURIComponent(id);
  const editor = mountReviewEditor(document.body, {
    client, signal: lifetime.signal, canWrite: true, href,
    navigate(id) { window.location.hash = href(id); }
  });
  function syncLocation() {
    const match = /^#\/review\/(.+)$/.exec(window.location.hash);
    let id = initial;
    if (match) {
      try { id = decodeURIComponent(match[1]); } catch { /* use the query */ }
    }
    if (id && !match) history.replaceState(null, "", href(id));
    editor.select(id);
  }
  window.addEventListener("hashchange", syncLocation, {signal: lifetime.signal});
  window.addEventListener("pagehide", event => {
    if (!event.persisted) {
      lifetime.abort();
      editor.dispose();
    }
  }, {signal: lifetime.signal});
  syncLocation();
})();
`;

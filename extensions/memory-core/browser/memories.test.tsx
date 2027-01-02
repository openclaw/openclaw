/* @vitest-environment jsdom */

import type { MemorySearchResponse } from "openclaw/plugin-sdk/control-ui";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memoriesView } from "./memories.tsx";
import {
  contextForTest,
  deferred,
  disposers,
  disposeTestViews,
  expectText,
  findButton,
  mountSettingsView,
  snapshot,
  waitForSolid,
} from "./memory.test-support.ts";
afterEach(disposeTestViews);

type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;
const request = vi.fn<Request>();
const formatError = vi.fn((e: unknown) => (e instanceof Error ? e.message : String(e)));
let element: HTMLElement;
let update: ReturnType<typeof mountSettingsView>["update"];
let lifetime: AbortController;
beforeEach(() => {
  request.mockReset();
  formatError.mockClear();
  lifetime = new AbortController();
  const context = contextForTest(
    snapshot({ advertisedMethods: ["memory.search"], routeIntent: "memories" }),
    {
      signal: lifetime.signal,
      request: <T,>(method: string, params?: unknown) =>
        request(method, params as Record<string, unknown>) as Promise<T>,
      formatError,
    },
  );
  ({ container: element, update } = mountSettingsView(memoriesView, context));
  disposers.push(lifetime.abort.bind(lifetime));
});
const input = () => element.querySelector<HTMLInputElement>("#memory-search-input")!;
const submitButton = () => element.querySelector<HTMLButtonElement>('button[type="submit"]');
function search(query = "Ada", submit = true) {
  input().value = query;
  input().dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  if (submit) {
    element
      .querySelector("form")
      ?.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
  }
}

const result = {
  path: "memory/people/ada.md",
  startLine: 2,
  endLine: 3,
  score: 0.876,
  snippet: "Ada prefers careful reviews.",
  source: "memory" as const,
};

function searchResponse(
  results: MemorySearchResponse["results"],
  overrides: Partial<MemorySearchResponse> = {},
): MemorySearchResponse {
  return { agentId: "main", provider: "local", searchMode: "hybrid", results, ...overrides };
}
const fileReads = () => request.mock.calls.filter(([method]) => method === "agents.workspace.get");
const matchedContent = "first\nmatched two\nmatched three";
const memoryFileResponse = (content: string) => ({ file: { encoding: "utf8", content } });
const rows = () => element.querySelectorAll<HTMLButtonElement>("article > button");
const match = () => element.querySelector('[data-memory-match="true"]')?.textContent;
const retry = () => findButton(element, /^Retry$/);
const waitText = (text: string) => waitForSolid(() => expect(element.textContent).toContain(text));
function clickRow(index = 0) {
  rows()[index]?.click();
  flush();
}
async function openResult() {
  await waitForSolid(() => expect(rows().length).toBeGreaterThan(0));
  clickRow();
}
const waitMatch = (text: string) => waitForSolid(() => expect(match()).toBe(text));
const providerRuntimeError = () =>
  Object.assign(
    new Error(
      'memory plugin "memory-lancedb" uses the provider runtime; retry memory.search with version: 2',
    ),
    { code: "INVALID_REQUEST" },
  );
function providerSearchMock(hits: unknown[], detail: (params: Record<string, unknown>) => unknown) {
  request.mockImplementation(async (method, params) => {
    if (method === "memory.search") {
      if (params.version !== 2) {
        throw providerRuntimeError();
      }
      return { version: 2, agentId: "main", providerId: "knowledge", hits };
    }
    if (method === "memory.get") {
      return detail(params);
    }
    throw new Error(`unexpected request ${method}`);
  });
}

it("loads changed locales without replacing the search input or its draft", async () => {
  const originalInput = input();
  expect(originalInput.placeholder).toBe("Search this agent’s memories");
  search("Ada", false);
  update({ locale: "fr" });
  await vi.dynamicImportSettled();
  await waitForSolid(() =>
    expect(originalInput.placeholder).toBe("Rechercher dans les souvenirs de cet agent"),
  );
  expect(input()).toBe(originalInput);
  expect(originalInput.value).toBe("Ada");
  expect(request).not.toHaveBeenCalled();
});

it("falls back to provider search and opens results through memory.get", async () => {
  const reference = {
    providerId: "memory-lancedb",
    id: "3582e630-80ec-49d1-8057-3146b765cdef",
  };
  request.mockImplementation(async (method, params) => {
    if (method === "memory.search") {
      if (params.version !== 2) {
        throw providerRuntimeError();
      }
      return {
        version: 2,
        agentId: "main",
        providerId: "memory-lancedb",
        hits: [
          {
            reference,
            excerpt: "A native provider hit.",
            score: 0.91,
            source: "memory",
          },
        ],
      };
    }
    return {
      version: 2,
      agentId: "main",
      providerId: "memory-lancedb",
      status: "ok",
      reference,
      text: "Full native provider record.",
      truncated: false,
    };
  });
  const searchCalls = () => request.mock.calls.filter(([method]) => method === "memory.search");
  const metaText = () =>
    (element.querySelector(".memory-memories__meta")?.textContent ?? "").replaceAll("\u00a0", " ");
  search("native");
  await waitForSolid(() => expect(rows()).toHaveLength(1));
  expect(searchCalls()).toEqual([
    ["memory.search", { query: "native", agentId: "main" }],
    ["memory.search", { version: 2, query: "native", agentId: "main" }],
  ]);
  expect(element.textContent).toContain("A native provider hit.");
  expect(element.textContent).toContain(reference.id);
  expect(metaText()).toContain("score 0.91");
  expect(metaText()).toContain("memory");
  expect(element.textContent).not.toContain("hybrid search");
  clickRow();
  await waitText("Full native provider record.");
  expect(request.mock.calls.find(([method]) => method === "memory.get")).toEqual([
    "memory.get",
    { agentId: "main", reference },
  ]);
  search("native");
  await waitForSolid(() => expect(searchCalls()).toHaveLength(3));
  expect(searchCalls()[2]).toEqual([
    "memory.search",
    { version: 2, query: "native", agentId: "main" },
  ]);
});

it("keeps file-backed searches, recovery guidance, and previews on the legacy route", async () => {
  request.mockImplementation(async (method, params) => {
    if (method === "memory.search") {
      expect(params).not.toHaveProperty("version");
      return searchResponse([result], {
        stale: true,
        warning: "Memory index is stale.",
        action: "Run: openclaw memory status --index --agent main.",
      });
    }
    return memoryFileResponse("line one\nmatched two\nmatched three\nline four");
  });
  search("Ada");
  await waitText("Memory index is stale.");
  expect(element.textContent).toContain("openclaw memory status --index --agent main.");
  expect(element.textContent).toContain("1 result");
  expect(element.textContent).toContain("hybrid search");
  expect(request.mock.calls[0]).toEqual(["memory.search", { query: "Ada", agentId: "main" }]);
  await openResult();
  await waitMatch("matched two\nmatched three");
  expect(request.mock.calls[1]).toEqual([
    "agents.workspace.get",
    { agentId: "main", path: result.path },
  ]);
});

it("omits missing provider metadata and keeps provider-supplied source labels", async () => {
  providerSearchMock(
    [
      {
        reference: { providerId: "knowledge", id: "notes/ada" },
        excerpt: "Unscored sourceless hit",
      },
      {
        reference: { providerId: "knowledge", id: "notes/ada-2" },
        excerpt: "Vault source hit",
        source: "vault",
      },
    ],
    () => ({ version: 2, status: "ok", text: "Record body", truncated: false }),
  );
  search("Ada");
  await waitText("Vault source hit");
  const summary = element.querySelector(".memory-memories__summary")?.textContent ?? "";
  const metas = [...element.querySelectorAll(".memory-memories__meta")].map(
    (node) => node.textContent ?? "",
  );
  expect(summary).toContain("2 results");
  expect(summary).not.toContain("search");
  expect(metas[0]).toContain("notes/ada");
  expect(metas[0]).not.toContain("score");
  expect(metas[0]).not.toContain("memory");
  expect(metas[0]).not.toContain("chat history");
  expect(metas[1]).toContain("vault");
  expect(metas[1]).not.toContain("score");
});

it("keys provider details by the full reference tuple", async () => {
  const first = { providerId: "knowledge", id: "same", revision: "r:x", fragment: "y" };
  const second = { providerId: "knowledge", id: "same", revision: "r", fragment: "x:y" };
  providerSearchMock(
    [
      { reference: first, excerpt: "First record excerpt" },
      { reference: second, excerpt: "Second record excerpt" },
    ],
    (params) => {
      const reference = params.reference as { revision?: string };
      return {
        version: 2,
        status: "ok",
        text: reference.revision === "r:x" ? "First record body" : "Second record body",
        truncated: false,
      };
    },
  );
  search("Ada");
  await waitForSolid(() => expect(rows()).toHaveLength(2));
  clickRow(0);
  await waitText("First record body");
  clickRow(1);
  await waitText("Second record body");
  const detailCalls = request.mock.calls.filter(([method]) => method === "memory.get");
  expect(detailCalls).toHaveLength(2);
  expect(detailCalls[0]?.[1]).toMatchObject({ reference: first });
  expect(detailCalls[1]?.[1]).toMatchObject({ reference: second });
});

it("shows bounded provider detail and loads the next page", async () => {
  const reference = { providerId: "knowledge", id: "record-1" };
  providerSearchMock([{ reference, excerpt: "Long record excerpt" }], (params) =>
    params.from === 3
      ? { version: 2, status: "ok", text: "line 3", truncated: false }
      : { version: 2, status: "ok", text: "line 1\nline 2", truncated: true, nextFrom: 3 },
  );
  search("Ada");
  await openResult();
  await waitText("line 1\nline 2");
  expect(element.textContent).toContain("More of this record is available.");
  const loadMore = findButton(element, /^Load more$/);
  expect(loadMore).toBeDefined();
  loadMore?.click();
  await waitText("line 1\nline 2\nline 3");
  expect(element.textContent).not.toContain("More of this record is available.");
  const detailCalls = request.mock.calls.filter(([method]) => method === "memory.get");
  expect(detailCalls.map(([, params]) => params)).toEqual([
    { agentId: "main", reference },
    { agentId: "main", reference, from: 3 },
  ]);
});

it("shows a record-specific missing message and refresh action when a provider record is gone", async () => {
  const reference = {
    providerId: "memory-lancedb",
    id: "3582e630-80ec-49d1-8057-3146b765cdef",
  };
  let searches = 0;
  request.mockImplementation(async (method, params) => {
    if (method === "memory.search") {
      if (params.version !== 2) {
        throw providerRuntimeError();
      }
      searches += 1;
      return {
        version: 2,
        agentId: "main",
        providerId: "memory-lancedb",
        hits: searches === 1 ? [{ reference, excerpt: "Record that disappeared" }] : [],
      };
    }
    return { version: 2, status: "not_found" };
  });
  search("Ada");
  await openResult();
  await waitText("This memory record is no longer available.");
  expect(element.textContent).not.toContain("Couldn’t open this memory file.");
  findButton(element, /^Search again$/)?.click();
  await waitText("No memories matched");
  expect(element.textContent).not.toContain("This memory record is no longer available.");
});

it("does not retry an unrelated invalid search request as a provider search", async () => {
  request.mockRejectedValueOnce(
    Object.assign(new Error("query must be a non-empty string"), { code: "INVALID_REQUEST" }),
  );
  search("Ada");
  await waitText("Couldn’t search memories.");
  expect(request.mock.calls.filter(([method]) => method === "memory.search")).toHaveLength(1);
});

it("explains the administrator requirement for a denied native search", async () => {
  request.mockImplementation(async (method, params) => {
    if (method === "memory.search") {
      if (params.version !== 2) {
        throw providerRuntimeError();
      }
      throw Object.assign(
        new Error(
          "On a shared Gateway, reading an agent's private memory requires an administrator.",
        ),
        { code: "UNAVAILABLE" },
      );
    }
    throw new Error(`unexpected request ${method}`);
  });
  search("lancedb");
  await waitText("requires a Gateway administrator");
  expect(element.textContent).toContain("Ask a Gateway administrator for access.");
  expect(element.textContent).not.toContain("Couldn’t search memories.");
  expect(findButton(element, /^Retry$/)).toBeUndefined();
});

it.each(["open", "load-more"] as const)(
  "offers a fresh search when a provider record revision changes (%s)",
  async (kind) => {
    const reference = { providerId: "knowledge", id: "record-rev", revision: "7:abc@vault" };
    let searches = 0;
    const staleError = Object.assign(
      new Error("Knowledge record changed; search again before reading this revision."),
      { code: "UNAVAILABLE" },
    );
    request.mockImplementation(async (method, params) => {
      if (method === "memory.search") {
        if (params.version !== 2) {
          throw providerRuntimeError();
        }
        searches += 1;
        return {
          version: 2,
          agentId: "main",
          providerId: "knowledge",
          hits: searches === 1 ? [{ reference, excerpt: "Revisioned Knowledge hit" }] : [],
        };
      }
      if (method === "memory.get") {
        if (kind === "open") {
          throw staleError;
        }
        if (params.from === undefined) {
          return { version: 2, status: "ok", text: "first page", truncated: true, nextFrom: 2 };
        }
        throw staleError;
      }
      throw new Error(`unexpected request ${method}`);
    });
    search("Ada");
    await openResult();
    if (kind === "load-more") {
      await waitText("first page");
      findButton(element, /^Load more$/)?.click();
    }
    await waitText("This memory record changed.");
    expect(element.textContent).not.toContain("Couldn’t load more of this record.");
    expect(element.textContent).not.toContain("Couldn’t open this memory file.");
    findButton(element, /^Search again$/)?.click();
    await waitText("No memories matched");
    expect(searches).toBe(2);
  },
);

it("keeps a blank continuation line when appending provider pages", async () => {
  const reference = { providerId: "knowledge", id: "record-blank" };
  providerSearchMock([{ reference, excerpt: "Blank line hit" }], (params) =>
    params.from === 3
      ? { version: 2, status: "ok", text: "", truncated: false }
      : { version: 2, status: "ok", text: "line 1\nline 2", truncated: true, nextFrom: 3 },
  );
  search("Ada");
  await openResult();
  await waitText("line 1\nline 2");
  findButton(element, /^Load more$/)?.click();
  await waitForSolid(() =>
    expect(element.querySelector(".memory-memories__file")?.textContent).toBe("line 1\nline 2\n"),
  );
  expect(element.textContent).not.toContain("More of this record is available.");
  const calls = request.mock.calls.filter(([method]) => method === "memory.get");
  expect(calls[1]?.[1]).toEqual({ agentId: "main", reference, from: 3 });
});

it("retains the first provider detail page when a continuation fails and retries", async () => {
  const reference = { providerId: "knowledge", id: "record-retry" };
  let continuations = 0;
  providerSearchMock([{ reference, excerpt: "Continuation retry hit" }], (params) => {
    if (params.from !== undefined) {
      continuations += 1;
      if (continuations === 1) {
        throw Object.assign(new Error("temporary provider read failure"), {
          code: "UNAVAILABLE",
        });
      }
      return { version: 2, status: "ok", text: "line 3", truncated: false };
    }
    return { version: 2, status: "ok", text: "line 1\nline 2", truncated: true, nextFrom: 3 };
  });
  search("Ada");
  await openResult();
  await waitText("line 1\nline 2");
  findButton(element, /^Load more$/)?.click();
  await waitText("Couldn’t load more of this record.");
  expect(element.querySelector(".memory-memories__file")?.textContent).toBe("line 1\nline 2");
  findButton(element, /^Load more$/)?.click();
  await waitText("line 1\nline 2\nline 3");
  expect(element.textContent).not.toContain("Couldn’t load more of this record.");
  expect(continuations).toBe(2);
});

it("gives a failed provider record open its own error and retry", async () => {
  const reference = { providerId: "knowledge", id: "record-open-retry" };
  let opens = 0;
  providerSearchMock([{ reference, excerpt: "Retry open hit" }], () => {
    opens += 1;
    if (opens === 1) {
      throw Object.assign(new Error("temporary provider read failure"), { code: "UNAVAILABLE" });
    }
    return { version: 2, status: "ok", text: "Recovered provider record", truncated: false };
  });
  search("Ada");
  await openResult();
  await waitText("Couldn’t open this memory record.");
  expect(element.textContent).not.toContain("Couldn’t open this memory file.");
  findButton(element, /^Retry$/)?.click();
  await waitText("Recovered provider record");
  expect(opens).toBe(2);
  expect(element.textContent).not.toContain("Couldn’t open this memory record.");
});

it.each(["load-more", "search-again"] as const)(
  "disables provider %s during a same-identity reconnect and restores it",
  async (kind) => {
    const reference = { providerId: "knowledge", id: `record-${kind}` };
    const pages = () => request.mock.calls.filter(([method]) => method === "memory.get");
    const searches = () => request.mock.calls.filter(([method]) => method === "memory.search");
    providerSearchMock([{ reference, excerpt: `Reconnect ${kind} hit` }], (params) =>
      kind === "search-again"
        ? { version: 2, status: "not_found" }
        : params.from === undefined
          ? { version: 2, status: "ok", text: "first page", truncated: true, nextFrom: 2 }
          : { version: 2, status: "ok", text: "second page", truncated: false },
    );
    search("Ada");
    await openResult();
    const retained =
      kind === "load-more" ? "first page" : "This memory record is no longer available.";
    await waitText(retained);
    const action = () =>
      findButton(element, kind === "load-more" ? /^Load more$/ : /^Search again$/);
    update({ connected: false, connectionEpoch: 2 });
    expect(action()?.disabled).toBe(true);
    const pageCalls = pages().length;
    const searchCalls = searches().length;
    action()?.click();
    flush();
    expect(pages()).toHaveLength(pageCalls);
    expect(searches()).toHaveLength(searchCalls);
    expect(element.textContent).toContain(retained);
    update({ connected: true, connectionEpoch: 3 });
    expect(action()?.disabled).toBe(false);
    expect(element.textContent).toContain(retained);
    action()?.click();
    if (kind === "load-more") {
      await waitText("first page\nsecond page");
      expect(pages()).toHaveLength(pageCalls + 1);
    } else {
      await waitForSolid(() => expect(searches()).toHaveLength(searchCalls + 1));
      await waitText(`Reconnect ${kind} hit`);
    }
  },
);

it("gates uncached provider opens while disconnected and keeps cached details usable", async () => {
  const references = [
    { providerId: "knowledge", id: "record-a" },
    { providerId: "knowledge", id: "record-b" },
  ];
  providerSearchMock(
    references.map((reference, index) => ({ reference, excerpt: `Hit ${index}` })),
    (params) =>
      (params.reference as { id?: string }).id === "record-a"
        ? { version: 2, status: "ok", text: "Cached record A", truncated: false }
        : { version: 2, status: "ok", text: "Fresh record B", truncated: false },
  );
  const detailCalls = () => request.mock.calls.filter(([method]) => method === "memory.get");
  search("Ada");
  await waitForSolid(() => expect(rows()).toHaveLength(2));
  clickRow(0);
  await waitText("Cached record A");
  expect(detailCalls()).toHaveLength(1);

  update({ connected: false, connectionEpoch: 2 });
  clickRow(1);
  expect(rows()[1]?.getAttribute("aria-expanded")).toBe("false");
  expect(element.querySelector("#memory-detail-1")).toBeNull();
  expect(element.textContent).not.toContain("Loading the memory record");
  expect(detailCalls()).toHaveLength(1);
  expect(element.textContent).toContain("Cached record A");

  clickRow(0);
  expect(element.querySelector("#memory-detail-0")).toBeNull();
  clickRow(0);
  await waitText("Cached record A");
  expect(detailCalls()).toHaveLength(1);

  update({ connected: true, connectionEpoch: 3 });
  clickRow(1);
  await waitText("Fresh record B");
  expect(detailCalls()).toHaveLength(2);
});

it.each(["open", "load-more"] as const)(
  "shows administrator guidance when a provider record read is denied (%s)",
  async (kind) => {
    const reference = { providerId: "knowledge", id: `record-denied-${kind}` };
    const deniedError = Object.assign(
      new Error(
        "On a shared Gateway, reading an agent's private memory requires an administrator.",
      ),
      { code: "UNAVAILABLE" },
    );
    providerSearchMock([{ reference, excerpt: "Denied record hit" }], (params) => {
      if (kind === "open" || params.from !== undefined) {
        throw deniedError;
      }
      return { version: 2, status: "ok", text: "first page", truncated: true, nextFrom: 2 };
    });
    search("Ada");
    await openResult();
    if (kind === "load-more") {
      await waitText("first page");
      findButton(element, /^Load more$/)?.click();
    }
    await waitText("requires a Gateway administrator");
    expect(element.textContent).toContain("Ask a Gateway administrator for access.");
    expect(element.textContent).not.toContain("Couldn’t open this memory record.");
    expect(element.textContent).not.toContain("Couldn’t load more of this record.");
    expect(findButton(element, /^Retry$/)).toBeUndefined();
    expect(findButton(element, /^Load more$/)).toBeUndefined();
  },
);

it("renegotiates the search contract after a reconnect changes the memory engine", async () => {
  let epoch = 1;
  const providerHit = { providerId: "knowledge", id: "record-before-reconnect" };
  request.mockImplementation(async (method, params) => {
    if (method !== "memory.search") {
      throw new Error(`unexpected request ${method}`);
    }
    if (params.version === 2) {
      return {
        version: 2,
        agentId: "main",
        providerId: "knowledge",
        hits: [{ reference: providerHit, excerpt: "Provider hit before reconnect" }],
      };
    }
    if (epoch === 1) {
      throw providerRuntimeError();
    }
    return searchResponse([{ ...result, snippet: "Legacy Memory Core hit after reconnect" }]);
  });
  const searchCalls = () =>
    request.mock.calls.filter(([method]) => method === "memory.search").map(([, params]) => params);
  search("Ada");
  await waitText("Provider hit before reconnect");
  expect(searchCalls().map((params) => params.version)).toEqual([undefined, 2]);

  search("Ada again");
  await waitText("Provider hit before reconnect");
  expect(searchCalls().map((params) => params.version)).toEqual([undefined, 2, 2]);

  update({ connected: false, connectionEpoch: 2 });
  epoch = 2;
  update({ connected: true, connectionEpoch: 3 });
  search("Ada after reconnect");
  await waitText("Legacy Memory Core hit after reconnect");
  expect(searchCalls().map((params) => params.version)).toEqual([undefined, 2, 2, undefined]);
});

it("uses the provider-returned reference for continuation reads", async () => {
  const hitReference = { providerId: "knowledge", id: "record-resolved-revision" };
  const resolvedReference = { ...hitReference, revision: "1:resolved@vault" };
  providerSearchMock([{ reference: hitReference, excerpt: "Unversioned hit" }], (params) => {
    if (params.from === undefined) {
      return {
        version: 2,
        status: "ok",
        reference: resolvedReference,
        text: "line 1",
        truncated: true,
        nextFrom: 2,
      };
    }
    return {
      version: 2,
      status: "ok",
      reference: { ...resolvedReference, revision: "1:resolved-next@vault" },
      text: "line 2",
      truncated: false,
    };
  });
  search("Ada");
  await openResult();
  await waitText("line 1");
  findButton(element, /^Load more$/)?.click();
  await waitText("line 1\nline 2");
  const calls = request.mock.calls.filter(([method]) => method === "memory.get");
  expect(calls[0]?.[1]).toEqual({ agentId: "main", reference: hitReference });
  expect(calls[1]?.[1]).toEqual({ agentId: "main", reference: resolvedReference, from: 2 });
});

it.each(["search", "detail", "resolve", "reject"])(
  "ignores retired/replaced %s completions",
  async (kind) => {
    const previous = deferred<unknown>();
    const current = deferred<unknown>();
    const replaced = kind === "resolve" || kind === "reject";
    let reads = 0;
    request.mockImplementation((method) =>
      kind !== "search" && method === "memory.search"
        ? Promise.resolve(searchResponse([result]))
        : (reads++ === 0 ? previous : current).promise,
    );
    search();
    if (kind !== "search") {
      await openResult();
    }
    if (replaced) {
      search("Ada again");
      await openResult();
      await waitText("Loading the full memory file");
    } else {
      lifetime.abort();
    }
    if (kind === "resolve") {
      previous.resolve(memoryFileResponse("Retired content"));
    } else {
      previous.reject(new Error("Retired failure"));
    }
    await previous.promise.catch(() => undefined);
    flush();
    expect(formatError).not.toHaveBeenCalled();
    expectText(element, replaced ? ["Loading the full memory file"] : [], ["Retired"]);
    if (replaced) {
      current.resolve(memoryFileResponse("first\nFresh matched content\nthird"));
      await waitMatch("Fresh matched content\nthird");
    }
  },
);

it("hides search when the method is not advertised", () => {
  update({ advertisedMethods: [] });
  expect(element.textContent).toContain("Memory search isn’t available on this page.");
  expect(element.querySelector("form")).toBeNull();
});

it("keeps search disabled when no agent is available", () => {
  update({ agentId: null });
  search();
  expect(submitButton()?.disabled).toBe(true);
  expect(request).not.toHaveBeenCalled();
});

it("blocks offline retries and retries the search after reconnecting", async () => {
  const retried = deferred<MemorySearchResponse>();
  request
    .mockRejectedValueOnce(new Error("index unavailable"))
    .mockReturnValueOnce(retried.promise);
  search("missing");
  const originalInput = input();
  const originalSubmit = submitButton();
  await waitText("Couldn’t search memories.");
  expect(element.textContent).not.toContain("index unavailable");
  update({ connected: false, connectionEpoch: 2 });
  expect(retry()?.disabled).toBe(true);
  retry()?.click();
  expect(request).toHaveBeenCalledTimes(1);
  update({ connected: true, connectionEpoch: 3 });
  expect(retry()?.disabled).toBe(false);
  retry()?.click();
  await waitText("Searching");
  expect(element.textContent).not.toContain("Couldn’t search memories.");
  expect(input()).toBe(originalInput);
  expect(submitButton()).toBe(originalSubmit);
  expect(originalSubmit?.disabled).toBe(true);
  retried.resolve(searchResponse([], { provider: "none", searchMode: "fts-only" }));
  await waitText("No memories matched");
  expect(originalSubmit?.disabled).toBe(false);
});

it("counts one result in the singular and names the search mode", async () => {
  request.mockResolvedValue(searchResponse([result], { provider: "none", searchMode: "fts-only" }));
  search("Ada");
  await waitText("1 result · keyword search");
});

it("shares pending and loaded files across matches while keeping each row's highlight", async () => {
  const second = { ...result, startLine: 1, endLine: 1 };
  const third = { ...second, path: "memory/projects/Open Claw.md" };
  const pending = deferred<unknown>();
  request
    .mockResolvedValueOnce(searchResponse([result, second, third]))
    .mockImplementation((_method, params) =>
      params.path === result.path
        ? pending.promise
        : Promise.resolve(memoryFileResponse("Another memory file")),
    );
  search();
  await waitForSolid(() => expect(element.querySelectorAll("article")).toHaveLength(3));
  const expanded = () => [...rows()].map((button) => button.getAttribute("aria-expanded"));
  clickRow();
  await waitText("Loading the full memory file");
  clickRow(1);
  expect(expanded()).toEqual(["false", "true", "false"]);
  expect(fileReads()).toHaveLength(1);
  pending.resolve(memoryFileResponse(`${matchedContent}\nfourth`));
  await waitMatch("first");
  clickRow();
  expect(match()).toBe("matched two\nmatched three");
  clickRow();
  clickRow();
  expect(fileReads()).toHaveLength(1);
  const fileParams = { agentId: "main", path: result.path };
  expect(request).toHaveBeenCalledWith("agents.workspace.get", fileParams);
  clickRow(2);
  expect(expanded()).toEqual(["false", "false", "true"]);
  expect(rows()[2]?.getAttribute("aria-controls")).toBe("memory-detail-2");
  expect(element.querySelector("#memory-detail-2")).not.toBeNull();
  expect(fileReads()).toHaveLength(2);
});

it("keeps session, absolute, and escaping paths non-expandable", async () => {
  const nonExpandable = [
    { ...result, path: "sessions/main/session-1.jsonl", source: "sessions" as const },
    { ...result, path: "sessions/main/mislabeled.jsonl" },
    { ...result, path: "/external/MEMORY.md" },
    { ...result, path: "C:\\external\\MEMORY.md" },
    { ...result, path: "memory/../outside.md" },
  ];
  request.mockResolvedValue(searchResponse([{ ...result, path: "MEMORY.md" }, ...nonExpandable]));
  search("memory");
  await waitForSolid(() => expect(element.querySelectorAll("article")).toHaveLength(6));
  expect(element.querySelectorAll("article > button")).toHaveLength(1);
  expect(element.querySelectorAll("article > div.settings-row")).toHaveLength(5);
  expect(element.textContent).toContain("chat\u00a0history");
  expect(fileReads()).toHaveLength(0);
});

it("keeps results and the query through a same-identity reconnect and retries interrupted reads", async () => {
  request
    .mockResolvedValueOnce(searchResponse([result]))
    .mockRejectedValueOnce(new Error("gateway closed"))
    .mockResolvedValueOnce(memoryFileResponse(matchedContent));
  search();
  await openResult();
  await waitText("Couldn’t open this memory file.");
  expectText(element, [result.snippet], ["Couldn’t search memories.", "gateway closed"]);
  update({ connected: false, connectionEpoch: 2 });
  expect(submitButton()?.disabled).toBe(true);
  update({ connected: true, connectionEpoch: 3 });
  expect(input().value).toBe("Ada");
  expect(element.textContent).toContain(result.snippet);
  expect(request.mock.calls.filter(([method]) => method === "memory.search")).toHaveLength(1);

  clickRow();
  clickRow();
  await waitMatch("matched two\nmatched three");
  expect(fileReads()).toHaveLength(2);
});

it.each([
  ["workspace_file_not_found", "This memory file isn’t available to preview."],
  ["workspace_file_too_large", "This memory file is too large to preview."],
  ["workspace_file_unsupported", "This memory file can’t be shown as text."],
  [null, "This memory file can’t be shown as text."],
])("shows the known file-preview limit without raw details: %s", async (type, notice) => {
  request.mockResolvedValueOnce(searchResponse([result]));
  if (type) {
    request.mockRejectedValueOnce(
      Object.assign(new Error("private file details"), { details: { type } }),
    );
  } else {
    request.mockResolvedValueOnce({ file: { encoding: "base64", content: "cHJpdmF0ZQ==" } });
  }
  search();
  await openResult();
  await waitText(notice);
  expectText(element, [result.snippet], ["private file details", "cHJpdmF0ZQ=="]);
});

it("shows stale guidance alongside empty results and clears it after a fresh search", async () => {
  const warning =
    "Memory index is stale: index scope changed (owner: configuration, code: scope). Search results may be incomplete.";
  const action =
    "Run: openclaw memory status --index --agent main. Rebuilding uses keyword indexing only and does not call an embedding provider.";
  const fresh = { ...result, snippet: "Freshly indexed Ada prefers careful reviews." };
  request
    .mockResolvedValueOnce(
      searchResponse([], {
        provider: "none",
        searchMode: "fts-only",
        stale: true,
        warning,
        action,
      }),
    )
    .mockResolvedValueOnce(searchResponse([fresh], { provider: "none", searchMode: "fts-only" }));
  search();
  await waitText("No memories matched");
  const readText = () => (element.textContent ?? "").replace(/\s+/gu, " ").trim();
  expect(element.querySelectorAll("article")).toHaveLength(0);
  expect.soft(readText(), "stale result warning").toContain(warning);
  expect.soft(readText(), "agent-scoped recovery guidance").toContain(action);
  search("Ada fresh");
  await waitForSolid(() => expect(readText()).toContain(fresh.snippet));
  expect(readText()).not.toContain(warning);
  expect(readText()).not.toContain(action);
});

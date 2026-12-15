/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  appendPage,
  createHarness,
  requestCount,
  waitForProviders,
} from "./model-providers-page.test-support.tsx";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function advertiseSearch(h: ReturnType<typeof createHarness>, providers?: Record<string, unknown>) {
  h.snapshot.hello!.features!.methods!.push(
    "ollama.pull.start",
    "ollama.pull.cancel",
    "llmman.search",
    "llmman.search.cancel",
  );
  const original = h.request.getMockImplementation()!;
  h.request.mockImplementation(async (method: string) => {
    if (method === "llmman.search") {
      return {
        status: "ok",
        models: [{ name: "docker.io/ai/qwen3", registry: "docker", size: 2_000_000_000, fit: 12 }],
      };
    }
    if (method === "ollama.pull.start") {
      return { outcome: "succeeded" };
    }
    const reply = await original(method);
    return method === "config.get" && providers
      ? { ...(reply as object), config: { models: { providers } } }
      : reply;
  });
}

const searchBox = (page: ReturnType<typeof appendPage>) =>
  page.querySelector<HTMLInputElement>('input[type="search"][aria-label^="Search Docker Hub"]');

it("searches llmman from Settings > Models, fills the model and pulls it", async () => {
  const h = createHarness("main");
  advertiseSearch(h);
  const page = appendPage(h.context);
  await waitForProviders(page);
  const box = await vi.waitFor(() => {
    const found = searchBox(page);
    expect(found).not.toBeNull();
    return found!;
  });
  const reads = requestCount(h.request, "models.authStatus");

  box.value = "qwen";
  box.dispatchEvent(new Event("input", { bubbles: true }));
  const row = await vi.waitFor(
    () => {
      const found = page.querySelector<HTMLButtonElement>("button.model-search__row");
      expect(found).not.toBeNull();
      return found!;
    },
    { timeout: 2000 },
  );
  expect(requestCount(h.request, "ollama.pull.start")).toBe(0);
  row.click();

  const model = page.querySelector<HTMLInputElement>('input[aria-label="Model"]')!;
  await waitForSolid(() => expect(model.value).toBe("docker.io/ai/qwen3"));
  expect(requestCount(h.request, "ollama.pull.start")).toBe(0);
  page
    .querySelector<HTMLButtonElement>(".model-providers__inline-form button[type=submit]")!
    .click();

  await waitForSolid(() => {
    expect(h.request).toHaveBeenCalledWith(
      "llmman.search",
      { query: "qwen", searchId: expect.any(String), agentId: "main" },
      expect.anything(),
    );
    expect(h.request).toHaveBeenCalledWith(
      "ollama.pull.start",
      expect.objectContaining({ provider: "llmman", model: "docker.io/ai/qwen3" }),
      { timeoutMs: null },
    );
    expect(requestCount(h.request, "models.authStatus")).toBeGreaterThan(reads);
  });
});

it("offers no search when only the pull methods are advertised and llmman is selected", async () => {
  const h = createHarness("main");
  h.snapshot.hello!.features!.methods!.push("ollama.pull.start", "ollama.pull.cancel");
  const page = appendPage(h.context);
  await waitForProviders(page);
  await vi.waitFor(() => expect(page.querySelector('input[aria-label="Model"]')).not.toBeNull());

  expect(page.querySelector<HTMLInputElement>('input[type=radio][value="llmman"]')?.checked).toBe(
    true,
  );
  expect(searchBox(page)).toBeNull();
  expect(requestCount(h.request, "llmman.search")).toBe(0);
});

it("offers no search when Ollama is the only configured server", async () => {
  const h = createHarness("main");
  advertiseSearch(h, { ollama: { baseUrl: "http://127.0.0.1:11434", api: "ollama", models: [] } });
  const page = appendPage(h.context);
  await waitForProviders(page);
  await waitForSolid(() =>
    expect(page.querySelector<HTMLInputElement>('input[type=radio][value="ollama"]')?.checked).toBe(
      true,
    ),
  );

  expect(searchBox(page)).toBeNull();
  expect(requestCount(h.request, "llmman.search")).toBe(0);
});

it("searches as the agent selected in Models and starts over when the selection changes", async () => {
  const h = createHarness("writer");
  advertiseSearch(h);
  const page = appendPage(h.context);
  await waitForProviders(page);
  const box = await vi.waitFor(() => {
    const found = searchBox(page);
    expect(found).not.toBeNull();
    return found!;
  });

  box.value = "qwen";
  box.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(page.querySelector("button.model-search__row")).not.toBeNull(), {
    timeout: 2000,
  });
  expect(h.request).toHaveBeenCalledWith(
    "llmman.search",
    { query: "qwen", searchId: expect.any(String), agentId: "writer" },
    expect.anything(),
  );

  h.settingsAgentSelection.state.selectedId = "main";
  h.notifySelection();

  await waitForSolid(() => {
    expect(page.querySelector("button.model-search__row")).toBeNull();
    expect(searchBox(page)!.value).toBe("");
  });
  const fresh = searchBox(page)!;
  fresh.value = "qwen";
  fresh.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(
    () =>
      expect(h.request).toHaveBeenCalledWith(
        "llmman.search",
        { query: "qwen", searchId: expect.any(String), agentId: "main" },
        expect.anything(),
      ),
    { timeout: 2000 },
  );
});

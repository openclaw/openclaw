/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  appendPage,
  createHarness,
  requestCount,
  waitForProviders,
} from "./model-providers-page.test-support.tsx";

useMockCleanup({ clearBody: true });

function advertisePull(
  h: ReturnType<typeof createHarness>,
  outcome = "succeeded",
  providers?: Record<string, unknown>,
) {
  h.snapshot.hello!.features!.methods!.push("ollama.pull.start", "ollama.pull.cancel");
  const original = h.request.getMockImplementation()!;
  h.request.mockImplementation(async (method: string) => {
    if (method === "ollama.pull.start") {
      return { outcome };
    }
    const reply = await original(method);
    return method === "config.get" && providers
      ? { ...(reply as object), config: { models: { providers } } }
      : reply;
  });
}

async function pull(page: ReturnType<typeof appendPage>, model: string) {
  const input = await vi.waitFor(() => {
    const found = page.querySelector<HTMLInputElement>('input[aria-label="Model"]');
    expect(found).not.toBeNull();
    return found!;
  });
  input.value = model;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const submit = () =>
    page.querySelector<HTMLButtonElement>(".model-providers__inline-form button[type=submit]")!;
  await waitForSolid(() => expect(submit().disabled).toBe(false));
  submit().click();
}

it("offers Pull a model on the Models page and re-reads provider data after a pull", async () => {
  const h = createHarness("main");
  advertisePull(h);
  const page = appendPage(h.context);
  await waitForProviders(page);
  const input = await vi.waitFor(() => {
    const found = page.querySelector<HTMLInputElement>('input[aria-label="Model"]');
    expect(found).not.toBeNull();
    return found!;
  });
  const reads = requestCount(h.request, "models.authStatus");

  input.value = "qwen3.8";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await waitForSolid(() =>
    expect(
      page.querySelector<HTMLButtonElement>(".model-providers__inline-form button[type=submit]")
        ?.disabled,
    ).toBe(false),
  );
  expect(requestCount(h.request, "ollama.pull.start")).toBe(0);
  page
    .querySelector<HTMLButtonElement>(".model-providers__inline-form button[type=submit]")!
    .click();

  await waitForSolid(() => {
    expect(h.request).toHaveBeenCalledWith(
      "ollama.pull.start",
      expect.objectContaining({ provider: "llmman", model: "qwen3.8" }),
      { timeoutMs: null },
    );
    expect(requestCount(h.request, "models.authStatus")).toBeGreaterThan(reads);
  });
});

it("hides Pull a model when the Gateway does not offer it", async () => {
  const h = createHarness("main");
  const page = appendPage(h.context);
  await waitForProviders(page);

  expect(page.querySelector('input[aria-label="Model"]')).toBeNull();
});

it("says llmman may keep downloading when the Gateway only stopped watching", async () => {
  const h = createHarness("main");
  advertisePull(h, "detached");
  const page = appendPage(h.context);
  await waitForProviders(page);
  const input = await vi.waitFor(() => {
    const found = page.querySelector<HTMLInputElement>('input[aria-label="Model"]');
    expect(found).not.toBeNull();
    return found!;
  });
  const reads = requestCount(h.request, "models.authStatus");

  input.value = "qwen3.8";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const submit = () =>
    page.querySelector<HTMLButtonElement>(".model-providers__inline-form button[type=submit]")!;
  await waitForSolid(() => expect(submit().disabled).toBe(false));
  submit().click();

  await waitForSolid(() =>
    expect(page.querySelector(".callout.info")?.textContent).toContain(
      "Stopped watching qwen3.8. llmman may still be downloading it; check the llmman server.",
    ),
  );
  expect(requestCount(h.request, "models.authStatus")).toBe(reads);
});

it("pulls through Ollama when it is the only configured server", async () => {
  const h = createHarness("main");
  advertisePull(h, "succeeded", {
    ollama: { baseUrl: "http://127.0.0.1:11434", api: "ollama", models: [] },
  });
  const page = appendPage(h.context);
  await waitForProviders(page);
  await waitForSolid(() =>
    expect(page.querySelector<HTMLInputElement>('input[type=radio][value="ollama"]')?.checked).toBe(
      true,
    ),
  );

  await pull(page, "gemma4:e4b");

  await waitForSolid(() =>
    expect(h.request).toHaveBeenCalledWith(
      "ollama.pull.start",
      expect.objectContaining({ provider: "ollama", model: "gemma4:e4b" }),
      { timeoutMs: null },
    ),
  );
});

/* @vitest-environment jsdom */

import { fireEvent } from "@solidjs/testing-library";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createApplicationGateway } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createModelPullSection } from "./model-pull-section.tsx";
import { fitTier } from "./model-search.ts";

const SEARCH = "ollama.pull.search";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

function mount(request: GatewayRequestHandler, methods?: string[]) {
  const application = createApplicationGateway();
  application.publish({
    ...application.gateway.snapshot,
    client: createTestGatewayClient(request),
    phase: "connected",
    hello: {
      type: "hello-ok",
      protocol: 3,
      auth: { role: "operator", scopes: ["operator.admin"] },
      features: { methods: methods ?? ["ollama.pull.start", "ollama.pull.cancel", SEARCH] },
    } as never,
  });
  return mountSolid(() => {
    const ModelPullSection = createModelPullSection(application.gateway);
    return <ModelPullSection onPulled={() => undefined} configuredProviders={[]} />;
  });
}

type View = ReturnType<typeof mount>;

const searchBox = (view: View) => view.queryByRole("searchbox", { name: "Search llmman models" });

function type(view: View, value: string) {
  fireEvent.input(searchBox(view)!, { target: { value } });
}

const elapse = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const searches = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([method]) => method === SEARCH);

it("rates a memory fit by the llmman search thresholds", () => {
  expect([undefined, 0, 60, 61, 90, 91, 120].map(fitTier)).toEqual([
    undefined,
    "ok",
    "ok",
    "tight",
    "tight",
    "high",
    "high",
  ]);
});

it("searches once after the person stops typing and lists name, source, pulls and memory fit", async () => {
  const request = vi.fn<GatewayRequestHandler>(async () => ({
    models: [
      { name: "docker.io/ai/qwen3:8B", pulls: 1_200_000, size: 5_000_000_000, fit: 16 },
      { name: "docker.io/ai/mid", fit: 70 },
      { name: "hf.co/org/model", size: 1_073_741_824, fit: 110 },
      { name: "plain-ref", size: 1_073_741_824 },
    ],
  }));
  const view = mount(request);

  type(view, "q");
  type(view, "qw");
  type(view, " qwen ");
  await elapse(299);
  expect(request).not.toHaveBeenCalled();
  await elapse(1);

  await waitForSolid(() => expect(view.getByText("docker.io/ai/qwen3:8B")).toBeTruthy());
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith(SEARCH, { provider: "llmman", query: "qwen" });
  expect(view.getByText("Docker Hub · 1.2M pulls")).toBeTruthy();
  expect(view.getByText("Hugging Face")).toBeTruthy();
  const fits = [
    ["4.7 GB, 16% of the llmman server's model memory", "ok"],
    ["70% of the llmman server's model memory", "tight"],
    ["1.0 GB, 110% of the llmman server's model memory", "high"],
    ["1.0 GB", null],
  ];
  for (const [text, tier] of fits) {
    expect(view.getByText(text!).getAttribute("data-fit")).toBe(tier);
  }
});

it("ignores a reply for an older query and sends each newer query once, after its own pause", async () => {
  const first = createDeferred<unknown>();
  const second = createDeferred<unknown>();
  const replies = [first, second];
  const request = vi.fn<GatewayRequestHandler>(async () => replies.shift()!.promise);
  const view = mount(request);

  type(view, "qw");
  await elapse(300);
  type(view, "qwen");
  await elapse(300);
  type(view, "qwen3");
  first.resolve({ models: [{ name: "old-result" }] });
  await elapse(299);

  expect(searches(request)).toHaveLength(1);
  expect(view.queryByText("old-result")).toBeNull();
  await elapse(1);
  expect(searches(request)).toHaveLength(2);
  expect(request).toHaveBeenLastCalledWith(SEARCH, { provider: "llmman", query: "qwen3" });

  second.resolve({ models: [{ name: "new-result" }] });
  await waitForSolid(() => expect(view.getByText("new-result")).toBeTruthy());
  await elapse(1000);
  expect(searches(request)).toHaveLength(2);
  expect(view.queryByText("Searching…")).toBeNull();
  expect(view.queryByText("old-result")).toBeNull();
});

it("replaces the previous rows with a Searching line instead of shifting them", async () => {
  const next = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>();
  request.mockResolvedValueOnce({ models: [{ name: "first-result" }] });
  request.mockImplementationOnce(async () => next.promise);
  const view = mount(request);
  type(view, "one");
  await elapse(300);
  await waitForSolid(() => expect(view.getByText("first-result")).toBeTruthy());

  type(view, "two");
  await elapse(300);

  await waitForSolid(() => expect(view.getByText("Searching…")).toBeTruthy());
  expect(view.queryByText("first-result")).toBeNull();
  expect(
    view.container.querySelector(".model-pull-search__results")?.textContent,
    "the Searching line takes the rows' place inside the list",
  ).toBe("Searching…");
  next.resolve({ models: [] });
  await waitForSolid(() => expect(view.getByText("No models found.")).toBeTruthy());
  expect(view.queryByText("Searching…")).toBeNull();
});

it("drops a reply that arrives after the box was cleared", async () => {
  const pending = createDeferred<unknown>();
  const view = mount(async () => pending.promise);

  type(view, "qwen");
  await elapse(300);
  type(view, "");
  pending.resolve({ models: [{ name: "late-result" }] });
  await elapse(0);

  expect(view.queryByText("late-result")).toBeNull();
  expect(view.queryByText("Searching…")).toBeNull();
});

it("fills the Model field when a result is chosen and starts no pull", async () => {
  const request = vi.fn<GatewayRequestHandler>(async () => ({
    models: [{ name: "docker.io/ai/qwen3:8B" }],
  }));
  const view = mount(request);
  type(view, "qwen");
  await elapse(300);
  await waitForSolid(() => expect(view.getByText("docker.io/ai/qwen3:8B")).toBeTruthy());

  fireEvent.click(view.getByRole("button", { name: /docker\.io\/ai\/qwen3:8B/ }));

  await waitForSolid(() =>
    expect((view.getByRole("textbox", { name: "Model" }) as HTMLInputElement).value).toBe(
      "docker.io/ai/qwen3:8B",
    ),
  );
  expect(request.mock.calls.map(([method]) => method)).toEqual([SEARCH]);
});

it("shows the Gateway's message with a Retry that sends the current query once", async () => {
  const retried = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>();
  request.mockRejectedValueOnce(new Error("llmman is not running"));
  request.mockImplementationOnce(async () => retried.promise);
  const view = mount(request);
  type(view, "qwen");
  await elapse(300);
  await waitForSolid(() =>
    expect(view.getByRole("alert").textContent).toContain("llmman is not running"),
  );

  type(view, "qwen3");
  await elapse(100);
  fireEvent.click(view.getByRole("button", { name: "Retry search" }));
  await waitForSolid(() => expect(view.getByText("Searching…")).toBeTruthy());
  retried.resolve({ models: [{ name: "docker.io/ai/qwen3:8B" }] });
  await waitForSolid(() => expect(view.getByText("docker.io/ai/qwen3:8B")).toBeTruthy());
  await elapse(1000);

  expect(view.queryByRole("alert")).toBeNull();
  expect(view.queryByText("Searching…")).toBeNull();
  expect(searches(request).map(([, params]) => params)).toEqual([
    { provider: "llmman", query: "qwen" },
    { provider: "llmman", query: "qwen3" },
  ]);
});

it("reserves no result area until there is a query, and collapses it again when cleared", async () => {
  const pending = createDeferred<unknown>();
  const view = mount(async () => pending.promise);
  const results = () => view.container.querySelector(".model-pull-search__results");
  expect(searchBox(view)).toBeTruthy();
  expect(results()).toBeNull();

  type(view, "qwen");
  await elapse(300);
  await waitForSolid(() => expect(view.getByText("Searching…")).toBeTruthy());
  expect(results()).toBeNull();
  pending.resolve({ models: [{ name: "docker.io/ai/qwen3" }] });
  await waitForSolid(() => expect(view.getByText("docker.io/ai/qwen3")).toBeTruthy());
  expect(results()).not.toBeNull();

  type(view, "");
  await waitForSolid(() => expect(results()).toBeNull());
});

it("sizes the no-match and error notes to their text instead of the result box", async () => {
  let reply: () => Promise<unknown> = async () => ({ models: [] });
  const view = mount(async () => reply());
  const results = () => view.container.querySelector(".model-pull-search__results");

  type(view, "zzz");
  await elapse(300);
  await waitForSolid(() => expect(view.getByText("No models found.")).toBeTruthy());
  await waitForSolid(() => expect(results()).toBeNull());

  reply = async () => {
    throw new Error("Search isn't available on this llmman server.");
  };
  type(view, "gemma");
  await elapse(300);
  await waitForSolid(() => expect(view.getByRole("alert")).toBeTruthy());
  expect(results()).toBeNull();
});

it("keeps the result box for later no-match and error notes until the query is cleared", async () => {
  let reply: () => Promise<unknown> = async () => ({ models: [{ name: "docker.io/ai/qwen3" }] });
  const view = mount(async () => reply());
  const results = () => view.container.querySelector(".model-pull-search__results");

  type(view, "qwen");
  await elapse(300);
  await waitForSolid(() => expect(view.getByText("docker.io/ai/qwen3")).toBeTruthy());

  reply = async () => {
    throw new Error("Search isn't available on this llmman server.");
  };
  type(view, "gemma");
  await elapse(300);
  await waitForSolid(() => expect(results()?.querySelector('[role="alert"]')).toBeTruthy());

  reply = async () => ({ models: [] });
  type(view, "zzz");
  await elapse(300);
  await waitForSolid(() => expect(results()?.textContent).toContain("No models found."));

  type(view, "");
  await waitForSolid(() => expect(results()).toBeNull());
});

it("disables Retry with the search box while a pull runs", async () => {
  const pull = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>(async (method) => {
    if (method === SEARCH) {
      throw new Error("llmman is not running");
    }
    return pull.promise;
  });
  const view = mount(request);
  type(view, "qwen");
  await elapse(300);
  const retry = await waitForSolid(
    () => view.getByRole("button", { name: "Retry search" }) as HTMLButtonElement,
  );
  expect(retry.disabled).toBe(false);

  fireEvent.input(view.getByRole("textbox", { name: "Model" }), {
    target: { value: "gemma4:e4b" },
  });
  const pullButton = view.getByRole("button", { name: "Pull" }) as HTMLButtonElement;
  await waitForSolid(() => expect(pullButton.disabled).toBe(false));
  fireEvent.click(pullButton);

  await waitForSolid(() => expect(retry.disabled).toBe(true));
  expect((searchBox(view) as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(retry);
  await elapse(1000);
  expect(searches(request)).toHaveLength(1);

  pull.resolve({ outcome: "succeeded" });
  await waitForSolid(() => expect(retry.disabled).toBe(false));
});

it("has no search box for Ollama and drops the search when switching servers", async () => {
  const request = vi.fn<GatewayRequestHandler>(async () => ({ models: [{ name: "kept?" }] }));
  const view = mount(request);
  type(view, "qwen");
  await elapse(300);
  await waitForSolid(() => expect(view.getByText("kept?")).toBeTruthy());

  fireEvent.click(view.getAllByRole("radio")[1]!);
  await waitForSolid(() => expect(searchBox(view)).toBeNull());
  expect(view.queryByText("kept?")).toBeNull();

  fireEvent.click(view.getAllByRole("radio")[0]!);
  await waitForSolid(() => expect(searchBox(view)).toBeTruthy());
  expect(view.queryByText("kept?")).toBeNull();
});

it("hides the search box when the Gateway does not know the method", () => {
  const view = mount(async () => ({}), ["ollama.pull.start", "ollama.pull.cancel"]);

  expect(searchBox(view)).toBeNull();
  expect(view.getByRole("textbox", { name: "Model" })).toBeTruthy();
});

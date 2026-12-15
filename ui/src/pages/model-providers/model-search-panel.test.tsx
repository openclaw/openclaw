/* @vitest-environment jsdom */

import { fireEvent } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createApplicationGateway } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createModelPullSection } from "./model-pull-section.tsx";

const MODEL_SEARCH_DEBOUNCE_MS = 300;
const MODEL_SEARCH_MAX_QUERY_LENGTH = 200;
const METHODS = [
  "ollama.pull.start",
  "ollama.pull.cancel",
  "llmman.search",
  "llmman.search.cancel",
];

function connect(
  request: GatewayRequestHandler,
  hello: { methods?: string[]; scopes?: string[] } = {},
) {
  const application = createApplicationGateway();
  application.publish({
    ...application.gateway.snapshot,
    client: createTestGatewayClient(request),
    phase: "connected",
    hello: {
      type: "hello-ok",
      protocol: 3,
      auth: { role: "operator", scopes: hello.scopes ?? ["operator.admin"] },
      features: { methods: hello.methods ?? METHODS },
    } as never,
  });
  return application;
}

function mount(
  request: GatewayRequestHandler,
  hello: { methods?: string[]; scopes?: string[] } = {},
  configuredProviders: string[] = [],
  selectedAgentId: () => string = () => "",
) {
  const application = connect(request, hello);
  const onPulled = vi.fn();
  const mounted = mountSolid(() => {
    const ModelPullSection = createModelPullSection(application.gateway, selectedAgentId);
    return <ModelPullSection onPulled={onPulled} configuredProviders={configuredProviders} />;
  });
  return { ...mounted, application, onPulled };
}

type View = ReturnType<typeof mount>;

const searchBox = (view: View) =>
  view.queryByRole("searchbox", {
    name: "Search Docker Hub and Hugging Face",
  }) as HTMLInputElement | null;
const modelField = (view: View) => view.getByRole("textbox", { name: "Model" }) as HTMLInputElement;
const rows = (view: View) =>
  Array.from(view.container.querySelectorAll<HTMLButtonElement>("button.model-search__row"));

const ROWS = [
  {
    name: "docker.io/ai/qwen3",
    registry: "docker",
    pulls: 1_200_000,
    likes: 321,
    updated: "2020-01-01T00:00:00Z",
    size: 2_000_000_000,
    fit: 12,
  },
  { name: "hf.co/Qwen/Qwen3-14B", registry: "huggingface", size: 9_000_000_000, fit: 61 },
  { name: "hf.co/Qwen/Qwen3-32B", registry: "huggingface", size: 20_000_000_000, fit: 90 },
  { name: "hf.co/Qwen/Qwen3-235B", registry: "huggingface", size: 140_000_000_000, fit: 91 },
  { name: "hf.co/Qwen/Qwen3-8B", registry: "huggingface", size: 5_000_000_000, fit: 60 },
  { name: "hf.co/Qwen/Qwen3-1B" },
];

function searchHandler(
  searches: unknown[],
  reply: (query: string) => unknown = () => ({ status: "ok", models: ROWS }),
): GatewayRequestHandler {
  return async (method, params) => {
    if (method === "llmman.search") {
      searches.push(params);
      return reply((params as { query: string }).query);
    }
    return { outcome: "succeeded" };
  };
}

async function searchFor(view: View, query: string) {
  fireEvent.input(searchBox(view)!, { target: { value: query } });
  await waitForSolid(() => expect(rows(view).length).toBeGreaterThan(0), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });
}

it("shows search for llmman only, and only when the Gateway offers the method", async () => {
  const offered = mount(async () => ({}));
  expect(searchBox(offered)).not.toBeNull();
  fireEvent.click(offered.getAllByRole("radio")[1]!);
  await waitForSolid(() => expect(searchBox(offered)).toBeNull());
  fireEvent.click(offered.getAllByRole("radio")[0]!);
  await waitForSolid(() => expect(searchBox(offered)).not.toBeNull());
  offered.unmount();

  const missing = mount(async () => ({}), { methods: ["ollama.pull.start", "ollama.pull.cancel"] });
  expect(missing.queryByRole("textbox", { name: "Model" })).not.toBeNull();
  expect(searchBox(missing)).toBeNull();
  missing.unmount();

  const ollamaOnly = mount(async () => ({}), {}, ["ollama"]);
  expect(searchBox(ollamaOnly)).toBeNull();
  expect(ollamaOnly.getByRole("textbox", { name: "Model" })).toBeTruthy();
});

it("hides search from a caller without the admin scope even when the Gateway offers the method", async () => {
  const request = vi.fn(searchHandler([]));
  const reader = mount(request, { scopes: ["operator.read", "operator.write"] });

  await waitForSolid(() => expect(searchBox(reader)).toBeNull());
  expect(reader.container.querySelector(".model-search")).toBeNull();
  expect(request.mock.calls.some(([method]) => method === "llmman.search")).toBe(false);
  reader.unmount();

  const admin = mount(request, { scopes: ["operator.admin"] });
  expect(searchBox(admin)).not.toBeNull();
});

it("lists results with registry, counts, age and a fit colour, and downloads nothing", async () => {
  const searches: unknown[] = [];
  const request = vi.fn(searchHandler(searches));
  const view = mount(request);

  await searchFor(view, "qwen");

  expect(searches).toEqual([{ query: "qwen", searchId: expect.any(String) }]);
  expect(request.mock.calls.some(([method]) => method === "ollama.pull.start")).toBe(false);
  const found = rows(view);
  expect(found.map((row) => row.querySelector(".model-search__name")?.textContent)).toEqual(
    ROWS.map((row) => row.name),
  );
  expect(
    found.map((row) => row.querySelector(".model-search__fit")?.getAttribute("data-fit")),
  ).toEqual(["comfortable", "tight", "tight", "high", "comfortable", "unknown"]);
  const first = found[0]!;
  expect(first.querySelector(".model-search__meta")?.textContent).toMatch(
    /^Docker Hub · 1\.2M pulls · 321 likes · Updated .+/,
  );
  expect(first.querySelector(".model-search__fit")?.textContent).toBe(
    "1.9 GB, 12% of the llmman server’s model memory",
  );
  expect(first.getAttribute("aria-label")).toContain("Use docker.io/ai/qwen3.");
  expect(first.getAttribute("aria-label")).toContain("Comfortable fit on the llmman server");
  expect(found[3]!.getAttribute("aria-label")).toContain(
    "High memory use: little headroom on the llmman server",
  );
  expect(found[5]!.getAttribute("aria-label")).toContain("Fit unknown");
  expect(found[5]!.querySelector(".model-search__fit")?.textContent).toBe("–");
  expect(view.getByRole("list", { name: "Model search results" })).toBeTruthy();
  expect(view.getByRole("status").textContent).toBe("Results (6)");
});

it("renders registry-controlled names and dates as text, and passes the name on verbatim", async () => {
  const hostile = "hf.co/evil/<img/src=x/onerror=alert(1)>";
  const searches: unknown[] = [];
  const request = vi.fn(
    searchHandler(searches, () => ({
      status: "ok",
      models: [{ name: hostile, updated: "<script>alert(2)</script>", pulls: 5 }],
    })),
  );
  const view = mount(request);

  await searchFor(view, "evil");

  expect(view.container.querySelector("img, script")).toBeNull();
  const row = rows(view)[0]!;
  expect(row.querySelector(".model-search__name")?.textContent).toBe(hostile);
  expect(row.getAttribute("aria-label")).toContain(hostile);
  expect(row.querySelector(".model-search__meta")?.textContent).not.toContain("<script>");

  fireEvent.click(row);
  await waitForSolid(() => expect(modelField(view).value).toBe(hostile));
  fireEvent.click(view.getByRole("button", { name: "Pull" }));

  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith(
      "ollama.pull.start",
      expect.objectContaining({ provider: "llmman", model: hostile }),
      { timeoutMs: null },
    ),
  );
});

it("lists every one of 128 rows with long names, in one scrolling list", async () => {
  const longName = `hf.co/${"organisation".repeat(8)}/${"model-name-".repeat(20)}`;
  const many = Array.from({ length: 128 }, (_, index) => ({
    name: `${longName}-${index}`,
    registry: "huggingface",
    size: 1_000_000_000,
    fit: index,
  }));
  const view = mount(searchHandler([], () => ({ status: "ok", models: many })));

  await searchFor(view, "model");

  expect(rows(view)).toHaveLength(128);
  expect(view.container.querySelectorAll("ul.model-search__list")).toHaveLength(1);
  expect(rows(view).filter((row) => row.tabIndex === 0)).toHaveLength(1);
  expect(view.getByRole("status").textContent).toBe("Results (128)");
});

it("fills the model field from a result without pulling, and the Pull button then pulls it", async () => {
  const searches: unknown[] = [];
  const request = vi.fn(searchHandler(searches));
  const view = mount(request);
  await searchFor(view, "qwen");

  fireEvent.click(rows(view)[1]!);

  await waitForSolid(() => expect(modelField(view).value).toBe("hf.co/Qwen/Qwen3-14B"));
  expect(request.mock.calls.some(([method]) => method === "ollama.pull.start")).toBe(false);
  expect(rows(view)[1]!.getAttribute("aria-pressed")).toBe("true");
  expect(rows(view)[0]!.getAttribute("aria-pressed")).toBe("false");

  fireEvent.click(view.getByRole("button", { name: "Pull" }));

  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith(
      "ollama.pull.start",
      expect.objectContaining({ provider: "llmman", model: "hf.co/Qwen/Qwen3-14B" }),
      { timeoutMs: null },
    ),
  );
});

it("selects with the keyboard: arrows move between the box and the results", async () => {
  const view = mount(searchHandler([]));
  await searchFor(view, "qwen");
  const input = searchBox(view)!;
  input.focus();

  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(document.activeElement).toBe(rows(view)[0]);
  fireEvent.keyDown(view.getByRole("list"), { key: "ArrowDown" });
  expect(document.activeElement).toBe(rows(view)[1]);
  await waitForSolid(() =>
    expect(rows(view).map((row) => row.tabIndex)).toEqual([-1, 0, -1, -1, -1, -1]),
  );
  fireEvent.keyDown(view.getByRole("list"), { key: "End" });
  expect(document.activeElement).toBe(rows(view)[5]);
  fireEvent.keyDown(view.getByRole("list"), { key: "ArrowDown" });
  expect(document.activeElement).toBe(rows(view)[5]);
  fireEvent.keyDown(view.getByRole("list"), { key: "Home" });
  expect(document.activeElement).toBe(rows(view)[0]);
  fireEvent.keyDown(view.getByRole("list"), { key: "ArrowUp" });
  expect(document.activeElement).toBe(input);
});

it("shows popular models when the empty box is focused", async () => {
  const searches: unknown[] = [];
  const view = mount(searchHandler(searches));
  expect(view.getByRole("status").textContent).toContain("Select the search box");

  fireEvent.focus(searchBox(view)!);

  await waitForSolid(() => expect(view.getByRole("status").textContent).toBe("Popular models"));
  expect(searches).toEqual([{ query: "", searchId: expect.any(String) }]);
  expect(rows(view)).toHaveLength(ROWS.length);
});

it("says when nothing matches", async () => {
  const view = mount(searchHandler([], () => ({ status: "ok", models: [] })));

  fireEvent.input(searchBox(view)!, { target: { value: "zzzz" } });

  await waitForSolid(() => expect(view.getByRole("status").textContent).toBe("No models found."), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });
  expect(view.container.querySelector(".model-search__empty")?.textContent).toBe(
    "Try another name, or type a model reference below and press Pull.",
  );
  expect(view.queryByRole("list")).toBeNull();
});

it("keeps the no-results guidance in the scrollable body for a long query", async () => {
  const view = mount(searchHandler([], () => ({ status: "ok", models: [] })));
  const query = "qwen coder ".repeat(19).slice(0, MODEL_SEARCH_MAX_QUERY_LENGTH);
  expect(query).toHaveLength(MODEL_SEARCH_MAX_QUERY_LENGTH);

  fireEvent.input(searchBox(view)!, { target: { value: query } });

  await waitForSolid(
    () => expect(view.container.querySelector(".model-search__empty")).not.toBeNull(),
    { timeout: MODEL_SEARCH_DEBOUNCE_MS + 700 },
  );
  const status = view.getByRole("status");
  const guidance = view.container.querySelector(".model-search__empty")!;
  expect(status.textContent).toBe("No models found.");
  expect(status.textContent).not.toContain("qwen");
  expect(status.getAttribute("title")).toBe(query.trim());
  expect(guidance.closest(".model-search__body")).not.toBeNull();
  expect(status.contains(guidance)).toBe(false);
  expect(guidance.textContent).toContain("press Pull");
});

it("shows only the newest answer when replies arrive out of order", async () => {
  const slow = createDeferred<unknown>();
  const replies = [
    slow.promise,
    Promise.resolve({ status: "ok", models: [{ name: "docker.io/ai/qwen3" }] }),
  ];
  const request = vi.fn<GatewayRequestHandler>(async (method) =>
    method === "llmman.search" ? replies.shift() : {},
  );
  const view = mount(request);
  const searchesSent = () => request.mock.calls.filter(([m]) => m === "llmman.search").length;
  fireEvent.input(searchBox(view)!, { target: { value: "qw" } });
  await waitForSolid(() => expect(searchesSent()).toBe(1), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });
  fireEvent.input(searchBox(view)!, { target: { value: "qwen3" } });
  await waitForSolid(() => expect(rows(view)).toHaveLength(1), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });

  slow.resolve({ status: "ok", models: [{ name: "docker.io/ai/old" }] });
  await slow.promise;
  await waitForSolid(() => expect(view.getByRole("status").textContent).toBe("Results (1)"));

  expect(rows(view).map((row) => row.querySelector(".model-search__name")?.textContent)).toEqual([
    "docker.io/ai/qwen3",
  ]);
});

it("keeps manual typing and pulling working after a failed search, and retries by name", async () => {
  const replies: Array<() => unknown> = [
    () => ({ status: "failed", reason: "unreachable", message: "x" }),
    () => ({ status: "ok", models: [{ name: "docker.io/ai/qwen3" }] }),
  ];
  const request = vi.fn<GatewayRequestHandler>(async (method) =>
    method === "llmman.search" ? replies.shift()!() : { outcome: "succeeded" },
  );
  const view = mount(request);
  fireEvent.input(searchBox(view)!, { target: { value: "qwen" } });
  await waitForSolid(
    () =>
      expect(view.getByRole("alert").textContent).toContain("Could not reach the llmman server"),
    { timeout: MODEL_SEARCH_DEBOUNCE_MS + 700 },
  );

  fireEvent.input(modelField(view), { target: { value: "gemma4:e4b" } });
  await waitForSolid(() =>
    expect((view.getByRole("button", { name: "Pull" }) as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(view.getByRole("button", { name: "Pull" }));
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith(
      "ollama.pull.start",
      expect.objectContaining({ provider: "llmman", model: "gemma4:e4b" }),
      { timeoutMs: null },
    ),
  );
  await waitForSolid(() => expect(view.onPulled).toHaveBeenCalledOnce());

  fireEvent.click(view.getByRole("button", { name: "Retry search for qwen" }));
  await waitForSolid(() => expect(rows(view)).toHaveLength(1));
  expect(view.queryByRole("button", { name: "Retry search for qwen" })).toBeNull();
});

it("tells the person to update llmman when it has no search route", async () => {
  const view = mount(
    searchHandler([], () => ({ status: "failed", reason: "unsupported", message: "raw text" })),
  );

  fireEvent.input(searchBox(view)!, { target: { value: "qwen" } });

  await waitForSolid(
    () =>
      expect(view.getByRole("alert").textContent).toContain(
        "Update llmman to a release that includes /llmman/search",
      ),
    { timeout: MODEL_SEARCH_DEBOUNCE_MS + 700 },
  );
  expect(view.getByRole("alert").textContent).not.toContain("raw text");
  expect(view.getByRole("button", { name: "Retry search for qwen" })).toBeTruthy();
  expect(modelField(view).disabled).toBe(false);
});

it("names the retry after the popular list when that is what failed", async () => {
  const view = mount(
    searchHandler([], () => ({ status: "failed", reason: "registry", message: "x" })),
  );

  fireEvent.focus(searchBox(view)!);

  await waitForSolid(() =>
    expect(view.getByRole("button", { name: "Retry loading popular models" })).toBeTruthy(),
  );
});

it("disables the search box and results while a pull runs", async () => {
  const pull = createDeferred<unknown>();
  const view = mount(async (method) =>
    method === "llmman.search" ? { status: "ok", models: ROWS } : pull.promise,
  );
  await searchFor(view, "qwen");
  fireEvent.click(rows(view)[0]!);
  await waitForSolid(() => expect(modelField(view).value).toBe("docker.io/ai/qwen3"));

  fireEvent.click(view.getByRole("button", { name: "Pull" }));

  await waitForSolid(() => expect(searchBox(view)!.disabled).toBe(true));
  expect(rows(view).every((row) => (row as HTMLButtonElement).disabled)).toBe(true);
  pull.resolve({ outcome: "succeeded" });
  await waitForSolid(() => expect(searchBox(view)!.disabled).toBe(false));
});

it("stops a search in flight when the section is unmounted", async () => {
  const pending = createDeferred<unknown>();
  const signals: AbortSignal[] = [];
  const view = mount(async (method, _params, options) => {
    if (method === "llmman.search") {
      signals.push(options!.signal!);
      return pending.promise;
    }
    return {};
  });
  fireEvent.input(searchBox(view)!, { target: { value: "qwen" } });
  await waitForSolid(() => expect(signals).toHaveLength(1), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });
  expect(signals[0]!.aborted).toBe(false);

  view.unmount();

  expect(signals[0]!.aborted).toBe(true);
});

it("stops a search in flight when the provider is switched to Ollama", async () => {
  const pending = createDeferred<unknown>();
  const signals: AbortSignal[] = [];
  const view = mount(async (method, _params, options) => {
    if (method === "llmman.search") {
      signals.push(options!.signal!);
      return pending.promise;
    }
    return {};
  });
  fireEvent.input(searchBox(view)!, { target: { value: "qwen" } });
  await waitForSolid(() => expect(signals).toHaveLength(1), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });

  fireEvent.click(view.getAllByRole("radio")[1]!);

  await waitForSolid(() => expect(searchBox(view)).toBeNull());
  expect(signals[0]!.aborted).toBe(true);
  pending.resolve({ status: "ok", models: ROWS });
  await pending.promise;
  fireEvent.click(view.getAllByRole("radio")[0]!);
  await waitForSolid(() => expect(searchBox(view)).not.toBeNull());
  expect(rows(view)).toHaveLength(0);
});

it("sends a cancel for the search in flight when the provider is switched to Ollama or the section unmounts", async () => {
  const pending = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>(async (method) =>
    method === "llmman.search" ? pending.promise : { cancelled: true },
  );
  const view = mount(request);
  const searchIds = () =>
    request.mock.calls
      .filter(([method]) => method === "llmman.search")
      .map(([, params]) => (params as { searchId: string }).searchId);
  const cancelledIds = () =>
    request.mock.calls
      .filter(([method]) => method === "llmman.search.cancel")
      .map(([, params]) => (params as { searchId: string }).searchId);
  fireEvent.input(searchBox(view)!, { target: { value: "qwen" } });
  await waitForSolid(() => expect(searchIds()).toHaveLength(1), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });

  fireEvent.click(view.getAllByRole("radio")[1]!);
  await waitForSolid(() => expect(cancelledIds()).toEqual(searchIds()));

  fireEvent.click(view.getAllByRole("radio")[0]!);
  await waitForSolid(() => expect(searchBox(view)).not.toBeNull());
  fireEvent.input(searchBox(view)!, { target: { value: "llama" } });
  await waitForSolid(() => expect(searchIds()).toHaveLength(2), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });
  view.unmount();

  expect(cancelledIds()).toEqual(searchIds());
});

it("searches again when the section is reopened after leaving before the pause ended", async () => {
  const searches: unknown[] = [];
  const view = mount(searchHandler(searches));
  fireEvent.input(searchBox(view)!, { target: { value: "qwen" } });

  fireEvent.click(view.getAllByRole("radio")[1]!);
  await waitForSolid(() => expect(searchBox(view)).toBeNull());
  await new Promise<void>((resolve) => {
    setTimeout(resolve, MODEL_SEARCH_DEBOUNCE_MS + 100);
  });
  expect(searches).toEqual([]);
  fireEvent.click(view.getAllByRole("radio")[0]!);
  await waitForSolid(() => expect(searchBox(view)).not.toBeNull());
  expect(searchBox(view)!.value).toBe("");

  fireEvent.focus(searchBox(view)!);

  await waitForSolid(() => expect(rows(view).length).toBeGreaterThan(0));
  expect(searches).toEqual([{ query: "", searchId: expect.any(String) }]);
});

it("names Retry after the popular list when it fails after a successful search was cleared", async () => {
  let popularFails = false;
  const view = mount(
    searchHandler([], (query) =>
      query || !popularFails
        ? { status: "ok", models: ROWS }
        : { status: "failed", reason: "registry", message: "x" },
    ),
  );
  await searchFor(view, "qwen");
  popularFails = true;

  fireEvent.input(searchBox(view)!, { target: { value: "" } });

  await waitForSolid(() =>
    expect(view.getByRole("button", { name: "Retry loading popular models" })).toBeTruthy(),
  );
  expect(view.queryByRole("button", { name: /Retry search for/ })).toBeNull();
});

it.each([
  ["keyRequired", "requires an API key", "Set the llmman API key"],
  ["keyRejected", "rejected the API key", "Replace the llmman API key"],
])(
  "explains a %s failure and points to the key editor and the CLI fallback",
  async (reason, text, action) => {
    const view = mount(
      searchHandler([], () => ({ status: "failed", reason, message: "raw text" })),
    );

    fireEvent.input(searchBox(view)!, { target: { value: "qwen" } });

    await waitForSolid(() => expect(view.getByRole("alert").textContent).toContain(text), {
      timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
    });
    const alert = view.getByRole("alert").textContent ?? "";
    expect(alert).toContain(`${action} in the llmman row on this page, then retry`);
    expect(alert).toContain("llmman search");
    expect(alert.includes("models.providers.llmman.apiKey")).toBe(reason === "keyRejected");
    expect(alert).not.toContain("raw text");
    expect(modelField(view).disabled).toBe(false);
  },
);

it("keeps status, results and errors inside one reserved region in every phase", async () => {
  const replies: Array<() => unknown> = [
    () => ({ status: "ok", models: ROWS }),
    () => ({ status: "failed", reason: "unreachable", message: "x" }),
  ];
  const view = mount(searchHandler([], () => replies.shift()!()));
  const region = () => view.container.querySelector(".model-search__region")!;
  const regions = () => view.container.querySelectorAll(".model-search__region");
  const outside = () =>
    Array.from(
      view.container.querySelectorAll(
        ".model-search__status, .model-search__list, .model-search [role=alert]",
      ),
    ).filter((element) => !region().contains(element));
  expect(regions()).toHaveLength(1);
  expect(outside()).toEqual([]);

  await searchFor(view, "qwen");
  expect(regions()).toHaveLength(1);
  expect(region().querySelector(".model-search__list")).not.toBeNull();
  expect(outside()).toEqual([]);

  fireEvent.input(searchBox(view)!, { target: { value: "qwen3" } });
  await waitForSolid(() => expect(region().getAttribute("aria-busy")).toBe("true"));
  expect(region().querySelector(".model-search__list")!.getAttribute("data-stale")).toBe("true");
  await waitForSolid(() => expect(view.getByRole("alert")).toBeTruthy(), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });
  expect(regions()).toHaveLength(1);
  expect(outside()).toEqual([]);
});

it("renders each accepted reply as fresh rows so a row listed twice is not moved", async () => {
  const replies = [
    { status: "ok", models: [{ name: "docker.io/ai/a" }, { name: "docker.io/ai/shared" }] },
    { status: "ok", models: [{ name: "docker.io/ai/shared" }, { name: "docker.io/ai/b" }] },
  ];
  const view = mount(async (method) => (method === "llmman.search" ? replies.shift() : {}));
  await searchFor(view, "qw");
  const shared = () =>
    rows(view).find((row) => row.textContent?.includes("docker.io/ai/shared"))!.parentElement;
  const before = shared();

  fireEvent.input(searchBox(view)!, { target: { value: "qwe" } });
  await waitForSolid(() => expect(view.getByRole("status").textContent).toBe("Results (2)"), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });
  await waitForSolid(() =>
    expect(rows(view).map((row) => row.querySelector(".model-search__name")?.textContent)).toEqual([
      "docker.io/ai/shared",
      "docker.io/ai/b",
    ]),
  );

  expect(shared()).not.toBe(before);
});

const POPULAR = [
  { name: "docker.io/ai/llama3" },
  { name: "docker.io/ai/qwen3" },
  { name: "docker.io/ai/gemma3" },
];

async function focusStaleRow(reply: unknown, pull?: Promise<unknown>) {
  const slow = createDeferred<unknown>();
  const view = mount(async (method, params) => {
    if (method !== "llmman.search") {
      return pull ?? {};
    }
    return (params as { query: string }).query === ""
      ? { status: "ok", models: POPULAR }
      : slow.promise;
  });
  fireEvent.focus(searchBox(view)!);
  await waitForSolid(() => expect(rows(view)).toHaveLength(POPULAR.length));
  const input = searchBox(view)!;
  input.focus();
  fireEvent.input(input, { target: { value: "qwen" } });
  await waitForSolid(() => expect(view.getByRole("status").textContent).toContain("Searching"), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(view.getByRole("list"), { key: "ArrowDown" });
  expect(document.activeElement).toBe(rows(view)[1]);
  expect(rows(view)[1]!.dataset.model).toBe("docker.io/ai/qwen3");
  return { view, input, answer: () => slow.resolve(reply) };
}

it("keeps focus on the same model when a reply replaces the list the row was focused in", async () => {
  const { view, answer } = await focusStaleRow({
    status: "ok",
    models: [{ name: "hf.co/Qwen/Qwen3-8B" }, { name: "docker.io/ai/qwen3" }],
  });

  answer();
  await waitForSolid(() => expect(view.getByRole("status").textContent).toBe("Results (2)"));

  await waitForSolid(() => expect(document.activeElement).toBe(rows(view)[1]));
  expect((document.activeElement as HTMLElement).dataset.model).toBe("docker.io/ai/qwen3");
  fireEvent.keyDown(view.getByRole("list"), { key: "ArrowUp" });
  expect(document.activeElement).toBe(rows(view)[0]);
});

it("returns focus to the search box when the focused model is not in the reply", async () => {
  const { view, input, answer } = await focusStaleRow({
    status: "ok",
    models: [{ name: "hf.co/Qwen/Qwen3-8B" }],
  });

  answer();
  await waitForSolid(() => expect(view.getByRole("status").textContent).toBe("Results (1)"));

  await waitForSolid(() => expect(document.activeElement).toBe(input));
});

it("returns focus to the search box when the reply has no rows", async () => {
  const { view, input, answer } = await focusStaleRow({ status: "ok", models: [] });

  answer();
  await waitForSolid(() => expect(view.getByRole("status").textContent).toContain("No models"));

  await waitForSolid(() => expect(document.activeElement).toBe(input));
});

it("returns focus to the search box when the reply fails", async () => {
  const { view, input, answer } = await focusStaleRow({ status: "failed", reason: "timeout" });

  answer();
  await waitForSolid(() => expect(view.getByRole("alert")).toBeTruthy());

  await waitForSolid(() => expect(document.activeElement).toBe(input));
});

it("does not take focus back when the person has moved on before the reply", async () => {
  const { view, answer } = await focusStaleRow({
    status: "ok",
    models: [{ name: "docker.io/ai/qwen3" }],
  });
  const field = modelField(view);
  field.focus();
  expect(document.activeElement).toBe(field);

  answer();
  await waitForSolid(() => expect(view.getByRole("status").textContent).toBe("Results (1)"));

  expect(document.activeElement).toBe(field);
});

it("leaves focus in the search box alone when a reply arrives", async () => {
  const { view, input, answer } = await focusStaleRow({
    status: "ok",
    models: [{ name: "docker.io/ai/qwen3" }],
  });
  input.focus();

  answer();
  await waitForSolid(() => expect(view.getByRole("status").textContent).toBe("Results (1)"));

  expect(document.activeElement).toBe(input);
});

async function failedSearch(later: unknown[]) {
  const replies = [{ status: "failed", reason: "timeout" }, ...later];
  const view = mount(async (method) => (method === "llmman.search" ? replies.shift() : {}));
  const input = searchBox(view)!;
  fireEvent.input(input, { target: { value: "qwen" } });
  await waitForSolid(() => expect(view.getByRole("alert")).toBeTruthy(), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });
  const retry = () => view.getByRole("button", { name: "Retry search for qwen" });
  return { view, input, retry };
}

it("keeps keyboard focus in the search box when Retry is activated and the retry succeeds", async () => {
  const { view, input, retry } = await failedSearch([{ status: "ok", models: ROWS }]);
  retry().focus();
  expect(document.activeElement).toBe(retry());

  fireEvent.click(retry());

  await waitForSolid(() => expect(rows(view)).toHaveLength(ROWS.length));
  expect(document.activeElement).toBe(input);
});

it("keeps keyboard focus in the search box when Retry is activated and nothing is found", async () => {
  const { view, input, retry } = await failedSearch([{ status: "ok", models: [] }]);
  retry().focus();

  fireEvent.click(retry());

  await waitForSolid(() => expect(view.getByRole("status").textContent).toContain("No models"));
  expect(document.activeElement).toBe(input);
});

it("keeps focus in the search box when a retried search fails again, until the person tabs", async () => {
  const { view, input, retry } = await failedSearch([{ status: "failed", reason: "timeout" }]);
  retry().focus();
  const first = retry();

  fireEvent.click(first);

  await waitForSolid(() => expect(view.getByRole("alert")).toBeTruthy());
  await waitForSolid(() => expect(retry()).not.toBe(first));
  expect(document.activeElement).toBe(input);
  retry().focus();
  expect(document.activeElement).toBe(retry());
});

it("does not take focus when Retry is activated while focus is elsewhere", async () => {
  const { view, retry } = await failedSearch([{ status: "ok", models: ROWS }]);
  const field = modelField(view);
  field.focus();

  fireEvent.click(retry());

  await waitForSolid(() => expect(rows(view)).toHaveLength(ROWS.length));
  expect(document.activeElement).toBe(field);
});

it("disables Retry while a pull runs, like the rest of search", async () => {
  const pull = createDeferred<unknown>();
  const searches: unknown[] = [];
  const view = mount(async (method, params) => {
    if (method === "llmman.search") {
      searches.push(params);
      return { status: "failed", reason: "timeout" };
    }
    return pull.promise;
  });
  fireEvent.input(searchBox(view)!, { target: { value: "qwen" } });
  await waitForSolid(() => expect(view.getByRole("alert")).toBeTruthy(), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });
  const retry = () => view.getByRole("button", { name: "Retry search for qwen" });
  expect((retry() as HTMLButtonElement).disabled).toBe(false);

  fireEvent.input(modelField(view), { target: { value: "docker.io/ai/qwen3" } });
  const pullButton = view.getByRole("button", { name: "Pull" }) as HTMLButtonElement;
  await waitForSolid(() => expect(pullButton.disabled).toBe(false));
  fireEvent.click(pullButton);

  await waitForSolid(() => expect(searchBox(view)!.disabled).toBe(true));
  expect((retry() as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(retry());
  expect(searches).toHaveLength(1);
  pull.resolve({ outcome: "succeeded" });
  await waitForSolid(() => expect((retry() as HTMLButtonElement).disabled).toBe(false));
});

it.each([
  { name: "the focused model is in the reply", models: [{ name: "docker.io/ai/qwen3" }] },
  { name: "the focused model is not in the reply", models: [{ name: "hf.co/Qwen/Qwen3-8B" }] },
  { name: "the reply has no rows", models: [] },
])("never focuses a disabled control when a pull runs and $name", async ({ models }) => {
  const pull = createDeferred<unknown>();
  const { view, input, answer } = await focusStaleRow({ status: "ok", models }, pull.promise);
  fireEvent.input(modelField(view), { target: { value: "docker.io/ai/qwen3" } });
  const pullButton = view.getByRole("button", { name: "Pull" }) as HTMLButtonElement;
  await waitForSolid(() => expect(pullButton.disabled).toBe(false));
  fireEvent.click(pullButton);
  await waitForSolid(() => expect(input.disabled).toBe(true));
  const focused = vi.spyOn(HTMLElement.prototype, "focus");

  answer();
  await waitForSolid(() =>
    expect(view.container.querySelector(".model-search__status")?.textContent).toMatch(
      /^(Results \(1\)|No models)/,
    ),
  );

  expect(focused.mock.contexts.filter((element) => (element as HTMLInputElement).disabled)).toEqual(
    [],
  );
  focused.mockRestore();
  pull.resolve({ outcome: "succeeded" });
});

it("searches as the agent selected in Models and starts over when another agent is selected", async () => {
  const searches: Array<{ query: string; agentId?: string }> = [];
  const late = createDeferred<unknown>();
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (method === "llmman.search") {
      const sent = params as { query: string; agentId?: string };
      searches.push(sent);
      return sent.agentId === "writer" && sent.query === "llama"
        ? late.promise
        : { status: "ok", models: ROWS };
    }
    return { cancelled: true };
  });
  const [readAgent, writeAgent] = createSignal("writer");
  const selection = { read: readAgent, write: writeAgent };
  const view = mount(request, {}, [], selection.read);

  await searchFor(view, "qwen");
  expect(searches).toEqual([{ query: "qwen", searchId: expect.any(String), agentId: "writer" }]);
  fireEvent.input(searchBox(view)!, { target: { value: "llama" } });
  await waitForSolid(() => expect(searches).toHaveLength(2), {
    timeout: MODEL_SEARCH_DEBOUNCE_MS + 700,
  });

  selection.write("main");

  await waitForSolid(() => {
    expect(searchBox(view)!.value).toBe("");
    expect(rows(view)).toEqual([]);
    expect(request).toHaveBeenCalledWith("llmman.search.cancel", {
      searchId: (searches[1] as unknown as { searchId: string }).searchId,
    });
  });
  late.resolve({ status: "ok", models: [{ name: "hf.co/writer/only" }] });
  await searchFor(view, "qwen");
  expect(searches[2]).toEqual({ query: "qwen", searchId: expect.any(String), agentId: "main" });
  expect(view.container.textContent).not.toContain("hf.co/writer/only");
});

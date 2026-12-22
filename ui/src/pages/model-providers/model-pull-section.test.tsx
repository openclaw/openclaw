/* @vitest-environment jsdom */

import { fireEvent } from "@solidjs/testing-library";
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

const PROGRESS = "plugin.ollama.pull.progress";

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
      features: { methods: hello.methods ?? ["ollama.pull.start", "ollama.pull.cancel"] },
    } as never,
  });
  return application;
}

function mountOn(application: ReturnType<typeof connect>, configuredProviders: string[] = []) {
  const onPulled = vi.fn();
  const mounted = mountSolid(() => {
    const ModelPullSection = createModelPullSection(application.gateway);
    return <ModelPullSection onPulled={onPulled} configuredProviders={configuredProviders} />;
  });
  const progress = (payload: Record<string, unknown>) =>
    application.publishEvent({ type: "event", event: PROGRESS, payload });
  return { ...mounted, onPulled, progress };
}

function mount(
  request: GatewayRequestHandler,
  hello: { methods?: string[]; scopes?: string[] } = {},
) {
  return mountOn(connect(request, hello));
}

function pullButton(view: ReturnType<typeof mount>) {
  return view.getByRole("button", { name: "Pull" }) as HTMLButtonElement;
}

async function typeModel(view: ReturnType<typeof mount>, model: string) {
  fireEvent.input(view.getByRole("textbox", { name: "Model" }), { target: { value: model } });
  await waitForSolid(() => expect(pullButton(view).disabled).toBe(false));
}

it("offers llmman first and selected, then Ollama, and downloads nothing until Pull", async () => {
  const request = vi.fn(async () => ({}));
  const view = mount(request);

  const options = view.getAllByRole("radio") as HTMLInputElement[];
  expect(options.map((option) => option.value)).toEqual(["llmman", "ollama"]);
  expect(options.map((option) => option.checked)).toEqual([true, false]);
  expect(pullButton(view).disabled).toBe(true);

  await typeModel(view, "qwen3.8");
  expect(request).not.toHaveBeenCalled();
});

it.each([
  [["ollama"], [false, true]],
  [
    ["llmman", "ollama"],
    [true, false],
  ],
  [[], [true, false]],
])("with %j configured, the selected servers are %j", async (configured, checked) => {
  const view = mountOn(
    connect(async () => ({})),
    configured,
  );
  await waitForSolid(() =>
    expect((view.getAllByRole("radio") as HTMLInputElement[]).map((o) => o.checked)).toEqual(
      checked,
    ),
  );
});

it("lets the person pick llmman when only Ollama is configured", async () => {
  const view = mountOn(
    connect(async () => ({})),
    ["ollama"],
  );
  fireEvent.click(view.getAllByRole("radio")[0]!);
  await waitForSolid(() =>
    expect((view.getAllByRole("radio")[0] as HTMLInputElement).checked).toBe(true),
  );
});

it.each([
  ["the Gateway does not offer the method", { methods: ["models.list"] }],
  ["the operator lacks admin scope", { scopes: ["operator.read"] }],
])("renders nothing when %s", (_name, hello) => {
  const view = mount(async () => ({}), hello);

  expect(view.queryByRole("textbox", { name: "Model" })).toBeNull();
});

it("shows live progress for the chosen server and refreshes models after success", async () => {
  const finished = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>(async () => finished.promise);
  const view = mount(request);
  await typeModel(view, "gemma4:e4b");
  fireEvent.click(view.getAllByRole("radio")[1]!);
  await waitForSolid(() =>
    expect((view.getAllByRole("radio")[1] as HTMLInputElement).checked).toBe(true),
  );

  fireEvent.click(pullButton(view));
  await waitForSolid(() => expect(request).toHaveBeenCalledOnce());
  const [method, params, options] = request.mock.calls[0]!;
  expect(method).toBe("ollama.pull.start");
  expect(params).toEqual({
    pullId: expect.any(String),
    provider: "ollama",
    model: "gemma4:e4b",
  });
  expect(options).toEqual({ timeoutMs: null });
  const { pullId } = params as { pullId: string };

  view.progress({ pullId: "someone-else", status: "pulling elsewhere", total: 10, completed: 9 });
  view.progress({ pullId, status: "pulling manifest" });
  await waitForSolid(() => expect(view.getByText("pulling manifest")).toBeTruthy());
  expect((view.getByRole("progressbar") as HTMLProgressElement).hasAttribute("value")).toBe(false);

  view.progress({ pullId, status: "pulling abc123", total: 2048, completed: 512 });
  view.progress({ pullId, notice: "checking signature" });
  await waitForSolid(() => expect(view.getByText("pulling abc123")).toBeTruthy());
  expect(view.getByText("512 B of 2.0 KB (25%)")).toBeTruthy();
  expect(view.getByText("checking signature")).toBeTruthy();
  expect((view.getByRole("progressbar") as HTMLProgressElement).value).toBe(25);
  expect(view.queryByText("pulling elsewhere")).toBeNull();
  expect(view.onPulled).not.toHaveBeenCalled();
  expect(pullButton(view).disabled).toBe(true);

  finished.resolve({ outcome: "succeeded", provider: "ollama", model: "gemma4:e4b" });
  await waitForSolid(() =>
    expect(
      view.getByText(
        "gemma4:e4b was pulled to Ollama. If the local server is not connected yet, choose Find local models → Ollama → Choose connection → Local only, then select your model.",
      ),
    ).toBeTruthy(),
  );
  expect(view.onPulled).toHaveBeenCalledOnce();
  expect(view.queryByRole("progressbar")).toBeNull();
});

it("pulls through llmman by default", async () => {
  const request = vi.fn<GatewayRequestHandler>(async () => ({ outcome: "succeeded" }));
  const view = mount(request);
  await typeModel(view, "hf.co/org/model");

  fireEvent.click(pullButton(view));

  await waitForSolid(() => expect(request).toHaveBeenCalledOnce());
  expect(request.mock.calls[0]![1]).toMatchObject({ provider: "llmman", model: "hf.co/org/model" });
  await waitForSolid(() =>
    expect(
      view.getByText(
        "hf.co/org/model was pulled to llmman. The model lists on this page are refreshed.",
      ),
    ).toBeTruthy(),
  );
  expect(view.queryByText(/Find local models/)).toBeNull();
});

it("reports a server failure visibly and does not refresh models", async () => {
  const request = vi.fn(async () => ({
    outcome: "failed",
    message: "Download failed: disk full",
  }));
  const view = mount(request);
  await typeModel(view, "qwen3.8");

  fireEvent.click(pullButton(view));

  await waitForSolid(() =>
    expect(view.getByRole("alert").textContent).toContain(
      "Could not pull qwen3.8 (Download failed: disk full). Check that the llmman server is running",
    ),
  );
  expect(view.onPulled).not.toHaveBeenCalled();
  expect(pullButton(view).disabled).toBe(false);
});

it("reports a request that fails before any outcome", async () => {
  const view = mount(async () => {
    throw new Error("socket closed");
  });
  await typeModel(view, "qwen3.8");

  fireEvent.click(pullButton(view));

  await waitForSolid(() =>
    expect(view.getByRole("alert").textContent).toContain(
      "Could not pull qwen3.8 (socket closed). Check that the llmman server is running",
    ),
  );
  expect(view.onPulled).not.toHaveBeenCalled();
});

const STOPS = [
  {
    provider: "llmman",
    stop: "Stop watching",
    stopping: "Stopping…",
    outcome: "detached",
    done: "Stopped watching qwen3.8. llmman may still be downloading it; check the llmman server.",
    failed: "Could not stop watching the pull: gateway busy",
  },
  {
    provider: "ollama",
    stop: "Cancel",
    stopping: "Cancelling…",
    outcome: "cancelled",
    done: "Pull of qwen3.8 was cancelled.",
    failed: "Could not cancel the pull: gateway busy",
  },
] as const;

async function selectProvider(view: ReturnType<typeof mount>, provider: string) {
  const option = view
    .getAllByRole("radio")
    .find((radio) => (radio as HTMLInputElement).value === provider)!;
  fireEvent.click(option);
  await waitForSolid(() => expect((option as HTMLInputElement).checked).toBe(true));
}

it.each(STOPS)(
  "stops the running $provider pull with the right label and reports $outcome",
  async ({ provider, stop, stopping, outcome, done }) => {
    const finished = createDeferred<unknown>();
    const request = vi.fn<GatewayRequestHandler>(async (method) =>
      method === "ollama.pull.start" ? finished.promise : { cancelled: true },
    );
    const view = mount(request);
    await selectProvider(view, provider);
    await typeModel(view, "qwen3.8");
    fireEvent.click(pullButton(view));
    await waitForSolid(() => expect(request).toHaveBeenCalledOnce());
    const { pullId } = request.mock.calls[0]![1] as { pullId: string };
    view.progress({ pullId, status: "pulling abc123", total: 100, completed: 10 });
    await waitForSolid(() => expect(view.getByRole("button", { name: stop })).toBeTruthy());
    expect(
      view.queryByRole("button", { name: stop === "Cancel" ? "Stop watching" : "Cancel" }),
    ).toBeNull();

    fireEvent.click(view.getByRole("button", { name: stop }));

    await waitForSolid(() =>
      expect(request).toHaveBeenLastCalledWith("ollama.pull.cancel", { pullId }),
    );
    expect((view.getByRole("button", { name: stopping }) as HTMLButtonElement).disabled).toBe(true);
    finished.resolve({ outcome, provider, model: "qwen3.8" });
    await waitForSolid(() => expect(view.getByText(done)).toBeTruthy());
    expect(view.onPulled).not.toHaveBeenCalled();
  },
);

it.each(STOPS)(
  "keeps the $provider pull running and says so when the stop request fails",
  async ({ provider, stop, failed }) => {
    const finished = createDeferred<unknown>();
    const request = vi.fn<GatewayRequestHandler>(async (method) => {
      if (method === "ollama.pull.start") {
        return finished.promise;
      }
      throw new Error("gateway busy");
    });
    const view = mount(request);
    await selectProvider(view, provider);
    await typeModel(view, "qwen3.8");
    fireEvent.click(pullButton(view));
    await waitForSolid(() => expect(view.getByRole("button", { name: stop })).toBeTruthy());

    fireEvent.click(view.getByRole("button", { name: stop }));

    await waitForSolid(() => expect(view.getByRole("alert").textContent).toContain(failed));
    expect((view.getByRole("button", { name: stop }) as HTMLButtonElement).disabled).toBe(false);
    finished.resolve({ outcome: "succeeded" });
    await waitForSolid(() => expect(view.onPulled).toHaveBeenCalledOnce());
  },
);

it("refreshes the section mounted when a surviving pull succeeds, not the one that started it", async () => {
  const finished = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>(async () => finished.promise);
  const application = connect(request);
  const first = mountOn(application);
  await typeModel(first, "qwen3.8");
  fireEvent.click(pullButton(first));
  await waitForSolid(() => expect(request).toHaveBeenCalledOnce());
  first.unmount();

  const second = mountOn(application);
  await waitForSolid(() => expect(second.getByRole("progressbar")).toBeTruthy());
  finished.resolve({ outcome: "succeeded" });

  await waitForSolid(() =>
    expect(
      second.getByText("qwen3.8 was pulled to llmman. The model lists on this page are refreshed."),
    ).toBeTruthy(),
  );
  expect(second.onPulled).toHaveBeenCalledOnce();
  expect(first.onPulled).not.toHaveBeenCalled();
});

it("refreshes a section that stays mounted exactly once on success", async () => {
  const finished = createDeferred<unknown>();
  const view = mount(async () => finished.promise);
  await typeModel(view, "qwen3.8");
  fireEvent.click(pullButton(view));
  await waitForSolid(() => expect(view.getByRole("progressbar")).toBeTruthy());

  finished.resolve({ outcome: "succeeded" });

  await waitForSolid(() => expect(view.onPulled).toHaveBeenCalledOnce());
  await waitForSolid(() => expect(view.queryByRole("progressbar")).toBeNull());
  expect(view.onPulled).toHaveBeenCalledOnce();
});

it.each([
  ["detached", { outcome: "detached" }],
  ["cancelled", { outcome: "cancelled" }],
  ["failed", { outcome: "failed", message: "disk full" }],
])("does not refresh a section mounted after a pull that ends %s", async (_name, reply) => {
  const finished = createDeferred<unknown>();
  const request = vi.fn<GatewayRequestHandler>(async () => finished.promise);
  const application = connect(request);
  const first = mountOn(application);
  await typeModel(first, "qwen3.8");
  fireEvent.click(pullButton(first));
  await waitForSolid(() => expect(request).toHaveBeenCalledOnce());
  first.unmount();
  const second = mountOn(application);
  await waitForSolid(() => expect(second.getByRole("progressbar")).toBeTruthy());

  finished.resolve(reply);

  await waitForSolid(() => expect(second.queryByRole("progressbar")).toBeNull());
  expect(second.onPulled).not.toHaveBeenCalled();
  expect(first.onPulled).not.toHaveBeenCalled();
});

function advanceConnection(application: ReturnType<typeof connect>, revision: number) {
  (application.gateway as { connectionRevision: number }).connectionRevision = revision;
}

it("keeps a finished pull across leaving Models on one connection and retires it on the next", async () => {
  const request = vi.fn<GatewayRequestHandler>(async () => ({ outcome: "succeeded" }));
  const application = connect(request);
  advanceConnection(application, 1);
  const first = mountOn(application);
  await typeModel(first, "qwen3.8");
  fireEvent.click(pullButton(first));
  const pulled = "qwen3.8 was pulled to llmman. The model lists on this page are refreshed.";
  await waitForSolid(() => expect(first.getByText(pulled)).toBeTruthy());
  first.unmount();

  const same = mountOn(application);
  expect(same.getByText(pulled)).toBeTruthy();
  expect((same.getByRole("textbox", { name: "Model" }) as HTMLInputElement).value).toBe("qwen3.8");
  same.unmount();

  advanceConnection(application, 2);
  const next = mountOn(application);
  expect(next.queryByText(pulled)).toBeNull();
  expect(next.queryByRole("alert")).toBeNull();
  expect((next.getByRole("textbox", { name: "Model" }) as HTMLInputElement).value).toBe("");
  expect(request).toHaveBeenCalledOnce();
});

it("drops a pull still running when the connection changes and ignores its late outcome", async () => {
  const stale = createDeferred<unknown>();
  const fresh = createDeferred<unknown>();
  const replies = [stale, fresh];
  const request = vi.fn<GatewayRequestHandler>(async () => replies.shift()!.promise);
  const application = connect(request);
  advanceConnection(application, 1);
  const first = mountOn(application);
  await typeModel(first, "qwen3.8");
  fireEvent.click(pullButton(first));
  await waitForSolid(() => expect(first.getByRole("progressbar")).toBeTruthy());
  const { pullId } = request.mock.calls[0]![1] as { pullId: string };

  advanceConnection(application, 2);
  application.publish({ ...application.gateway.snapshot });
  await waitForSolid(() => expect(first.queryByRole("progressbar")).toBeNull());
  first.progress({ pullId, status: "pulling from the old connection" });
  stale.resolve({ outcome: "succeeded" });
  await stale.promise;
  first.unmount();

  const next = mountOn(application);
  expect(next.queryByText("pulling from the old connection")).toBeNull();
  expect(next.queryByText(/was pulled to/)).toBeNull();
  expect(first.onPulled).not.toHaveBeenCalled();
  expect(next.onPulled).not.toHaveBeenCalled();

  await typeModel(next, "gemma4:e4b");
  fireEvent.click(pullButton(next));
  await waitForSolid(() => expect(next.getByRole("progressbar")).toBeTruthy());
  expect(request).toHaveBeenCalledTimes(2);
  fresh.resolve({ outcome: "succeeded" });
  await waitForSolid(() => expect(next.onPulled).toHaveBeenCalledOnce());
  expect(
    next.getByText("gemma4:e4b was pulled to llmman. The model lists on this page are refreshed."),
  ).toBeTruthy();
});

it("never reports a late success for the old connection when nothing has synchronized yet", async () => {
  const stale = createDeferred<unknown>();
  const application = connect(async () => stale.promise);
  advanceConnection(application, 1);
  const view = mountOn(application);
  await typeModel(view, "qwen3.8");
  fireEvent.click(pullButton(view));
  await waitForSolid(() => expect(view.getByRole("progressbar")).toBeTruthy());

  advanceConnection(application, 2);
  stale.resolve({ outcome: "succeeded" });
  await waitForSolid(() => expect(view.queryByRole("progressbar")).toBeNull());

  expect(view.queryByText(/was pulled to/)).toBeNull();
  expect(view.onPulled).not.toHaveBeenCalled();
});

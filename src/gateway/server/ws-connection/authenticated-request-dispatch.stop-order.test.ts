import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createEnteredGate } from "../../../agents/entered-gate.test-support.js";
import { resolveDefaultSessionStorePath } from "../../../config/sessions/paths.js";
import * as workMetrics from "../../../infra/gateway-work-metrics-events.js";
import { bindGatewayContextResolver } from "../../../plugins/runtime/gateway-context-binding.js";
import type { ReplyOperation } from "../../../sessions/session-controller.contracts.js";
import {
  getRpcSource,
  registerRpcSource,
  retireRpcSource,
} from "../../../sessions/session-controller.rpc-sources.js";
import { markReplyOperationExecutionStarted } from "../../../sessions/session-controller.state.js";
import * as expectedProfile from "../../expected-profile.js";
import type { GatewayRequestOptions } from "../../server-methods/types.js";
import { GatewayRequestEntryLifetime } from "../../server-request-entry.js";
import {
  claimRpcSourceForTest,
  createRpcSourceForTest,
  enqueueRpcSourceForTest,
} from "../../test-helpers.rpc-source.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
  requestFrame,
} from "./authenticated-request-dispatch.test-support.js";

const { handle } = vi.hoisted(() => ({
  handle: vi.fn<(opts: GatewayRequestOptions) => void | Promise<void>>(),
}));
// mock-isolation: Observe dispatch starts and queue effects without loading real RPC handlers.
vi.mock("./authenticated-request-dispatch.server-methods.runtime.js", () => ({
  handleGatewayRequest: handle,
}));

afterEach(() => vi.restoreAllMocks());

function browser(connId: string, options: Parameters<typeof createDispatchTestHarness>[0] = {}) {
  const client = createOperatorWsClient({ connId });
  client.internal = { authenticatedControlUi: true };
  const { dispatcher } = createDispatchTestHarness({ connId, ...options });
  return (id: string, method: string, params = {}, expectedProfileId?: string) =>
    dispatcher.dispatch({ ...requestFrame(id, method, params), expectedProfileId }, client);
}

const key = "agent:main:main";
const beta = "agent:research:beta";
const twoAgentConfig = { agents: { entries: { main: {}, research: {} } } };
const compatibilityOwner = (agentId: string) => ({
  ownership: "explicit" as const,
  defaults: { systemAgent: { agentId } },
});
const file = { sessionKey: beta, path: "notes.html" };
const preview = { ...file, html: '<img src="chart.png">', allowScripts: true };
const closePreview = { ...file, previewId: "viewer/preview" };
const clear = { key, clearQueued: true };
const withdraw = { sessionKey: key, runId: "old", discardPendingInput: true };
const send = { sessionKey: key, message: "after", idempotencyKey: "new" };

it.each([
  ["same-key keep-queued", "sessions.abort", { key, userInitiated: true }],
  ["equivalent key", "sessions.abort", { key: "main", userInitiated: true }],
  ["shared global main alias", "sessions.abort", { key: "agent:research:primary" }],
  ["explicit default agent", "sessions.abort", { key, agentId: "main", userInitiated: true }],
  ["omitted intent", "sessions.abort", { key }],
  ["exact session run", "sessions.abort", { key, runId: "run" }],
  ["inferred session", "sessions.abort", { runId: "run" }],
  ["exact chat run", "chat.abort", { sessionKey: key, runId: "run" }],
  ["whole chat", "chat.abort", { sessionKey: key }],
  ["input withdrawal", "chat.abort", withdraw],
  ["keep-queued after exact withdrawal", "sessions.abort", { key }, true],
  ["oversized valid frame", "sessions.abort", { key, runId: "r".repeat(4096) }],
] as const)("orders removal, %s Stop and send", async (_, method, params, discard?: true) => {
  const config = {
    session: { scope: "global", mainKey: "primary", store: "shared.sqlite" },
    agents: { entries: { main: {}, research: {} } },
  };
  const dispatch = browser("viewer", {
    buildRequestContext: () => ({ getRuntimeConfig: () => config }),
  });
  const other = browser("other");
  const apply = createEnteredGate();
  const persist = createEnteredGate();
  const starts: string[] = [];
  const queue = ["old"];
  const startedInputs: string[] = [];
  handle.mockImplementation(async ({ req, onSessionQueueClearApplied }) => {
    starts.push(req.id);
    if (req.id === "remove") {
      await apply.wait();
      queue.length = 0;
      onSessionQueueClearApplied?.();
      await persist.wait();
    } else if (req.id === "stop") {
      startedInputs.push(...queue.splice(0));
    } else if (req.id === "send") {
      queue.push("new");
    }
  });
  const requests = [
    discard
      ? dispatch("remove", "chat.abort", withdraw)
      : dispatch("remove", "sessions.abort", clear),
  ];
  try {
    await apply.entered;
    requests.push(dispatch("stop", method, params), dispatch("send", "chat.send", send));
    await dispatch("read", "health");
    await other("unrelated", "chat.send", send);
    expect.soft(starts).toEqual(["remove", "read", "unrelated"]);
    expect.soft(startedInputs).toEqual([]);
    apply.release();
    await Promise.all(requests.slice(1));
    expect(starts.slice(-2)).toEqual(["stop", "send"]);
    expect(queue).toEqual(["new"]);
  } finally {
    apply.release();
    persist.release();
    await Promise.all(requests);
  }
});

it.each(["commit", "close", "timeout"] as const)(
  "reclaims protected Stop admission with observers pending (%s)",
  async (outcome) => {
    let lifetime = new GatewayRequestEntryLifetime();
    const harness = createDispatchTestHarness({
      buildRequestContext: () => ({
        requestEntryLifetime: lifetime,
        getRuntimeConfig: () => twoAgentConfig,
      }),
    });
    const client = createOperatorWsClient();
    client.internal = { authenticatedControlUi: true };
    const dispatch = (id: string, method: string, params: unknown, expectedProfileId?: string) =>
      harness.dispatcher.dispatch(
        { ...requestFrame(id, method, params), expectedProfileId },
        client,
      );
    const observers = createEnteredGate();
    const clearing = createEnteredGate();
    const prior = "prior-clear".padEnd(4096);
    const starts: string[] = [];
    vi.spyOn(expectedProfile, "createExpectedProfileBinding").mockImplementation(
      async (profile) => {
        if (profile === "rejected") {
          throw new Error("profile preparation failed");
        }
        await observers.wait();
        return undefined;
      },
    );
    handle.mockImplementation(async ({ req, respond, onSessionQueueClearApplied }) => {
      starts.push(req.id === prior ? "clear" : req.id);
      if (req.id === prior) {
        await clearing.wait();
        onSessionQueueClearApplied?.();
      }
      respond(true);
    });
    if (outcome === "timeout") {
      vi.useFakeTimers({ now: 0, toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.spyOn(performance, "now").mockImplementation(Date.now);
    }
    const requests = [
      dispatch(prior, "sessions.abort", clear),
      dispatch(
        "snapshot",
        "sessions.messages.subscribe",
        { key, includeApprovals: true },
        "selected",
      ),
    ];
    const watch = () =>
      Array.from({ length: 16 }, (_, i) =>
        dispatch(`observer-${i}`, "sessions.messages.subscribe", { key }),
      );
    try {
      await clearing.waitForEntry(requests[0]!, "prior clear did not start");
      const controls = watch();
      requests.push(...controls);
      await expect(dispatch("refused", "chat.abort", withdraw, "rejected")).rejects.toThrow(
        "profile preparation failed",
      );
      const stop = dispatch("stop", "chat.abort", withdraw);
      requests.push(stop);
      await dispatch("excess", "sessions.abort", { key });
      expect((await harness.awaitResponseFrame("excess")).error).toMatchObject({
        code: "UNAVAILABLE",
        retryable: true,
      });
      expect([...starts]).toEqual(["clear"]);
      if (outcome !== "commit") {
        if (outcome === "close") {
          lifetime.beginClose();
        } else {
          await vi.advanceTimersByTimeAsync(30_000);
        }
        await Promise.all([stop, ...controls]);
        expect([...starts]).toEqual(["clear"]);
        lifetime = new GatewayRequestEntryLifetime();
        requests.push(...watch());
      }
      const next = outcome === "commit" ? stop : dispatch("retry", "chat.abort", withdraw);
      requests.push(next);
      await dispatch("marker", "health", {});
      expect([...starts]).toEqual(["clear", "marker"]);
      clearing.release();
      await next;
      expect(starts.at(-1)).toBe(outcome === "commit" ? "stop" : "retry");
      await dispatch("again", "sessions.abort", { key });
      expect(starts.at(-1)).toBe("again");
    } finally {
      clearing.release();
      observers.release();
      await Promise.allSettled(requests);
      vi.useRealTimers();
    }
  },
);

function bookRun(runId: string, sessionKey: string, gateway?: () => undefined) {
  const ref = createRpcSourceForTest({}, { runId, sessionKey });
  if (gateway) {
    bindGatewayContextResolver(ref.input, gateway);
  }
  registerRpcSource(runId, ref);
}

it.each([
  ["sessions.abort", { runId: "queued" }, "applied"],
  ["sessions.abort", { key, runId: "queued" }, "applied"],
  ["sessions.abort", { key: "main", runId: "queued" }, "applied"],
  ["chat.abort", { sessionKey: key, runId: "queued" }, "applied"],
  ["sessions.abort", { runId: "queued" }, "refused"],
  ["sessions.abort", { runId: "queued" }, "active"],
  ["sessions.abort", { runId: "queued" }, "preparing"],
  ["chat.abort", { sessionKey: key, runId: "queued" }, "other gateway"],
  ["chat.abort", { runId: "queued" }, "invalid"],
  ["sessions.abort", { runId: "queued" }, "applied", "absent"],
  ["chat.abort", { sessionKey: beta, runId: "queued" }, "applied", "preparing"],
  ["sessions.abort", { runId: "queued" }, "refused", "preparing"],
  ["sessions.abort", { runId: "queued" }, "applied", "other target"],
] as const)(
  "orders a later Stop behind %s %j (%s, booking %s)",
  async (method, params, outcome, booking?: "absent" | "preparing" | "other target") => {
    const gateway = () => undefined;
    const source = createRpcSourceForTest(
      {},
      {
        runId: "queued",
        sessionKey: key,
        agentId: "main",
        phase: booking || outcome === "preparing" ? "preparing" : "waiting",
      },
    );
    bindGatewayContextResolver(
      source.input,
      outcome === "other gateway" ? () => undefined : gateway,
    );
    if (booking === "other target") {
      bookRun("queued", beta, gateway);
    } else if (booking !== "absent") {
      registerRpcSource("queued", source);
    }
    const cfg =
      "key" in params && params.key === "main"
        ? { agents: { ...twoAgentConfig.agents, ...compatibilityOwner("main") } }
        : twoAgentConfig;
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({
        getRuntimeConfig: () => cfg,
        resolveGatewayContext: gateway,
      }),
    });
    const apply = createEnteredGate();
    const persist = createEnteredGate();
    const starts: string[] = [];
    handle.mockImplementation(async ({ req, respond, onSessionQueueClearApplied }) => {
      starts.push(req.id);
      if (req.id === "cancel") {
        await apply.hold();
        if (outcome === "refused") {
          respond(false, undefined, { code: "INVALID_REQUEST", message: "fixture refusal" });
          return;
        }
        onSessionQueueClearApplied?.();
        await persist.hold();
      }
    });
    const cancel = dispatch("cancel", method, params);
    const stops = () => [
      dispatch("same", "sessions.abort", { key }),
      dispatch("disjoint", "sessions.abort", { key: beta }),
    ];
    const booked = booking ? stops() : undefined;
    if (outcome === "active") {
      await claimRpcSourceForTest(source);
    }
    if (booking === "other target") {
      retireRpcSource("queued");
    }
    if (booking === "absent" || booking === "other target") {
      registerRpcSource("queued", source);
    }
    if (booking) {
      expect(enqueueRpcSourceForTest(source.input)).toBe(true);
    }
    await apply.waitForEntry(cancel, "exact request did not start");
    const later = booked ?? stops();
    try {
      await dispatch("marker", "health");
      const holds = outcome === "applied" || outcome === "refused";
      expect.soft(starts).toEqual(["cancel", ...(holds ? [] : ["same"]), "disjoint", "marker"]);
      apply.release();
      if (outcome === "refused") {
        await cancel;
      } else {
        await persist.waitForEntry(cancel, "exact request did not reach persistence");
      }
      await dispatch("after", "health");
      expect(starts).toContain("same");
    } finally {
      apply.release();
      persist.release();
      await Promise.all([cancel, ...later]);
    }
  },
);

it.each([
  ["chat.abort", { sessionKey: "agent:main:elsewhere", runId: "embedded" }, false],
  ["sessions.abort", { runId: "embedded" }, false],
  ["sessions.abort", { runId: "overlapping-native" }, true],
  ["chat.abort", { sessionKey: beta, runId: "owned" }, true],
  ["sessions.abort", { key: beta, runId: "owned" }, true],
  ["sessions.abort", { runId: "owned" }, true],
  ["chat.abort", { sessionKey: beta, runId: "unresolved" }, true],
  ["sessions.abort", { key: beta, runId: "unresolved" }, true],
  ["sessions.abort", { runId: "independent" }, false],
  ["chat.abort", { sessionKey: key, runId: "independent" }, false],
  ["sessions.abort", { key, runId: "independent" }, true],
  ["chat.abort", { sessionKey: beta, runId: "owned", discardPendingInput: true }, false],
] as const)(
  "orders %s %j with a booked withdrawal by its queue target",
  async (method, params, waits) => {
    const gateway = () => undefined;
    if (params.runId === "embedded" || params.runId === "overlapping-native") {
      const sessionKey = params.runId === "embedded" ? "agent:main:elsewhere" : key;
      const ref = createRpcSourceForTest(
        {},
        { runId: "frontend", sessionKey, storeScope: resolveDefaultSessionStorePath("main") },
      );
      bindGatewayContextResolver(ref.input, gateway);
      registerRpcSource("frontend", ref);
      await claimRpcSourceForTest(ref);
      await attachNative(params.runId, ref.input.claim!.operation!);
    }
    bookRun("owned", key, gateway);
    bookRun("owned", beta, () => undefined);
    bookRun("independent", beta, gateway);
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({
        getRuntimeConfig: () => twoAgentConfig,
        resolveGatewayContext: gateway,
      }),
    });
    const prepare = createEnteredGate();
    const apply = createEnteredGate();
    vi.spyOn(expectedProfile, "createExpectedProfileBinding").mockImplementationOnce(async () => {
      await prepare.wait();
      return undefined;
    });
    const starts: string[] = [];
    handle.mockImplementation(async ({ req, onSessionQueueClearApplied }) => {
      starts.push(req.id);
      if (req.id === "withdraw") {
        await apply.wait();
        onSessionQueueClearApplied?.();
      }
    });
    const removal = dispatch("withdraw", "chat.abort", withdraw, "selected");
    await prepare.entered;
    const stop = dispatch("exact", method, params);
    try {
      await dispatch("booked", "health");
      expect.soft(starts).toEqual(waits ? ["booked"] : ["exact", "booked"]);
      prepare.release();
      await apply.entered;
      await dispatch("started", "health");
      expect.soft(starts.includes("exact")).toBe(!waits);
    } finally {
      prepare.release();
      apply.release();
      await Promise.all([removal, stop]);
    }
    expect(starts.filter((id) => id === "exact" || id === "withdraw")).toEqual(
      waits ? ["withdraw", "exact"] : ["exact", "withdraw"],
    );
  },
);

it.each([
  ["chat.abort", beta, key, true],
  ["sessions.abort", beta, key, true],
  ["chat.abort", undefined, beta, false],
  ["sessions.abort", undefined, beta, false],
] as const)(
  "checks %s target %s → %s before starting",
  async (method, initial, actual, overlaps) => {
    const gateway = () => undefined;
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({
        getRuntimeConfig: () => twoAgentConfig,
        resolveGatewayContext: gateway,
      }),
    });
    const apply = createEnteredGate();
    const starts: string[] = [];
    handle.mockImplementation(async ({ req, onSessionQueueClearApplied }) => {
      starts.push(req.id);
      if (req.id === "clear") {
        await apply.hold();
        onSessionQueueClearApplied?.();
      }
    });
    const clearing = dispatch("clear", "sessions.abort", clear);
    await apply.waitForEntry(clearing, "clear did not start");
    if (initial) {
      bookRun("changing", initial, gateway);
    }
    await nextTurn();
    const transition = nextTurn().then(() => {
      if (initial) {
        retireRpcSource("changing");
      }
      bookRun("changing", actual, gateway);
    });
    const stop = dispatch("exact", method, {
      runId: "changing",
      ...(method === "chat.abort" ? { sessionKey: beta } : {}),
    });
    try {
      await transition;
      if (overlaps) {
        await dispatch("marker", "health");
        expect([...starts]).toEqual(["clear", "marker"]);
      } else {
        await expect.poll(() => [...starts]).toEqual(["clear", "exact"]);
      }
    } finally {
      apply.release();
      await Promise.all([clearing, stop]);
    }
  },
);

it("keeps disjoint chats on the same connection responsive while a clear is applying", async () => {
  bookRun("beta-run", "agent:main:beta");
  const dispatch = browser("viewer", {
    buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
  });
  const apply = createEnteredGate();
  const starts: string[] = [];
  handle.mockImplementation(async ({ req, onSessionQueueClearApplied }) => {
    starts.push(req.id);
    if (req.id === "clear") {
      await apply.wait();
      onSessionQueueClearApplied?.();
    }
  });
  const alpha = "agent:main:alpha";
  const requests = [dispatch("clear", "sessions.abort", { key: alpha, clearQueued: true })];
  try {
    await apply.entered;
    requests.push(
      dispatch("alpha-patch", "sessions.patch", {
        key: "alpha",
        agentId: "main",
        label: "renamed",
      }),
      dispatch("alpha-send", "chat.send", { ...send, sessionKey: "alpha", agentId: "main" }),
      dispatch("leave-alpha", "sessions.messages.unsubscribe", { key: alpha, subscriptionId: "a" }),
      dispatch("watch-beta", "sessions.messages.subscribe", { key: beta, subscriptionId: "b" }),
      dispatch("view-beta", "sessions.viewers.set", { sessionKeys: [beta] }),
      dispatch("patch-beta", "sessions.patch", { key: beta, label: "renamed" }),
    );
    for (const [name, sessionKey] of [
      ["cross-agent", beta],
      ["same-agent", "agent:main:beta"],
    ]) {
      requests.push(
        name === "cross-agent"
          ? dispatch(name + "-stop", "sessions.abort", { key: sessionKey, userInitiated: true })
          : dispatch(name + "-stop", "chat.abort", { sessionKey, runId: "beta-run" }),
        dispatch(name + "-send", "chat.send", { ...send, sessionKey, idempotencyKey: name }),
      );
    }
    requests.push(
      dispatch("read-beta", "sessions.patch", {
        key: beta,
        unread: false,
        expectedMarkedUnreadAt: null,
      }),
      dispatch("plugin-beta", "sessions.pluginPatch", {
        key: beta,
        pluginId: "example",
        namespace: "preferences",
        value: true,
      }),
      dispatch("unknown-stop", "sessions.abort", { runId: "run" }),
    );
    await dispatch("marker", "health");
    expect([...starts]).toEqual([
      "clear",
      "leave-alpha",
      "watch-beta",
      "view-beta",
      "patch-beta",
      "cross-agent-stop",
      "cross-agent-send",
      "same-agent-stop",
      "same-agent-send",
      "read-beta",
      "plugin-beta",
      "marker",
    ]);
  } finally {
    apply.release();
    await Promise.all(requests);
  }
  expect(starts.slice(-3)).toEqual(["alpha-patch", "alpha-send", "unknown-stop"]);
});

it.each([
  {
    removal: "clear",
    method: "sessions.abort",
    params: clear,
    actions: [
      ["sessions.files.list", { sessionKey: beta }],
      ["sessions.files.get", { sessionKey: beta, path: "notes.md" }],
      ["artifacts.list", { sessionKey: beta }],
      ["sessions.diff", { sessionKey: beta }],
      ["sessions.processes.list", { key: beta }],
      ["sessions.preview", { keys: [beta] }],
      ["chat.message.get", { sessionKey: beta, messageId: "message" }],
      ["skills.library.list", { sessionKey: beta }],
      ["plugins.list", {}],
      ["chat.pendingInputs.own", { sessionKey: beta }],
      ["sessions.files.preview.release", closePreview],
      ["sessions.abort", { key: beta, userInitiated: true }],
    ],
  },
  {
    removal: "withdrawal before hiding another chat",
    method: "chat.abort",
    params: withdraw,
    actions: [
      [
        "sessions.setInvolvement",
        { key: beta, agentId: "research", expectedSessionId: "beta-id", hidden: true },
      ],
      ["sessions.abort", { key: beta, userInitiated: true }],
    ],
  },
  {
    removal: "desktop withdrawal",
    method: "chat.abort",
    params: withdraw,
    actions: [
      ["environments.session.status", { sessionKey: beta, agentId: "research" }],
      ["environments.status", { environmentId: "node:desktop" }],
      ["sessions.abort", { key: beta, userInitiated: true }],
    ],
  },
  {
    removal: "panel refresh during withdrawal",
    method: "chat.abort",
    params: withdraw,
    actions: [
      ["projects.list", {}],
      ["node.list", {}],
      ["portal.list", {}],
      ["terminal.list", {}],
      ["tools.catalog", { agentId: "research", includePlugins: false }],
      ["plugins.uiDescriptors", {}],
      ["worktrees.sessionOwners", { keys: [key, beta] }],
      ["diagnostics.lanes", {}],
      ["last-heartbeat", {}],
      ["system-presence", { snapshot: true }],
      [
        "plugins.controlUi.report",
        { reports: [{ pluginId: "example", revision: "new", status: "activated" }] },
      ],
      ["presence.activity", {}],
      [
        "session.typing",
        { sessionKey: beta, agentId: "research", sessionId: "beta-id", typing: false },
      ],
      ["sessions.abort", { key: beta, userInitiated: true }],
    ],
  },
  {
    removal: "withdrawal",
    method: "chat.abort",
    params: withdraw,
    actions: [
      ["approval.get", { id: "plugin:example", includeReviewEvidence: true }],
      ["sessions.abort", { key: beta, userInitiated: true }],
      ["exec.approval.get", { id: "exec-example" }],
      ["exec.approval.list", {}],
      ["plugin.approval.list", {}],
      ["openclaw.approval.list", {}],
      ["approval.history", { limit: 20 }],
      ["exec.approval.grants.list", {}],
    ],
  },
] as const)(
  "starts browser actions and Stop while another chat's $removal is applying",
  async ({ method: removalMethod, params: removalParams, actions }) => {
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
    });
    const apply = createEnteredGate();
    const starts: string[] = [];
    handle.mockImplementation(async ({ req, onSessionQueueClearApplied }) => {
      starts.push(req.id);
      if (req.id === "remove") {
        await apply.wait();
        onSessionQueueClearApplied?.();
      }
    });
    const requests = [dispatch("remove", removalMethod, removalParams)];
    try {
      await apply.entered;
      requests.push(
        ...actions.map(([method, params]) => dispatch(method, method, params)),
        dispatch("overlap", "sessions.abort", { key }),
      );
      await dispatch("marker", "health");
      expect(starts.toSorted()).toEqual(
        ["remove", ...actions.map(([method]) => method), "marker"].toSorted(),
      );
    } finally {
      apply.release();
      await Promise.all(requests);
    }
    expect(starts.at(-1)).toBe("overlap");
  },
);

it("orders activity after a withdrawal starts, without waiting for it to apply", async () => {
  const dispatch = browser("viewer", {
    buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
  });
  const prepare = createEnteredGate();
  const apply = createEnteredGate();
  vi.spyOn(expectedProfile, "createExpectedProfileBinding").mockImplementationOnce(async () => {
    await prepare.wait();
    return undefined;
  });
  const starts: string[] = [];
  handle.mockImplementation(async ({ req, onSessionQueueClearApplied }) => {
    starts.push(req.id);
    if (req.id === "withdraw") {
      await apply.wait();
      onSessionQueueClearApplied?.();
    }
  });
  const requests = [dispatch("withdraw", "chat.abort", withdraw, "selected")];
  try {
    await prepare.entered;
    requests.push(
      dispatch("activity", "presence.activity"),
      dispatch("stop", "sessions.abort", { key: beta, userInitiated: true }),
      dispatch("question", "question.list"),
      dispatch("after-question", "sessions.abort", { key: beta }),
    );
    await dispatch("before-start", "health");
    expect([...starts]).toEqual(["stop", "before-start"]);
    prepare.release();
    await apply.entered;
    await dispatch("before-apply", "health");
    expect(starts).toEqual(["stop", "before-start", "withdraw", "activity", "before-apply"]);
  } finally {
    prepare.release();
    apply.release();
    await Promise.all(requests);
  }
  expect(starts.slice(-2)).toEqual(["question", "after-question"]);
});

it("keeps activity behind a waiting send without parking a send and Stop in another chat", async () => {
  const dispatch = browser("viewer", {
    buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
  });
  const apply = createEnteredGate();
  const starts: string[] = [];
  handle.mockImplementation(async ({ req, onSessionQueueClearApplied }) => {
    starts.push(req.id);
    if (req.id === "withdraw") {
      await apply.hold();
      onSessionQueueClearApplied?.();
    }
  });
  const requests = [dispatch("withdraw", "chat.abort", withdraw)];
  try {
    await apply.waitForEntry(requests[0]!, "withdrawal did not start");
    requests.push(
      dispatch("send-a", "chat.send", send),
      dispatch("activity", "presence.activity"),
      dispatch("replacement", "presence.activity"),
      dispatch("send-b", "chat.send", { ...send, sessionKey: beta }),
      dispatch("stop-b", "sessions.abort", { key: beta }),
      dispatch("unknown", "question.list"),
      dispatch("after-unknown", "sessions.abort", { key: beta }),
    );
    await dispatch("marker", "health");
    expect([...starts]).toEqual(["withdraw", "send-b", "stop-b", "marker"]);
  } finally {
    apply.release();
    await Promise.all(requests);
  }
  expect(starts.slice(4)).toEqual([
    "send-a",
    "activity",
    "replacement",
    "unknown",
    "after-unknown",
  ]);
});

it.each([
  ["replacement", "presence.activity", {}],
  ["oversized", "sessions.abort", { key: beta, runId: "r".repeat(4096) }],
  ["unscoped", "sessions.abort", { runId: "active" }],
] as const)(
  "lets a bounded, scoped Stop, but not %s, pass activity in profile preparation",
  async (id, method, params) => {
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
    });
    const prepare = createEnteredGate();
    vi.spyOn(expectedProfile, "createExpectedProfileBinding").mockImplementationOnce(async () => {
      await prepare.wait();
      return undefined;
    });
    const starts: string[] = [];
    handle.mockImplementation(({ req }) => {
      starts.push(req.id);
    });
    const requests = [dispatch("activity", "presence.activity", {}, "selected")];
    try {
      await prepare.entered;
      requests.push(
        dispatch("stop", "chat.abort", { sessionKey: beta, runId: "active" }),
        dispatch(id, method, params),
      );
      await dispatch("marker", "health");
      expect([...starts]).toEqual(["stop", "marker"]);
    } finally {
      prepare.release();
      await Promise.all(requests);
    }
    expect(starts.slice(2)).toEqual(["activity", id]);
  },
);

it.each([
  {
    family: "PR watch",
    first: ["controlUi.sessionPullRequests.subscribe", { sessionKeys: [key] }],
    siblings: [["controlUi.sessionPullRequests.subscribe", { sessionKeys: [] }]],
  },
  {
    family: "file grant",
    first: ["sessions.files.preview.release", closePreview],
    siblings: [
      ["sessions.files.preview", preview],
      ["sessions.files.download", file],
      ["artifacts.download", { sessionKey: beta, artifactId: "chart", transport: "http" }],
    ],
  },
] as const)(
  "orders $family starts across profile preparation, but not unrelated requests",
  async ({ first, siblings }) => {
    const dispatch = browser("viewer");
    const prepare = createEnteredGate();
    vi.spyOn(expectedProfile, "createExpectedProfileBinding").mockImplementationOnce(async () => {
      await prepare.wait();
      return undefined;
    });
    const starts: string[] = [];
    handle.mockImplementation(({ req }) => {
      starts.push(req.id);
    });
    const requests = [dispatch("first", first[0], first[1], "selected")];
    try {
      await prepare.entered;
      requests.push(
        ...siblings.map(([method, params]) => dispatch(method, method, params)),
        dispatch("roster", "sessions.subscribe", { includeMessageBodies: true }),
        dispatch("files", "sessions.files.list", { sessionKey: key }),
        dispatch("stop", "sessions.abort", { key }),
      );
      await dispatch("marker", "health");
      expect(starts.toSorted()).toEqual(["files", "marker", "roster", "stop"]);
    } finally {
      prepare.release();
      await Promise.all(requests);
    }
    expect(starts.slice(4)).toEqual(["first", ...siblings.map(([method]) => method)]);
  },
);

it.each([
  ["an overlapping patch", "sessions.patch", { key: "main", agentId: "main", label: "renamed" }],
  ["a sidebar move", "sessions.patch", { key: beta, sidebarParentKey: key }],
  ["an archive", "sessions.patch", { key: beta, archived: true, expectedSessionId: "beta-id" }],
  ["a model selection", "sessions.patch", { key: beta, model: "example/model" }],
  ["an unscoped key", "sessions.patch", { key: "beta", label: "renamed" }],
  ["a file save", "sessions.files.set", { sessionKey: beta, path: "notes.md", content: "after" }],
  ["a companion run", "sessions.companion.ask", { sessionKey: beta, question: "Recap?" }],
  [
    "an overlapping queued-input dismissal",
    "chat.pendingInputs.own",
    { sessionKey: key, inputIds: ["old"] },
  ],
  [
    "an aliased visibility change",
    "sessions.setInvolvement",
    { key: "main", agentId: "main", expectedSessionId: "current", hidden: false },
  ],
  [
    "an ambiguous visibility change",
    "sessions.setInvolvement",
    { key: "beta", expectedSessionId: "current", hidden: true },
  ],
  [
    "an ambiguous message subscription",
    "sessions.messages.subscribe",
    { key: "beta", includeApprovals: true },
  ],
  [
    "an aliased message unsubscribe",
    "sessions.messages.unsubscribe",
    { key: "main", agentId: "main" },
  ],
  ["a personal pin", "sessions.patch", { key: beta, pinned: true }],
  [
    "a mirrored reaction",
    "session.reactions.set",
    { sessionKey: beta, messageId: "message", emoji: "👍" },
  ],
  ["a profile change", "users.prefs.set", { preferences: {} }],
  ["an approval decision", "approval.resolve", { id: "plugin:example", decision: "deny" }],
  ["a grant revocation", "exec.approval.grants.revoke", { grantId: "grant-example" }],
  ["exec policy initialization", "exec.approvals.get", {}],
  [
    "command discovery that reconciles node leases",
    "commands.list",
    { sessionKey: beta, scope: "text", includeArgs: true },
  ],
  ["a provider usage refresh", "usage.status", {}],
  ["a question detail that can expire the requester", "question.get", { id: "prompt" }],
  ["a question refresh that can settle waiters", "question.list", {}],
  ["a plugin tool factory", "tools.catalog", { includePlugins: true }],
  ["device identity initialization", "gateway.identity.get", {}],
  [
    "desktop environment creation",
    "environments.session.create",
    { sessionKey: beta, profileId: "cloud", idempotencyKey: "create" },
  ],
  ["browser activity", "presence.activity", {}],
  ["an unknown lookup", "custom.files.list", { sessionKey: beta }],
  ["a child creation", "sessions.create", { key: beta, parentSessionKey: key }],
  ["a group rename", "sessions.groups.rename", { name: "before", to: "after" }],
  [
    "a bulk patch",
    "sessions.patchMany",
    { targets: [{ key: beta }, { key }], patch: { unread: false } },
  ],
] as const)(
  "orders a browser send when %s fails profile preparation",
  async (_, method, params) => {
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
    });
    const prepare = createEnteredGate();
    vi.spyOn(expectedProfile, "createExpectedProfileBinding").mockImplementationOnce(async () => {
      await prepare.wait();
      throw new Error("fixture profile unavailable");
    });
    const starts: string[] = [];
    handle.mockImplementation(({ req }) => {
      starts.push(req.id);
    });
    const mutation = dispatch("mutation", method, params, "selected");
    const failed = expect(mutation).rejects.toThrow("fixture profile unavailable");
    await prepare.entered;
    const dependent = dispatch("send", "chat.send", send);
    try {
      await dispatch("marker", "health");
      expect
        .soft([...starts])
        .toEqual(method === "presence.activity" ? ["send", "marker"] : ["marker"]);
    } finally {
      prepare.release();
      await Promise.all([failed, dependent]);
    }
    expect(starts).toEqual(
      method === "presence.activity" ? ["send", "marker"] : ["marker", "send"],
    );
  },
);

it.each(["applied", "failed", "cancelled"] as const)(
  "starts a later Stop when an earlier clear finishes profile preparation last (%s)",
  async (outcome) => {
    const lifetime = new GatewayRequestEntryLifetime();
    let firstRequest = true;
    const config = { session: { mainKey: "home" } };
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({
        getRuntimeConfig: () => config,
        requestEntryLifetime: firstRequest ? lifetime : undefined,
      }),
    });
    const prepare = createEnteredGate();
    const starts: string[] = [];
    vi.spyOn(expectedProfile, "createExpectedProfileBinding").mockImplementationOnce(async () => {
      await prepare.wait();
      if (outcome === "failed") {
        throw new Error("fixture profile unavailable");
      }
      return undefined;
    });
    handle.mockImplementation(({ req, onSessionQueueClearApplied }) => {
      starts.push(req.id);
      onSessionQueueClearApplied?.();
    });
    const first = dispatch("clear", "sessions.abort", clear, "selected");
    const checked = outcome === "failed" ? expect(first).rejects.toThrow("fixture profile") : first;
    await prepare.entered;
    firstRequest = false;
    const earlier = dispatch("before-stop", "chat.send", {
      ...send,
      sessionKey: "global",
      idempotencyKey: "earlier",
    });
    const stop = dispatch("stop", "sessions.abort", {
      key: "home",
      agentId: "main",
      userInitiated: true,
    });
    const newer = dispatch("newer", "chat.send", send);
    try {
      await dispatch("marker", "health");
      expect.soft(starts).toEqual(["marker"]);
    } finally {
      if (outcome === "cancelled") {
        lifetime.beginClose();
      }
      prepare.release();
    }
    await Promise.all([checked, earlier, stop, newer]);
    expect(starts).toEqual([
      "marker",
      ...(outcome === "applied" ? ["clear"] : []),
      "before-stop",
      "stop",
      "newer",
    ]);
  },
);

async function saturatePreparations(requests: Promise<void>[]) {
  const owner = createDispatchTestHarness({ connId: "preparing" });
  const client = createOperatorWsClient({ connId: "preparing" });
  for (let i = 0; i < 4; i++) {
    const id = `hold-${i}`;
    requests.push(
      owner.dispatcher.dispatch(requestFrame(id, "sessions.subscribe", { limit: 1 }), client),
    );
    await owner.awaitResponseFrame(id);
  }
}

it.each([
  ["same agent", "agent:main:beta", undefined, { label: "Backlog" }],
  ["shared store", beta, "shared.sqlite", { label: null, icon: "book" }],
  ["unknown store", beta, "{agentId}/../sessions.json", { label: "Backlog", autoLabel: "Inbox" }],
] as const)("orders label reuse through commit: %s", async (_, target, store, patch) => {
  const config = { ...twoAgentConfig, session: { store } };
  const dispatch = browser("viewer", {
    buildRequestContext: () => ({ getRuntimeConfig: () => config }),
  });
  const preparation = createEnteredGate();
  const commit = createEnteredGate();
  const cleanup = createEnteredGate();
  const starts: string[] = [];
  handle.mockImplementation(async ({ req, respond, onSessionLabelCommitted }) => {
    if (req.id.startsWith("hold-")) {
      respond(true);
      await preparation.hold();
    } else {
      starts.push(req.id);
      if (req.id === "rename") {
        await commit.hold();
        onSessionLabelCommitted?.();
        await cleanup.hold();
      }
    }
  });
  const requests: Promise<void>[] = [];
  try {
    await saturatePreparations(requests);
    requests.push(
      dispatch("observe", "sessions.messages.subscribe", { key, includeApprovals: true }),
      dispatch("rename", "sessions.patch", { key, ...patch }),
      dispatch("claim", "sessions.patch", { key: target, label: "Planning" }),
      dispatch("auto-title", "sessions.patch", { key: "agent:main:gamma", autoLabel: "Planning" }),
    );
    await dispatch("parked", "health");
    expect([...starts]).toEqual(["auto-title", "parked"]);
    preparation.release();
    await commit.entered;
    await dispatch("writing", "health");
    expect([...starts]).toEqual(["auto-title", "parked", "observe", "rename", "writing"]);
    commit.release();
    await cleanup.entered;
    await dispatch("committed", "health");
    expect(starts.slice(-2)).toEqual(["claim", "committed"]);
  } finally {
    preparation.release();
    commit.release();
    cleanup.release();
    await Promise.all(requests);
  }
});

it.each([
  ["sessions.patchMany", "sessions.patch"],
  ["sessions.patch", "sessions.patchMany"],
] as const)("orders a %s label release before a %s claim", async (releaseMethod, claimMethod) => {
  const dispatch = browser("viewer", {
    buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
  });
  const commit = createEnteredGate();
  const starts: string[] = [];
  handle.mockImplementation(async ({ req, onSessionLabelCommitted }) => {
    starts.push(req.id);
    if (req.id === "release") {
      await commit.hold();
      onSessionLabelCommitted?.();
    }
  });
  const rename = (id: string, method: string, target: string, label: string | null) =>
    dispatch(
      id,
      method,
      method === "sessions.patchMany"
        ? { targets: [{ key: target }], patch: { label } }
        : { key: target, label },
    );
  const earlier = rename("release", releaseMethod, key, null);
  await commit.waitForEntry(earlier, "earlier label write did not start");
  const later = rename("claim", claimMethod, "agent:main:beta", "Planning");
  try {
    await dispatch("other", "health");
    expect([...starts]).toEqual(["release", "other"]);
  } finally {
    commit.release();
    await Promise.all([earlier, later]);
  }
  expect(starts.at(-1)).toBe("claim");
});

const globalConfig = {
  agents: { entries: { main: {}, work: {} } },
  session: { scope: "global" },
};
const soleWorkConfig = {
  agents: { entries: { work: {} } },
  session: { scope: "per-sender", mainKey: "home" },
};
const compatibleWorkConfig = {
  ...globalConfig,
  agents: { ...globalConfig.agents, ...compatibilityOwner("work") },
};
const bareGlobal = { key: "global", agentId: "work" };
const qualifiedObserver = { key: "agent:work:global" };
const workMain = { key: "agent:work:main" };
const workOther = { key: "agent:work:other" };
const bareMainRun = { key: "main", runId: "work-run" };

it.each([
  [qualifiedObserver, bareGlobal],
  [bareGlobal, qualifiedObserver],
])("orders global message observer %j before its alias %j and send", async (first, second) => {
  const dispatch = browser("viewer", {
    buildRequestContext: () => ({ getRuntimeConfig: () => globalConfig }),
  });
  const held = createEnteredGate();
  const starts: string[] = [];
  handle.mockImplementation(async ({ req, respond }) => {
    if (req.id.startsWith("hold-")) {
      respond(true);
      await held.hold();
    } else {
      starts.push(req.id);
    }
  });
  const requests: Promise<void>[] = [];
  try {
    await saturatePreparations(requests);
    requests.push(
      dispatch("join", "sessions.messages.subscribe", {
        ...first,
        subscriptionId: "panel",
        includeApprovals: true,
      }),
      dispatch("send", "chat.send", { ...send, sessionKey: second.key, agentId: "work" }),
      dispatch("leave", "sessions.messages.unsubscribe", { ...second, subscriptionId: "panel" }),
      dispatch("other", "sessions.messages.subscribe", { key: "global", agentId: "main" }),
    );
    await dispatch("marker", "health");
    expect([...starts]).toEqual(["other", "marker"]);
  } finally {
    held.release();
    await Promise.all(requests);
  }
  expect(starts.slice(2)).toEqual(["join", "send", "leave"]);
});

it("orders backend observer release behind registration", async () => {
  const { dispatcher } = createDispatchTestHarness();
  const client = createOperatorWsClient();
  const observer = (id: string) =>
    dispatcher.dispatch(requestFrame(id, `sessions.messages.${id}`, { key }), client);
  const gate = createEnteredGate();
  handle.mockReset().mockImplementationOnce(gate.hold);
  const join = observer("subscribe");
  await gate.waitForEntry(join, "subscription did not start");
  const leave = observer("unsubscribe");
  await dispatcher.dispatch(requestFrame("ping", "health"), client);
  gate.release();
  await Promise.all([join, leave]);
  expect(handle.mock.calls.map(([o]) => o.req.id)).toEqual(["subscribe", "ping", "unsubscribe"]);
});

it.each([
  ["subscribe", "unsubscribe", bareGlobal, qualifiedObserver, "panel"],
  ["unsubscribe", "subscribe", qualifiedObserver, bareGlobal, "panel"],
  ["subscribe", "subscribe", qualifiedObserver, bareGlobal, undefined],
] as const)(
  "applies observer %s before %s on the same registry slot (%j, %j, %s)",
  async (firstMethod, secondMethod, first, second, subscriptionId) => {
    const { createSessionMessageSubscriberRegistry } = await import("../../server-chat-state.js");
    const { sessionSubscriptionHandlers } =
      await import("../../server-methods/sessions-subscriptions.js");
    const scopedRead = await import("../../server-methods/session-scoped-read.js");
    const admission = createEnteredGate();
    const replay = createEnteredGate();
    const registry = createSessionMessageSubscriberRegistry();
    const slot = qualifiedObserver.key;
    const conn = "viewer";
    const otherId = subscriptionId === undefined ? "panel" : undefined;
    registry.subscribe(conn, slot, { subscriptionId: otherId, mode: "narration" });
    const dispatch = browser(conn, {
      buildRequestContext: () => ({
        getRuntimeConfig: () => globalConfig,
        subscribeSessionMessageEvents: registry.subscribe,
        unsubscribeSessionMessageEvents: registry.unsubscribe,
        listSessionPendingApprovals: async () => {
          await replay.hold();
          return {
            replay: { sessionKey: slot, approvals: [], updatedAtMs: 1, truncated: false },
            isCurrent: () => true,
            release: () => {},
          };
        },
      }),
    });
    const live: boolean[] = [];
    const responded: string[] = [];
    if (firstMethod === "subscribe") {
      const retain = scopedRead.retainSessionScopedRead;
      vi.spyOn(scopedRead, "retainSessionScopedRead").mockImplementationOnce(async (...args) => {
        await admission.hold();
        return retain(...args);
      });
    }
    handle.mockImplementation(async (options) => {
      const { req } = options;
      if (req.id === "first" && firstMethod === "unsubscribe") {
        await admission.hold();
      }
      if (req.id === "write") {
        live.push(registry.get(slot).has(conn));
      }
      await sessionSubscriptionHandlers[req.method]?.({
        ...options,
        params: req.params as Record<string, unknown>,
        respond: (ok, ...args) => {
          if (ok) {
            responded.push(req.id);
          }
          options.respond(ok, ...args);
        },
      });
    });
    const firstRequest = dispatch("first", `sessions.messages.${firstMethod}`, {
      ...first,
      subscriptionId,
      ...(firstMethod === "subscribe" ? { includeApprovals: true } : {}),
    });
    const pending = [firstRequest];
    try {
      await admission.waitForEntry(firstRequest, "first observer did not reach admission");
      pending.push(
        dispatch("other", "sessions.messages.unsubscribe", { ...second, subscriptionId: otherId }),
        dispatch("write", "chat.send", { ...send, sessionKey: second.key, agentId: "work" }),
        dispatch("second", `sessions.messages.${secondMethod}`, {
          ...second,
          subscriptionId,
          ...(secondMethod === "subscribe" ? { includeLiveToolOutput: true } : {}),
        }),
      );
      await dispatch("before", "health");
      expect.soft([...responded]).toEqual(["other"]);
      expect.soft([...live]).toEqual([]);
      admission.release();
      if (firstMethod === "subscribe") {
        await replay.waitForEntry(firstRequest, "first observer did not register provisionally");
        await dispatch("during", "health");
        expect.soft([...responded]).toEqual(["other", "second"]);
        expect.soft([...live]).toEqual([true]);
      }
    } finally {
      admission.release();
      replay.release();
      await Promise.all(pending);
    }
    expect(live).toEqual([firstMethod === "subscribe"]);
    expect(registry.get(slot).has(conn)).toBe(secondMethod === "subscribe");
    expect(registry.getLiveToolOutput(slot).has(conn)).toBe(secondMethod === "subscribe");
    expect(registry.getApprovals(slot).has(conn)).toBe(false);
  },
);

it.each([
  ["different agents", undefined, { key: "global", agentId: "main" }, bareGlobal, false],
  ["qualified aliases", undefined, { key }, workMain, false],
  ["opposite owner", undefined, bareGlobal, { key }, false],
  ["per-agent template", "agents/{agentId}/sessions/sessions.json", { key }, workMain, false],
  ["same agent alias", undefined, bareGlobal, workMain, true],
  ["shared database", "shared.sqlite", { key }, workMain, true],
  ["custom layout", "{agentId}/../sessions.json", { key }, workMain, true],
  ["scoped run", undefined, { key }, { ...bareGlobal, runId: "work-run" }, false],
  ["qualified run", undefined, { key }, { ...workMain, runId: "work-run" }, false],
  ["inferred run", undefined, { key }, { runId: "work-run" }, false],
  ["explicit run owner", undefined, { key }, { agentId: "work", runId: "work-run" }, false],
  ["mismatched explicit owner", undefined, { key }, { agentId: "main", runId: "work-run" }, true],
  ["captured physical owner", undefined, { key }, { runId: "main-store-run" }, true],
  ["same run owner", undefined, bareGlobal, { ...workMain, runId: "work-run" }, true],
  ["unknown run", undefined, { key }, { ...bareGlobal, runId: "missing" }, true],
  ["bare main exact run", undefined, workOther, bareMainRun, false, soleWorkConfig],
  [
    "overlapping bare main alias",
    undefined,
    workMain,
    { key: "home", runId: "work-run" },
    true,
    soleWorkConfig,
  ],
  ["ambiguous bare key", undefined, workOther, bareMainRun, true],
  [
    "conflicting bare owner",
    undefined,
    workOther,
    bareMainRun,
    true,
    {
      ...globalConfig,
      agents: { ...globalConfig.agents, ...compatibilityOwner("main") },
    },
  ],
  [
    "unresolved bare run",
    undefined,
    workOther,
    { key: "main", runId: "missing" },
    true,
    soleWorkConfig,
  ],
  ["configured compatibility owner", undefined, { key }, bareMainRun, false, compatibleWorkConfig],
  [
    "changed global store",
    undefined,
    workOther,
    { key: "main", runId: "main-store-run" },
    true,
    compatibleWorkConfig,
  ],
] as const)(
  "orders Stop by queue: %s",
  async (
    _,
    store,
    removing,
    stopping,
    waits,
    base: typeof globalConfig | typeof soleWorkConfig = globalConfig,
  ) => {
    const config = { ...base, session: { ...base.session, store } };
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({ getRuntimeConfig: () => config }),
    });
    if ("runId" in stopping && stopping.runId !== "missing") {
      const source = createRpcSourceForTest(
        {},
        {
          runId: stopping.runId,
          sessionKey: config.session.scope === "global" ? "global" : "agent:work:home",
          agentId: "work",
          storeScope: resolveDefaultSessionStorePath(
            stopping.runId === "main-store-run" ? "main" : "work",
          ),
        },
      );
      registerRpcSource(stopping.runId, source);
      await claimRpcSourceForTest(source);
    }
    const apply = createEnteredGate();
    const starts: string[] = [];
    handle.mockImplementation(async ({ req, onSessionQueueClearApplied }) => {
      starts.push(req.id);
      if (req.id === "clear") {
        await apply.hold();
        onSessionQueueClearApplied?.();
      }
    });
    const clearing = dispatch("clear", "sessions.abort", { ...removing, clearQueued: true });
    await apply.waitForEntry(clearing, "clear did not start");
    const stop = dispatch("stop", "sessions.abort", stopping);
    try {
      await dispatch("marker", "health");
      expect([...starts]).toEqual(waits ? ["clear", "marker"] : ["clear", "stop", "marker"]);
    } finally {
      apply.release();
      await Promise.all([clearing, stop]);
    }
    if (waits) {
      expect(starts.at(-1)).toBe("stop");
    }
  },
);

async function attachNative(runId: string, operation?: ReplyOperation, aborted = false) {
  const { clearTestEmbeddedRun, createEmbeddedRunHandle, registerTestEmbeddedRun } =
    await import("../../../agents/embedded-agent-runner/runs.test-support.js");
  const nativeHandle = createEmbeddedRunHandle({ runId });
  nativeHandle.isAborted = () => aborted;
  const sessionId = operation?.sessionId ?? "embedded-session";
  registerTestEmbeddedRun(
    sessionId,
    nativeHandle,
    operation?.key ?? key,
    undefined,
    operation?.agentId ?? "main",
    operation,
  );
  const detach = () => clearTestEmbeddedRun(sessionId, nativeHandle);
  onTestFinished(detach);
  return detach;
}

async function registerObservedRun(
  state:
    | "running"
    | "preparing"
    | "queued"
    | "embedded"
    | "crowded"
    | "native-other-store"
    | "idle"
    | "other-store"
    | "other-gateway" = "running",
  gateway?: () => undefined,
) {
  const storeScope = resolveDefaultSessionStorePath(
    state === "other-store" || state === "native-other-store" ? "research" : "main",
  );
  if (state === "idle") {
    return;
  }
  if (state === "embedded" || state === "crowded") {
    await attachNative("embedded");
    if (state === "crowded") {
      for (let i = 0; i < 32; i++) {
        createRpcSourceForTest({}, { sessionKey: key });
      }
    }
    return;
  }
  const source = createRpcSourceForTest(
    {},
    {
      runId: "running",
      sessionKey: key,
      storeScope,
      ...(state === "queued" ? { phase: "waiting" } : {}),
    },
  );
  if (gateway || state === "other-gateway") {
    bindGatewayContextResolver(source.input, gateway ?? (() => undefined));
  }
  registerRpcSource("running", source);
  if (state !== "queued") {
    await claimRpcSourceForTest(source, { executionStarted: state !== "preparing" });
    if (state === "native-other-store") {
      await attachNative("embedded", source.input.claim!.operation!);
    }
  }
}

it.each([
  ["chat.abort", { sessionKey: "main", agentId: "main", runId: "running" }, true],
  ["sessions.abort", { key, runId: "running" }, true],
  ["sessions.abort", { runId: "running" }, true],
  ["sessions.abort", { key, userInitiated: true }, true],
  ["sessions.abort", { key: "main", agentId: "main", userInitiated: true }, true],
  ["sessions.abort", { key }, true, "embedded"],
  ["chat.abort", { sessionKey: "main", agentId: "main", runId: "embedded" }, true, "embedded"],
  ["sessions.abort", { key, runId: "embedded" }, true, "embedded"],
  ["sessions.abort", { runId: "embedded" }, true, "embedded"],
  ["sessions.abort", { key: "main", runId: "embedded" }, true, "embedded"],
  ["sessions.abort", { runId: "embedded" }, false, "crowded"],
  ["sessions.abort", { runId: "embedded" }, false, "native-other-store"],
  ["chat.abort", { sessionKey: key, sessionId: "other", runId: "embedded" }, false, "embedded"],
  ["sessions.abort", { key }, false, "idle"],
  ["sessions.abort", { key }, false, "queued"],
  ["sessions.abort", { key }, false, "preparing"],
  ["sessions.abort", { key }, false, "other-store"],
  ["sessions.abort", { key }, false, "other-gateway"],
  ["chat.abort", { sessionKey: key, runId: "queued" }, false],
  ["sessions.abort", { runId: "queued" }, false],
  ["sessions.abort", { key, runId: "unknown" }, false],
  ["sessions.abort", { key: "beta", userInitiated: true }, false],
  ["sessions.abort", clear, false],
  ["chat.abort", withdraw, false],
] as const)(
  "orders %s %j (%s/%s)",
  async (method, params, live, run?: Parameters<typeof registerObservedRun>[0]) => {
    await registerObservedRun(run);
    if ("runId" in params && params.runId === "queued") {
      registerRpcSource(
        "queued",
        createRpcSourceForTest({}, { runId: "queued", sessionKey: key, phase: "waiting" }),
      );
    }
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
    });
    const held = createEnteredGate();
    const replay = createEnteredGate();
    const starts: string[] = [];
    handle.mockImplementation(async ({ req, respond, onSessionMessageSubscriptionApplied }) => {
      if (req.id.startsWith("hold-")) {
        respond(true);
        await held.hold();
      } else {
        starts.push(req.id);
        onSessionMessageSubscriptionApplied?.();
        if (req.id === "subscribe") {
          await replay.hold();
        }
      }
    });
    const observer = { key: "main", agentId: "main", subscriptionId: "panel" };
    const requests: Promise<void>[] = [];
    try {
      await saturatePreparations(requests);
      requests.push(
        dispatch("subscribe", "sessions.messages.subscribe", {
          ...observer,
          includeApprovals: true,
        }),
        dispatch("send", "chat.send", send),
        dispatch("replace", "sessions.messages.subscribe", { key, subscriptionId: "panel" }),
        dispatch("leave", "sessions.messages.unsubscribe", observer),
        dispatch("patch", "sessions.patch", { key, label: "updated" }),
        dispatch("view", "sessions.viewers.set", { sessionKeys: [key] }),
        dispatch("watch-beta", "sessions.messages.subscribe", {
          key: beta,
          subscriptionId: "panel",
        }),
        dispatch("send-beta", "chat.send", { ...send, sessionKey: beta }),
        dispatch("stop-beta", "sessions.abort", { key: beta }),
        dispatch("stop", method, params),
      );
      await dispatch("marker", "health");
      expect([...starts]).toEqual([
        "watch-beta",
        "send-beta",
        "stop-beta",
        ...(live ? ["stop"] : []),
        "marker",
      ]);
      held.release();
      await replay.entered;
      await dispatch("replay-marker", "health");
      expect(starts.slice(starts.indexOf("marker") + 1)).toEqual([
        "subscribe",
        "send",
        "replace",
        "leave",
        "patch",
        "view",
        ...(live ? [] : ["stop"]),
        "replay-marker",
      ]);
    } finally {
      held.release();
      replay.release();
      await Promise.all(requests);
    }
  },
);

const pendingSteer = { sessionKey: key, sessionId: "session", runId: "correction" };
const queuedSteer = { ...pendingSteer, retryQueued: true };
const resolveSuggestion = (resolution: string) => ({
  sessionKey: key,
  id: "suggestion",
  resolution,
});
const exactStop = { sessionKey: key, runId: "running" };
it.each([
  ["chat.steerNow", pendingSteer, "sessions.abort", { key }, "settlement"],
  ["chat.steerNow", pendingSteer, "chat.abort", exactStop, "settlement"],
  ["chat.steerNow", queuedSteer, "sessions.abort", { key }, "settlement"],
  ["chat.steerNow", queuedSteer, "chat.abort", exactStop, "settlement"],
  ["chat.send", { ...send, queueMode: "steer" }, "sessions.abort", { key }, "decision"],
  ["chat.send", { ...send, queueMode: "interrupt" }, "sessions.abort", { key }, "decision"],
  ["sessions.steer", { key, message: "correct" }, "sessions.abort", { key }, "decision"],
  [
    "sessions.steerActive",
    { ...pendingSteer, runId: "running" },
    "chat.abort",
    exactStop,
    "decision",
  ],
  ["chat.send", { ...send, queueMode: "followup" }, "sessions.abort", { key }, "pass"],
  ["session.suggestions.resolve", resolveSuggestion("send"), "sessions.abort", { key }, "decision"],
  ["session.suggestions.resolve", resolveSuggestion("send"), "chat.abort", exactStop, "decision"],
  ["session.suggestions.resolve", resolveSuggestion("queue"), "sessions.abort", { key }, "pass"],
  ["session.suggestions.resolve", resolveSuggestion("queue"), "chat.abort", exactStop, "pass"],
  ["session.suggestions.resolve", resolveSuggestion("edit"), "sessions.abort", { key }, "pass"],
  ["session.suggestions.resolve", resolveSuggestion("dismiss"), "sessions.abort", { key }, "pass"],
] as const)(
  "orders live intervention %s %j before %s %j without waiting for a new send",
  async (method, params, stopMethod, stopParams, order) => {
    await registerObservedRun();
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
    });
    const preparation = createEnteredGate();
    const applying = createEnteredGate();
    const starts: string[] = [];
    let decide: (() => void) | undefined;
    handle.mockImplementation(async ({ req, respond, takeSessionInterventionDecision }) => {
      if (req.id.startsWith("hold-")) {
        respond(true);
        await preparation.hold();
      } else {
        starts.push(req.id);
        if (req.id === "input") {
          decide = takeSessionInterventionDecision?.();
          await applying.hold();
        }
      }
    });
    const requests: Promise<void>[] = [];
    try {
      await saturatePreparations(requests);
      requests.push(
        dispatch("observe", "sessions.messages.subscribe", { key, includeApprovals: true }),
        dispatch("input", method, params),
        dispatch("stop", stopMethod, stopParams),
        dispatch("other", "sessions.abort", { key: beta }),
      );
      await dispatch("parked", "health");
      expect.soft([...starts]).toEqual([...(order === "pass" ? ["stop"] : []), "other", "parked"]);
      preparation.release();
      await applying.entered;
      await dispatch("applying", "health");
      const after = starts.slice(starts.indexOf("parked") + 1);
      expect.soft(after).toEqual(["observe", "input", "applying"]);
      if (order === "decision") {
        expect(decide).toBeTypeOf("function");
        decide?.();
        await dispatch("decided", "health");
        expect(starts.slice(-2)).toEqual(["stop", "decided"]);
      }
    } finally {
      decide?.();
      preparation.release();
      applying.release();
      await Promise.all(requests);
    }
    if (order === "settlement") {
      expect(starts.at(-1)).toBe("stop");
    }
  },
);

it.each(["idle", "owner declined", "detached", "unrelated exact", "ended"] as const)(
  "bounds a started intervention to its original turn and decision (%s)",
  async (scenario) => {
    await registerObservedRun(scenario === "idle" ? "idle" : "running");
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
    });
    const handler = createEnteredGate();
    let decide: (() => void) | undefined;
    const starts: string[] = [];
    handle.mockImplementation(async ({ req, takeSessionInterventionDecision }) => {
      starts.push(req.id);
      if (req.id === "input") {
        if (scenario !== "owner declined") {
          decide = takeSessionInterventionDecision?.();
        }
        await handler.hold();
        if (scenario === "owner declined") {
          throw new Error("declined before dispatch handoff");
        }
      }
    });
    const input = dispatch("input", "session.suggestions.resolve", resolveSuggestion("send"));
    await handler.entered;
    const exact = scenario === "unrelated exact" ? "another-run" : undefined;
    await dispatch("ordinary", "chat.send", send);
    const stop = dispatch("stop", "sessions.abort", { key, runId: exact });
    try {
      await dispatch("marker", "health");
      const passes = scenario === "idle" || scenario === "unrelated exact";
      expect(starts).toEqual(["input", "ordinary", ...(passes ? ["stop"] : []), "marker"]);
      if (scenario === "idle") {
        expect(decide).toBeUndefined();
      } else if (scenario === "ended") {
        getRpcSource("running")!.input.claim!.operation!.complete();
      } else if (scenario === "owner declined" || scenario === "detached") {
        handler.release();
        await input;
        if (scenario === "detached") {
          await dispatch("returned", "health");
          expect(starts).not.toContain("stop");
          decide?.();
        }
      } else {
        decide?.();
      }
      await stop;
      expect(starts).toContain("stop");
    } finally {
      decide?.();
      handler.release();
      await Promise.all([input, stop]);
    }
  },
);

it.each([
  ["chat.abort", { sessionKey: key }, "current", true],
  ["sessions.abort", { key }, "current", true],
  ["sessions.abort", {}, "current", true],
  ["sessions.abort", { key }, "rolled over", false],
  ["chat.abort", { sessionKey: key, sessionId: "fixture-session" }, "reattached", false],
  ["chat.abort", { sessionKey: key, sessionId: "next-session" }, "reattached", true],
  ["chat.abort", { sessionKey: key }, "replaced", false],
  ["sessions.abort", { key }, "detached", false],
  ["chat.abort", { sessionKey: key }, "aborted", false],
  ["sessions.abort", { key: "agent:main:other" }, "current", false],
  ["chat.abort", { sessionKey: key, sessionId: "other" }, "current", false],
  ["chat.abort", { sessionKey: key, agentId: "research" }, "current", false],
  ["sessions.abort", { agentId: "research" }, "current", false],
  ["chat.abort", { sessionKey: key, discardPendingInput: true }, "current", false],
  ["sessions.abort", { key }, "other gateway", false],
  ["sessions.abort", { key }, "queued source", false],
  ["chat.abort", { sessionKey: key }, "reserved source", false],
  ["chat.abort", { sessionKey: key }, "retired reservation", true],
  ["sessions.abort", {}, "foreign RPC source", true],
  ["chat.abort", { sessionKey: key }, "foreign reservation", true],
  ["sessions.abort", {}, "reservation budget", true],
] as const)(
  "bounds exact native Stop %s %j (%s) to the suggestion decision",
  async (method, params, state, waits) => {
    const gateway = () => undefined;
    await registerObservedRun("running", gateway);
    const operation = getRpcSource("running")!.input.claim!.operation!;
    const attach = (runId: string, owner = operation) =>
      attachNative(runId, owner, state === "aborted");
    const detach = await attach("native");
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({
        getRuntimeConfig: () => twoAgentConfig,
        resolveGatewayContext: gateway,
      }),
    });
    const handler = createEnteredGate();
    let decide: (() => void) | undefined;
    const starts: string[] = [];
    handle.mockImplementation(async ({ req, takeSessionInterventionDecision }) => {
      starts.push(req.id);
      if (req.id === "input") {
        decide = takeSessionInterventionDecision?.();
        await handler.hold();
      }
    });
    const input = dispatch("input", "session.suggestions.resolve", resolveSuggestion("send"));
    await handler.entered;
    let stop: Promise<void> | undefined;
    try {
      expect(decide).toBeTypeOf("function");
      if (state === "rolled over" || state === "reattached") {
        operation.updateSessionId("next-session");
        if (state === "reattached") {
          await attach("native");
        }
      } else if (state === "replaced") {
        await attach("replacement");
      } else if (state === "detached") {
        detach();
      } else if (state === "other gateway") {
        const foreign = createRpcSourceForTest({}, { runId: "foreign", sessionKey: beta });
        bindGatewayContextResolver(foreign.input, () => undefined);
        registerRpcSource("foreign", foreign);
        await claimRpcSourceForTest(foreign);
        await attach("native", foreign.input.claim!.operation!);
      } else if (state === "reservation budget") {
        for (let i = 0; i < 33; i++) {
          createRpcSourceForTest({}, { runId: "native", sessionKey: "agent:main:owner-" + i });
        }
      } else if (
        [
          "queued source",
          "reserved source",
          "retired reservation",
          "foreign RPC source",
          "foreign reservation",
        ].includes(state)
      ) {
        const queued = createRpcSourceForTest(
          {},
          { runId: "native", sessionKey: key, phase: "waiting" },
        );
        bindGatewayContextResolver(
          queued.input,
          state === "foreign RPC source" || state === "foreign reservation"
            ? () => undefined
            : gateway,
        );
        if (state === "retired reservation") {
          const { retireSessionControllerInput } =
            await import("../../../sessions/session-controller.mailbox.js");
          retireSessionControllerInput(queued.input);
          await queued.input.settlement.promise;
        } else if (state === "queued source" || state === "foreign RPC source") {
          registerRpcSource("native", queued);
        }
      }
      stop = dispatch("stop", method, { ...params, runId: "native" });
      await dispatch("marker", "health");
      expect(starts).toEqual(["input", ...(waits ? [] : ["stop"]), "marker"]);
      decide?.();
      await stop;
      expect(starts.at(-1)).toBe(waits ? "stop" : "marker");
    } finally {
      decide?.();
      handler.release();
      await Promise.all([input, stop]);
    }
  },
);

it.each([
  ["observer admission", 1, ["observe", "stop"], ["observe", "stop", "send"]],
  ["execute", 1, ["stop"], ["stop", "observe", "send"]],
  ["exact execute", 1, ["stop"], ["stop", "observe", "send"]],
  ["native attach", 1, ["stop"], ["stop", "observe", "send"]],
  ["foreign", 1, [], ["observe", "send", "stop"]],
  ["clear", 0, [], ["observe", "send", "stop"]],
  ["mutation", 0, [], ["observe", "send", "barrier", "stop"]],
  ["close", 1, [], []],
  ["timeout", 1, [], []],
] as const)(
  "wakes an observer-parked keyed Stop only for its executing turn (%s)",
  async (outcome, expectedListeners, beforeRelease, afterRelease) => {
    await registerObservedRun("preparing", outcome === "foreign" ? () => undefined : undefined);
    const operation = getRpcSource("running")!.input.claim!.operation!;
    const lifetime = new GatewayRequestEntryLifetime();
    const dispatch = browser("viewer", {
      buildRequestContext: () => ({
        getRuntimeConfig: () => twoAgentConfig,
        requestEntryLifetime: lifetime,
      }),
    });
    const admitting = outcome === "observer admission";
    const held = createEnteredGate();
    const starts: string[] = [];
    handle.mockImplementation(async ({ req, respond }) => {
      if (req.id.startsWith("hold-")) {
        respond(true);
        await held.hold();
      } else {
        starts.push(req.id);
        if (admitting && req.id === "observe") {
          await held.hold();
        }
      }
    });
    const requests: Promise<void>[] = [];
    let listeners = 0;
    try {
      if (!admitting) {
        await saturatePreparations(requests);
      }
      const subscribe = workMetrics.onGatewayWorkMetricsChanged;
      vi.spyOn(workMetrics, "onGatewayWorkMetricsChanged").mockImplementation((listener) => {
        const remove = subscribe(listener);
        listeners++;
        return () => {
          remove();
          listeners--;
        };
      });
      if (outcome === "timeout") {
        vi.useFakeTimers({ now: 0, toFake: ["Date", "setTimeout", "clearTimeout"] });
        vi.spyOn(performance, "now").mockImplementation(Date.now);
      }
      const observe = dispatch(
        "observe",
        "sessions.messages.subscribe",
        admitting ? { key } : { key, includeApprovals: true },
      );
      requests.push(observe);
      if (admitting) {
        await held.waitForEntry(observe, "observer did not start admission");
      }
      requests.push(dispatch("send", "chat.send", send));
      if (outcome === "mutation") {
        requests.push(dispatch("barrier", "question.list"));
      }
      const stop = dispatch(
        "stop",
        "sessions.abort",
        outcome === "clear"
          ? clear
          : outcome === "native attach"
            ? { runId: "native" }
            : outcome === "exact execute"
              ? { runId: "running" }
              : { key },
      );
      requests.push(stop);
      await nextTurn();
      expect([...starts]).toEqual(admitting ? ["observe"] : []);
      const initialListeners = listeners;
      if (outcome === "close") {
        workMetrics.notifyGatewayWorkMetricsChanged([beta]);
        await nextTurn();
        expect([...starts]).toEqual([]);
        expect(listeners).toBe(1);
        lifetime.beginClose();
        await lifetime.waitForPendingEntries();
      } else if (outcome === "timeout") {
        await vi.advanceTimersByTimeAsync(30_000);
        await stop;
      } else {
        if (outcome === "execute") {
          const queued = createRpcSourceForTest(
            {},
            { runId: "later", sessionKey: key, storeScope: resolveDefaultSessionStorePath("main") },
          );
          registerRpcSource("later", queued);
          expect(enqueueRpcSourceForTest(queued.input)).toBe(true);
          await nextTurn();
          expect([...starts]).toEqual([]);
          expect(listeners).toBe(1);
        }
        if (outcome === "native attach") {
          await attachNative("native", operation);
        } else {
          markReplyOperationExecutionStarted(operation);
        }
        await nextTurn();
        await nextTurn();
      }
      expect([...starts]).toEqual(beforeRelease);
      expect(initialListeners).toBe(expectedListeners);
      expect(listeners).toBe(outcome === "foreign" ? 1 : 0);
    } finally {
      held.release();
      await Promise.all(requests);
      if (outcome === "timeout") {
        vi.useRealTimers();
      }
    }
    expect(starts).toEqual(afterRelease);
    expect(listeners).toBe(0);
  },
);

it("keeps Stop behind a clear until it applies even when writes wait for an observer", async () => {
  await registerObservedRun();
  const dispatch = browser("viewer", {
    buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
  });
  const prepare = createEnteredGate();
  vi.spyOn(expectedProfile, "createExpectedProfileBinding").mockImplementationOnce(async () => {
    await prepare.wait();
    return undefined;
  });
  const held = createEnteredGate();
  const apply = createEnteredGate();
  const starts: string[] = [];
  handle.mockImplementation(async ({ req, respond, onSessionQueueClearApplied }) => {
    if (req.id.startsWith("hold-")) {
      respond(true);
      await held.hold();
      return;
    }
    starts.push(req.id);
    if (req.id === "remove") {
      await apply.wait();
      onSessionQueueClearApplied?.();
    }
  });
  const requests: Promise<void>[] = [];
  try {
    await saturatePreparations(requests);
    const remove = dispatch("remove", "sessions.abort", clear);
    requests.push(remove);
    await apply.entered;
    requests.push(
      dispatch("watch", "sessions.messages.subscribe", { key, includeApprovals: true }, "selected"),
      dispatch("send", "chat.send", send),
      dispatch("stop", "sessions.abort", { key, userInitiated: true }),
    );
    await prepare.entered;
    await dispatch("before-watch", "health");
    prepare.release();
    await dispatch("before-apply", "health");
    expect(starts).toEqual(["remove", "before-watch", "before-apply"]);
    apply.release();
    await remove;
    await dispatch("after-apply", "health");
    expect(starts.slice(3)).toEqual(["stop", "after-apply"]);
  } finally {
    prepare.release();
    apply.release();
    held.release();
    await Promise.all(requests);
  }
  expect(starts.slice(-2)).toEqual(["watch", "send"]);
});

it("starts scoped writes and Stop past a parked roster but not an overlapping mutation", async () => {
  bookRun("run", key);
  const dispatch = browser("viewer", {
    buildRequestContext: () => ({ getRuntimeConfig: () => twoAgentConfig }),
  });
  const held = createEnteredGate();
  const apply = createEnteredGate();
  const withdrawn = createEnteredGate();
  const accept = createEnteredGate();
  const starts: string[] = [];
  handle.mockImplementation(async ({ req, respond, onSessionQueueClearApplied }) => {
    starts.push(req.id);
    if (req.id === "alpha-send") {
      await accept.hold();
    }
    respond(true);
    if (req.id.startsWith("hold-")) {
      await held.wait();
    }
    if (req.id === "withdraw") {
      await withdrawn.hold();
      onSessionQueueClearApplied?.();
    }
    if (req.id === "clear") {
      await apply.wait();
      onSessionQueueClearApplied?.();
    }
  });
  const alpha = "agent:main:alpha";
  const requests: Promise<void>[] = [];
  try {
    await saturatePreparations(requests);
    starts.length = 0;
    requests.push(
      dispatch("roster", "sessions.subscribe", { limit: 1 }),
      dispatch("alpha-send", "chat.send", { ...send, sessionKey: alpha }),
      dispatch("same-chat", "sessions.abort", { key: alpha }),
    );
    await dispatch("send-marker", "health");
    expect([...starts]).toEqual(["alpha-send", "same-chat", "send-marker"]);
    starts.length = 0;
    requests.push(
      dispatch("watch", "controlUi.sessionPullRequests.subscribe", { sessionKeys: [key] }),
      dispatch("progress", "progressCard.get", { sessionKey: key }),
      dispatch("catalog", "sessions.catalog.list", { progressId: "panel" }),
      dispatch("event-only", "sessions.subscribe", { includeMessageBodies: true }),
      dispatch("activity", "presence.activity"),
      dispatch("settings", "sessions.patch", { key: alpha, label: "renamed" }),
      dispatch("visibility", "sessions.setInvolvement", {
        key: alpha,
        expectedSessionId: "alpha-id",
        hidden: false,
      }),
    );
    await dispatch("watch-marker", "health");
    expect
      .soft(starts)
      .toEqual(["watch", "progress", "catalog", "settings", "visibility", "watch-marker"]);
    starts.length = 0;
    requests.push(
      dispatch("clear", "sessions.abort", clear),
      dispatch("same-send", "chat.send", send),
      dispatch("cross-agent", "sessions.abort", { key: beta }),
      dispatch("exact", "chat.abort", { sessionKey: key, runId: "run" }),
      dispatch("withdraw", "chat.abort", {
        sessionKey: key,
        runId: "queued",
        discardPendingInput: true,
      }),
      dispatch("next-stop", "sessions.abort", { key }),
      dispatch("unknown-stop", "sessions.abort", { runId: "unknown" }),
    );
    await dispatch("held-marker", "health");
    expect.soft(starts).toEqual(["clear", "cross-agent", "held-marker"]);
    apply.release();
    await dispatch("released-marker", "health");
    expect
      .soft(starts)
      .toEqual([
        "clear",
        "cross-agent",
        "held-marker",
        "same-send",
        "exact",
        "withdraw",
        "released-marker",
      ]);
    withdrawn.release();
    await dispatch("applied-marker", "health");
    expect.soft(starts.slice(-2)).toEqual(["next-stop", "applied-marker"]);
  } finally {
    withdrawn.release();
    accept.release();
    held.release();
    apply.release();
    await Promise.all(requests);
  }
  const afterRelease = starts.slice(starts.indexOf("applied-marker") + 1);
  expect(afterRelease).toEqual(["roster", "event-only", "activity", "unknown-stop"]);
});

it.each([
  ["gateway.suspend.resume", { suspensionId: "suspension" }],
  ["question.list", {}],
] as const)(
  "keeps %s behind a parked roster and ahead of a later scoped write",
  async (barrier, params) => {
    const dispatch = browser("viewer");
    const held = createEnteredGate();
    const starts: string[] = [];
    handle.mockImplementation(async ({ req, respond }) => {
      if (req.id.startsWith("hold-")) {
        respond(true);
        await held.hold();
      } else {
        starts.push(req.id);
      }
    });
    const requests: Promise<void>[] = [];
    try {
      await saturatePreparations(requests);
      requests.push(
        dispatch("roster", "sessions.subscribe", { limit: 1 }),
        dispatch("barrier", barrier, params),
        dispatch("send", "chat.send", send),
        dispatch("stop", "sessions.abort", { key }),
      );
      await dispatch("marker", "health");
      expect([...starts]).toEqual(["marker"]);
    } finally {
      held.release();
      await Promise.all(requests);
    }
    expect(starts).toEqual(["marker", "roster", "barrier", "send", "stop"]);
  },
);

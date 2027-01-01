// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOGIN_APPROVAL_WARNING } from "../../../src/infra/exec-approvals-core.ts";
import { createDeferred as deferred } from "../../../test/helpers/promise.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { registerApprovalsEnglish } from "../i18n/locales/en-approvals.ts";
import { showToast } from "../lib/toast.ts";
import { createConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import {
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO,
  stubGatewayStoreTestGlobals,
} from "./gateway-store.test-support.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";
import {
  approval,
  approvalRecord as record,
  client,
  createGatewayHarness,
  flushMicrotasks,
  registerOverlayPairingAccessTests,
  type RequestFn,
} from "./overlays-access.test-support.ts";
import { createApplicationOverlays } from "./overlays.ts";

await vi.hoisted(async () => {
  vi.resetModules();
  const { normalizeControlUiBuildInfo: normalize } = await import("../build-info-normalizers.ts");
  vi.stubGlobal("OPENCLAW_CONTROL_UI_BUILD_INFO", normalize({ version: "1.0.0", buildId: "test" }));
});
vi.mock("../lib/toast.ts", () => ({ showToast: vi.fn() }));
type Overlays = ReturnType<typeof createApplicationOverlays>;
const ownedOverlays = new Set<Overlays>();
function ownOverlays(...args: Parameters<typeof createApplicationOverlays>) {
  const overlays = createApplicationOverlays(...args);
  ownedOverlays.add(overlays);
  return overlays;
}
afterEach(() => {
  for (const overlays of ownedOverlays) {
    overlays.dispose();
  }
  ownedOverlays.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const recorded = (id: string, decision = "allow-once") => ({
  applied: true,
  ...record(id, decision === "deny" ? "denied" : "allowed", decision),
});
const successfulReply: RequestFn = async (method, params) => {
  if (method.endsWith(".list")) {
    return [];
  }
  const { id, decision } = params as { id: string; decision: string };
  return recorded(id, decision);
};
const successfulRequest = () => vi.fn<RequestFn>(successfulReply);
const isDecision = (method: string) => method.endsWith(".resolve");
const replyRequest = (response: Promise<unknown>) =>
  vi.fn<RequestFn>((method) => (method.endsWith(".list") ? Promise.resolve([]) : response));
const reviewOnly =
  "You can review this request, but you don’t have permission to approve or deny it.";
registerApprovalsEnglish();
const unconfirmed = "Couldn’t check whether your decision was saved.";
const checking = "Checking whether your decision was saved…";
const notSaved = "Your decision wasn’t saved. Choose again.";
const notFound = () =>
  Object.assign(new Error("approval not found"), { details: { reason: "APPROVAL_NOT_FOUND" } });
const readsSent = (request: ReturnType<typeof vi.fn<RequestFn>>) =>
  request.mock.calls.filter(([method]) => method === "approval.get").length;
const decisionsSent = (request: ReturnType<typeof vi.fn<RequestFn>>) =>
  request.mock.calls.filter(([method]) => isDecision(method)).length;
function pendingRequests(matches: string | ((method: string) => boolean)) {
  const first = deferred<unknown>();
  const second = deferred<unknown>();
  let reads = 0;
  const request = vi.fn<RequestFn>((method) =>
    (typeof matches === "string" ? method === matches : matches(method))
      ? ++reads === 1
        ? first.promise
        : second.promise
      : Promise.resolve([]),
  );
  return { request, first, second };
}
function fixture(
  request: RequestFn,
  scopes?: string[] | null,
  initial: Partial<ApplicationGatewaySnapshot> = {},
  hooks: Parameters<typeof createApplicationOverlays>[1] = {},
) {
  const harness = createGatewayHarness(client(request));
  if (scopes === null) {
    harness.update({ hello: null });
  } else if (scopes) {
    harness.setScopes(scopes);
  }
  harness.update(initial);
  return { harness, overlays: ownOverlays(harness.gateway, hooks) };
}

function expectQueue(overlays: Overlays, ...ids: string[]) {
  expect(overlays.snapshot.approvalQueue.map((entry) => entry.id)).toEqual(ids);
}
function expectError(overlays: Overlays, id: string, text: string | undefined) {
  expect(overlays.snapshot.approvalErrors.get(id)).toBe(text);
}

describe("Control UI refresh nudge", () => {
  it.each([
    { surface: "a hosted Control UI", page: "https://control.example/", devProxy: false },
    { surface: "the ui:dev proxy", page: "http://localhost:5173/", devProxy: true },
  ])("never asks $surface to reload for a cross-origin Gateway build", ({ page, devProxy }) => {
    const gatewayUrl = "ws://127.0.0.1:18789";
    stubGatewayStoreTestGlobals();
    vi.stubGlobal("location", new URL(page));
    if (devProxy) {
      vi.stubGlobal("OPENCLAW_UI_DEV_GATEWAY", {
        gatewayUrl,
        proxyPath: "/__openclaw_dev_gateway__/fixture",
      });
    }
    const store = createGatewayStoreTestStore();
    const overlays = ownOverlays(store.gateway);
    try {
      store.gateway.connect({ gatewayUrl });
      store.current().testOptions.onHello?.({
        ...GATEWAY_STORE_TEST_HELLO,
        server: { version: "1.0.0", buildId: "gateway-build", connId: "first" },
      });
      expect(store.gateway.snapshot.phase).toBe("connected");
      expect(overlays.snapshot.controlUiRefreshRequired).toBe(false);

      store.current().testOptions.onClose?.({ code: 1012, reason: "restarting", willRetry: true });
      store.current().testOptions.onHello?.({
        ...GATEWAY_STORE_TEST_HELLO,
        server: { version: "2.0.0", connId: "restarted" },
      });
      expect(store.gateway.snapshot.phase).toBe("connected");
      expect(overlays.snapshot.controlUiRefreshRequired).toBe(false);
    } finally {
      overlays.dispose();
      store.gateway.stop();
      vi.unstubAllGlobals();
    }
  });

  it("runs automatic connection refreshes through the bootstrap coordinator", async () => {
    const request = vi.fn<RequestFn>((method) =>
      Promise.resolve(method === "exec.approval.list" ? [] : {}),
    );
    const coordinator = createConnectionBootstrapCoordinator();
    const harness = createGatewayHarness(null, false);
    const overlays = ownOverlays(harness.gateway, {
      connectionBootstrap: coordinator,
    });

    const gatewayClient = client(request);
    harness.update({ client: gatewayClient, phase: "connected" });
    await flushMicrotasks();

    expect(request).not.toHaveBeenCalled();
    coordinator.synchronize({ client: gatewayClient, connected: true });
    await flushMicrotasks();
    expect(request.mock.calls.map(([method]) => method)).toEqual(
      expect.arrayContaining(["exec.approval.list", "update.status"]),
    );
    overlays.dispose();
    coordinator.reset();
  });

  it.each([true, false])(
    "keeps approvals live on reconnect (unattempted input: %s)",
    async (unattempted) => {
      const coordinator = createConnectionBootstrapCoordinator();
      const gateway = createGatewayHarness(null, false);
      const request = successfulRequest();
      const connection = client(request);
      const pane = {};
      let run: string | undefined = "turn";
      const overlays = ownOverlays(gateway.gateway, { connectionBootstrap: coordinator });
      coordinator.setForegroundRoute("conversation");
      coordinator.setForegroundPane(pane, {
        sessionKey: "conversation",
        client: connection,
        ready: true,
        replyRunId: () => run,
        unattemptedSend: () => unattempted,
      });
      coordinator.prioritizeReconnect(connection);
      coordinator.synchronize({ client: connection, connected: true });
      gateway.update({ client: connection, phase: "connected" });
      await flushMicrotasks();
      const scans = () => request.mock.calls.filter(([method]) => method.endsWith("approval.list"));
      expect(scans()).toHaveLength(unattempted ? 0 : 3);
      gateway.emitEvent("exec.approval.requested", approval("urgent", 60_000));
      expectQueue(overlays, "urgent");
      run = undefined;
      coordinator.reconcileReply(pane);
      await flushMicrotasks();
      expect(scans()).toHaveLength(3);
      coordinator.reset();
    },
  );

  it("projects build rejection until admission or a fresh client lifetime", () => {
    const gatewayClient = client(async () => []);
    const { harness, overlays } = fixture(async () => [], undefined, {
      client: null,
      phase: "stopped",
    });
    const hello = { server: { version: "2.0.0" } } as ApplicationGatewaySnapshot["hello"];
    const project = (next: Partial<ApplicationGatewaySnapshot>, required: boolean) => {
      harness.update(next);
      expect(overlays.snapshot.controlUiRefreshRequired).toBe(required);
    };
    project({ client: gatewayClient, phase: "reload-required", hello: null }, true);
    project({ client: null, phase: "stopped" }, false);
    project({ client: gatewayClient, phase: "reconnecting", hello }, true);
    project({ phase: "reconnecting", hello: null }, true);
    project({ phase: "connected", hello }, false);
    project({ phase: "reconnecting", hello }, false);
    project({ phase: "offline", hello }, false);
    project({ client: null, phase: "stopped", hello: null }, false);
  });
});

describe("application approval overlays", () => {
  it.each(["queued", "projected"])(
    "requires the displayed %s login offer even when a replacement reuses the ID",
    async (source) => {
      const request = successfulRequest();
      const { harness, overlays } = fixture(request, ["operator.approvals"]);
      await flushMicrotasks();
      const initial = {
        ...approval("login", 1),
        request: {
          command: "echo ok",
          warningText: LOGIN_APPROVAL_WARNING,
          host: "node",
          nodeId: "node-lab-east",
          cwd: "/work",
        },
      };
      harness.emitEvent("exec.approval.requested", initial);
      const displayed = overlays.snapshot.approvalQueue[0]!;
      const decide = () =>
        source === "queued"
          ? overlays.decideApproval("allow-once", initial.id, undefined, displayed)
          : overlays.decideApproval("allow-once", initial.id, displayed);
      const pending = decide();
      harness.emitEvent("exec.approval.requested", {
        ...initial,
        request: { ...initial.request, cwd: "/changed" },
      });
      await pending;
      await decide();
      await overlays.decideApproval("allow-always", initial.id);
      expect(request.mock.calls.filter(([method]) => isDecision(method))).toHaveLength(0);
      expect(readsSent(request)).toBe(0);
      expectError(overlays, initial.id, "The approval changed. Review the current request.");
      expectQueue(overlays, initial.id);
      harness.emitEvent("exec.approval.resolved", { id: initial.id });
      if (source === "queued") {
        await decide();
        expect(request.mock.calls.filter(([method]) => isDecision(method))).toHaveLength(0);
        harness.emitEvent("exec.approval.requested", initial);
      }
      await decide();
      expect(request).toHaveBeenCalledWith("approval.resolve", {
        id: initial.id,
        kind: "exec",
        decision: "allow-once",
        reviewedOperation: "dynamic-login",
      });
      expectQueue(overlays);
    },
  );

  it("does not redirect a login denial to a different approval kind while loading", async () => {
    const request = successfulRequest();
    const { harness, overlays } = fixture(request);
    await flushMicrotasks();
    const initial = approval("login", 1);
    harness.emitEvent("exec.approval.requested", {
      ...initial,
      request: { ...initial.request, warningText: LOGIN_APPROVAL_WARNING },
    });
    const pending = overlays.decideApproval("deny", initial.id);
    harness.emitEvent("plugin.approval.requested", { ...initial, request: { title: "Plugin" } });
    await pending;
    expect(decisionsSent(request)).toBe(0);
    expect(readsSent(request)).toBe(0);
    expect(overlays.snapshot.approvalQueue).toMatchObject([{ id: initial.id, kind: "plugin" }]);
  });

  it("reads the recorded denial after losing a reviewed login reply without resending", async () => {
    vi.mocked(showToast).mockClear();
    const request = vi.fn<RequestFn>(async (method) => {
      if (method === "approval.resolve") {
        throw new Error("request timed out");
      }
      return method === "approval.get" ? record("login", "denied", "deny") : [];
    });
    const { harness, overlays } = fixture(request);
    await flushMicrotasks();
    harness.emitEvent("exec.approval.requested", {
      ...approval("login", 1),
      request: {
        command: "echo login",
        warningText: LOGIN_APPROVAL_WARNING,
        host: "gateway",
        cwd: "/work",
      },
    });
    const displayed = overlays.snapshot.approvalQueue[0]!;
    harness.emitApproval("other", 2);
    await overlays.decideApproval("allow-once", displayed.id, undefined, displayed);
    expect(request).toHaveBeenCalledWith("approval.resolve", {
      id: "login",
      kind: "exec",
      decision: "allow-once",
      reviewedOperation: "dynamic-login",
    });
    expect(decisionsSent(request)).toBe(1);
    expect(request).toHaveBeenCalledWith("approval.get", { id: "login" }, expect.anything());
    expect(readsSent(request)).toBe(1);
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([
      "Denied: echo login",
    ]);
    expectQueue(overlays, "other");
  });

  it("admits only the exact creator decision projected by the Gateway without broad approval scope", async () => {
    const request = successfulRequest();
    const { harness, overlays } = fixture(request, ["operator.sessions.read"], {
      selfUser: { id: "creator" },
    });
    await flushMicrotasks();
    const bound = { ...approval("participation", 1_000), canDecide: true };
    harness.emitEvent("exec.approval.requested", bound);
    harness.emitEvent("exec.approval.requested", {
      ...approval("unrelated", 2_000),
      request: { command: "echo unrelated", turnActor: { id: "participant", label: "Pat" } },
    });
    expectQueue(overlays, "participation");
    expect(overlays.snapshot.approvalCanGrant).toBe(false);
    expect(request.mock.calls.some(([method]) => method.endsWith("approval.list"))).toBe(false);
    harness.update({ sessionKey: "another-session" });
    expectQueue(overlays, "participation");
    await overlays.decideApproval("allow-once", "participation");
    expect(request).toHaveBeenCalledWith("approval.resolve", {
      id: "participation",
      kind: "exec",
      decision: "allow-once",
    });
    expectQueue(overlays);
    harness.emitEvent("exec.approval.requested", bound);
    harness.emitEvent("exec.approval.resolved", { id: "participation" });
    expectQueue(overlays);
    harness.emitEvent("exec.approval.requested", bound);
    harness.update({ selfUser: { id: "participant" } });
    expectQueue(overlays);
    request.mockClear();
    await overlays.decideApproval("allow-once", "participation");
    expect(request).not.toHaveBeenCalled();
  });

  it("uses exact eligibility for inline projections without promoting turn attribution", async () => {
    const request = successfulRequest();
    const { overlays } = fixture(request, ["operator.sessions.read"]);
    const projected = {
      ...approval("inline", 1_000),
      kind: "exec" as const,
      request: { command: "pwd", turnActor: { id: "participant", label: "Pat" } },
    };
    await overlays.decideApproval("deny", projected.id, projected);
    expect(request).not.toHaveBeenCalledWith("approval.resolve", expect.anything());
    await overlays.decideApproval("deny", projected.id, { ...projected, canDecide: true });
    expect(request).toHaveBeenCalledWith("approval.resolve", {
      id: projected.id,
      kind: "exec",
      decision: "deny",
    });
    const broad = fixture(request, ["operator.approvals"]);
    request.mockClear();
    await broad.overlays.decideApproval("deny", projected.id, { ...projected, canDecide: false });
    expect(request).not.toHaveBeenCalledWith("approval.resolve", expect.anything());
  });

  it("leaves approval authority and presentation untouched by live tool output", async () => {
    const request = successfulRequest();
    const { harness, overlays } = fixture(request, ["operator.approvals"]);
    await flushMicrotasks();
    harness.emitApproval("pending", 1_000);
    const snapshot = overlays.snapshot;
    const publish = vi.fn();
    overlays.subscribe(publish);
    const authority = vi.spyOn(harness.gateway, "snapshot", "get");
    request.mockClear();

    for (let seq = 1; seq <= 512; seq += 1) {
      for (const event of ["agent", "session.tool"]) {
        harness.emitEvent(event, {
          runId: "running",
          seq,
          stream: "tool",
          data: {
            phase: "update",
            outputOnly: true,
            toolCallId: "command",
            partialResult: { text: `output ${seq}` },
          },
        });
      }
    }

    expect(authority).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(overlays.snapshot).toBe(snapshot);
    expectQueue(overlays, "pending");
  });

  it.each([
    { family: "exec", kind: "exec", request: { command: "echo approved" } },
    { family: "plugin", kind: "plugin", request: { title: "Plugin action" } },
    {
      family: "openclaw",
      kind: "system-agent",
      request: {
        title: "OpenClaw change",
        description: "Set a test port",
        command: "Set a test port",
        proposalHash: "a".repeat(64),
      },
    },
  ])("keeps $family approval events subject to current and observed authority", async (item) => {
    const { harness, overlays } = fixture(successfulRequest(), ["operator.approvals"]);
    await flushMicrotasks();
    const payload = { ...approval("pending", 1_000), request: item.request };
    harness.emitEvent(`${item.family}.approval.requested`, payload);
    expect(overlays.snapshot.approvalQueue).toMatchObject([{ id: "pending", kind: item.kind }]);

    const allowed = harness.gateway.snapshot.hello;
    harness.replaceSnapshotWithoutPublishing({
      hello: {
        auth: { role: "operator", scopes: ["operator.read"] },
      } as ApplicationGatewaySnapshot["hello"],
    });
    harness.emitEvent(`${item.family}.approval.resolved`, { id: "pending" });
    harness.emitEvent(`${item.family}.approval.requested`, { ...payload, id: "denied" });
    expectQueue(overlays, "pending");

    harness.replaceSnapshotWithoutPublishing({ hello: allowed });
    harness.emitEvent(`${item.family}.approval.resolved`, { id: "pending" });
    expectQueue(overlays);

    harness.setScopes(["operator.read"]);
    harness.replaceSnapshotWithoutPublishing({ hello: allowed });
    harness.emitEvent(`${item.family}.approval.requested`, payload);
    expectQueue(overlays);
  });

  it("shares remote names across pending approvals and drops names after the queue drains", async () => {
    const nodes = deferred<unknown>();
    const request = vi.fn<RequestFn>((method, params) =>
      method === "node.list" ? nodes.promise : successfulReply(method, params),
    );
    const { harness, overlays } = fixture(request, ["operator.read", "operator.approvals"]);
    await flushMicrotasks();
    for (const id of ["first", "second"]) {
      harness.emitEvent("exec.approval.requested", {
        ...approval(id, 1_000),
        request: { command: "git status", host: "node", nodeId: "remote" },
      });
    }
    expect(request.mock.calls.filter(([method]) => method === "node.list")).toHaveLength(1);
    nodes.resolve({
      nodes: [
        { nodeId: "remote", displayName: "Build Mac" },
        { nodeId: "unrelated", displayName: "Other machine" },
      ],
    });
    await vi.waitFor(() =>
      expect(overlays.snapshot.approvalNodeNames).toEqual(new Map([["remote", "Build Mac"]])),
    );
    await overlays.decideApproval("allow-once", "first");
    expect(overlays.snapshot.approvalNodeNames?.get("remote")).toBe("Build Mac");
    await overlays.decideApproval("deny", "second");
    expect(overlays.snapshot.approvalNodeNames?.size).toBe(0);
  });

  it.each(["access", "connection"] as const)(
    "discards a remote name after its %s scope changes",
    async (boundary) => {
      const { request, first, second } = pendingRequests("node.list");
      const { harness, overlays } = fixture(request, ["operator.read", "operator.approvals"]);
      await flushMicrotasks();
      const remote = {
        ...approval("remote-request", 1_000),
        request: { command: "git status", host: "node", nodeId: "remote" },
      };
      harness.emitEvent("exec.approval.requested", remote);
      if (boundary === "access") {
        harness.setScopes(["operator.approvals"]);
      } else {
        harness.update({ client: client(request) });
        await flushMicrotasks();
        harness.emitEvent("exec.approval.requested", remote);
      }
      first.resolve({ nodes: [{ nodeId: "remote", displayName: "Previous account" }] });
      await flushMicrotasks();
      expect(overlays.snapshot.approvalNodeNames?.size).toBe(0);
      if (boundary === "access") {
        harness.setScopes(["operator.read", "operator.approvals"]);
      }
      second.resolve({ nodes: [{ nodeId: "remote", displayName: "Current machine" }] });
      await vi.waitFor(() =>
        expect(overlays.snapshot.approvalNodeNames?.get("remote")).toBe("Current machine"),
      );
    },
  );

  it.each(["unavailable", "not permitted"] as const)(
    "keeps decisions available when node names are %s",
    async (failure) => {
      const request = vi.fn<RequestFn>((method, params) =>
        method === "node.list"
          ? Promise.reject(new Error("Unavailable"))
          : successfulReply(method, params),
      );
      const { harness, overlays } = fixture(
        request,
        failure === "not permitted"
          ? ["operator.approvals"]
          : ["operator.approvals", "operator.read"],
      );
      await flushMicrotasks();
      harness.emitEvent("exec.approval.requested", {
        ...approval("remote-request", 1_000),
        request: { command: "git status", host: "node", nodeId: "remote" },
      });
      await flushMicrotasks();
      expect(overlays.snapshot.approvalErrors.size).toBe(0);
      expect(overlays.snapshot.approvalCanGrant).toBe(true);
      await overlays.decideApproval("allow-once", "remote-request");
      await flushMicrotasks();
      expectQueue(overlays);
      expect(request).toHaveBeenCalledWith("approval.resolve", {
        id: "remote-request",
        kind: "exec",
        decision: "allow-once",
      });
      expect(request.mock.calls.filter(([method]) => method === "node.list")).toHaveLength(
        failure === "not permitted" ? 0 : 1,
      );
    },
  );

  it.each(["account", "recovery scope", "access", "epoch"] as const)(
    "retires old approval reads when the same client's %s changes",
    async (boundary) => {
      const { request, first, second } = pendingRequests("exec.approval.list");
      const hello = {
        auth: { role: "operator", recoveryScope: "scope-first" },
      } as ApplicationGatewaySnapshot["hello"];
      const { harness, overlays } = fixture(
        request,
        boundary === "access" ? ["operator.approvals"] : undefined,
        {
          selfUser: { id: "first" },
          ...(boundary === "access" ? {} : { hello }),
          ...(boundary === "epoch" ? { phase: "stopped" } : {}),
        },
      );
      if (boundary === "epoch") {
        await flushMicrotasks();
        expect(request).not.toHaveBeenCalled();
        harness.update({ phase: "connected" });
        await flushMicrotasks();
      }
      if (boundary !== "epoch") {
        harness.emitApproval("protected-first", 1_000);
        expectQueue(overlays, "protected-first");
      }
      if (boundary === "account") {
        harness.update({ selfUser: { id: "second" } });
      } else if (boundary === "recovery scope") {
        harness.update({
          hello: {
            auth: { role: "operator", recoveryScope: "scope-second" },
          } as ApplicationGatewaySnapshot["hello"],
        });
      } else if (boundary === "access") {
        harness.setScopes(["operator.read"]);
        expectQueue(overlays);
        await overlays.decideApproval("allow-once", "protected-first");
        expect(request).not.toHaveBeenCalledWith("approval.resolve", expect.anything());
        harness.setScopes(["operator.admin"]);
      } else {
        harness.update({ phase: "stopped" });
        expectQueue(overlays);
        harness.update({ phase: "connected" });
        await flushMicrotasks();
      }
      expectQueue(overlays);
      if (boundary === "account" || boundary === "recovery scope") {
        first.resolve([approval("stale", 1_000)]);
        await flushMicrotasks();
        expectQueue(overlays);
      }
      second.resolve([approval("current", 2_000)]);
      await vi.waitFor(() => expectQueue(overlays, "current"));
      if (boundary === "access" || boundary === "epoch") {
        first.resolve([approval("stale", 1_000)]);
        await flushMicrotasks();
        expectQueue(overlays, "current");
      }
    },
  );

  it("retains approvals offline and retries partial reconnect lists until they recover", async () => {
    vi.useFakeTimers();
    let execReads = 0;
    const request = vi.fn<RequestFn>((method) => {
      if (method === "exec.approval.list") {
        execReads += 1;
        return execReads > 1 && execReads < 5
          ? Promise.reject(new Error("temporarily unavailable"))
          : Promise.resolve([approval(execReads === 1 ? "retained" : "fresh", 1_000)]);
      }
      return Promise.resolve([]);
    });
    const { harness, overlays } = fixture(request);
    const hello = harness.gateway.snapshot.hello;
    await flushMicrotasks();
    expectQueue(overlays, "retained");

    harness.update({ phase: "reconnecting", hello: null });
    expectQueue(overlays, "retained");
    expect(overlays.snapshot.approvalCanGrant).toBe(false);
    await overlays.decideApproval("allow-once", "retained");
    expect(request.mock.calls.some(([method]) => method.endsWith(".resolve"))).toBe(false);

    harness.update({ phase: "connected", hello });
    await flushMicrotasks();
    expectQueue(overlays, "retained");
    for (const delay of [1_000, 2_000, 4_000]) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(execReads).toBe(5);
    expectQueue(overlays, "fresh");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(execReads).toBe(5);

    harness.update({ phase: "reconnecting", client: client(request), hello: null });
    expectQueue(overlays);
  });

  it("cancels approval list recovery while disconnected or disposed", async () => {
    vi.useFakeTimers();
    const request = vi.fn<RequestFn>((method) =>
      method === "exec.approval.list"
        ? Promise.reject(new Error("temporarily unavailable"))
        : Promise.resolve([]),
    );
    const { harness, overlays } = fixture(request);
    await flushMicrotasks();
    harness.update({ phase: "reconnecting" });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(request.mock.calls.filter(([method]) => method === "exec.approval.list")).toHaveLength(
      1,
    );

    harness.update({ phase: "connected" });
    await flushMicrotasks();
    overlays.dispose();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(request.mock.calls.filter(([method]) => method === "exec.approval.list")).toHaveLength(
      2,
    );
  });

  it("keeps no-auth approvals readable without granting resolution authority", async () => {
    const request = successfulRequest();
    const { harness, overlays } = fixture(request, null);
    await flushMicrotasks();

    harness.emitApproval("approval-review-only", 1_000);
    await overlays.decideApproval("allow-once", "approval-review-only");

    expect(request).toHaveBeenCalledWith("exec.approval.list", {});
    expectQueue(overlays, "approval-review-only");
    expect(overlays.snapshot.approvalCanGrant).toBe(false);
    expect(overlays.snapshot.approvalBusy).toBe(false);
    expectError(overlays, "approval-review-only", reviewOnly);
    expect(request.mock.calls.some(([method]) => method.endsWith(".resolve"))).toBe(false);
  });

  it.each([
    { change: { hello: null }, error: reviewOnly },
    {
      change: { phase: "reconnecting" as const },
      error: undefined,
    },
  ])("rejects a rendered action after an unpublished $change update", async ({ change, error }) => {
    const request = successfulRequest();
    const { harness, overlays } = fixture(request, ["operator.approvals"]);
    if ("hello" in change) {
      await flushMicrotasks();
    }
    harness.emitApproval("stale", 1_000);
    harness.replaceSnapshotWithoutPublishing(change);
    await overlays.decideApproval("allow-once", "stale");
    expectError(overlays, "stale", error);
    expect(request.mock.calls.some(([method]) => method === "approval.resolve")).toBe(false);
  });

  it.each(["read", "write"])(
    "does not request or expose approvals with operator.%s",
    async (scope) => {
      const request = vi.fn<RequestFn>(() => Promise.resolve([]));
      const { harness, overlays } = fixture(request, undefined, { client: null, phase: "stopped" });

      harness.setScopes([`operator.${scope}`]);
      harness.update({ client: client(request), phase: "connected" });
      await flushMicrotasks();

      expect(request.mock.calls.some(([method]) => method.endsWith("approval.list"))).toBe(false);

      harness.emitApproval("hidden-approval", 1_000);
      expectQueue(overlays);
    },
  );

  it.each(["review access", "grant only", "client", "epoch", "dispose"] as const)(
    "ignores a decision retired by %s without disturbing current work",
    async (boundary) => {
      const { request: sequence, first, second } = pendingRequests(isDecision);
      const grantChange = boundary === "review access" || boundary === "grant only";
      const staleRequest = grantChange ? sequence : replyRequest(first.promise);
      const { harness, overlays } = fixture(
        staleRequest,
        grantChange ? ["operator.approvals"] : undefined,
      );
      if (grantChange) {
        await flushMicrotasks();
      }
      harness.emitApproval("stale", 1_000);
      const staleDecision = overlays.decideApproval("allow-once", "stale");
      await vi.waitFor(() => expect(decisionsSent(staleRequest)).toBe(1));
      if (boundary === "client") {
        harness.update({ client: null, phase: "stopped" });
        harness.update({ client: client(replyRequest(second.promise)), phase: "connected" });
        await Promise.resolve();
      } else if (boundary === "review access") {
        harness.setScopes(["operator.read"]);
        harness.setScopes(["operator.approvals"]);
        await flushMicrotasks();
      } else if (boundary === "grant only") {
        harness.update({ hello: null });
        expect(overlays.snapshot).toMatchObject({ approvalBusy: false, approvalCanGrant: false });
        expectQueue(overlays, "stale");
        expectError(overlays, "stale", reviewOnly);
        harness.setScopes(["operator.approvals"]);
      } else if (boundary === "epoch") {
        harness.update({ phase: "stopped" });
        harness.update({ phase: "connected" });
        await flushMicrotasks();
      } else {
        overlays.dispose();
      }
      if (boundary !== "dispose") {
        harness.emitApproval("current", 2_000);
      }
      const currentDecision =
        grantChange || boundary === "client" ? overlays.decideApproval("deny", "current") : null;
      if (currentDecision) {
        expect(overlays.snapshot.approvalBusy).toBe(true);
      }
      if (boundary === "grant only") {
        expect(overlays.snapshot.approvalCanGrant).toBe(true);
      }
      if (boundary === "client" || boundary === "dispose") {
        first.reject(new Error("retired"));
      } else {
        first.resolve(recorded("stale"));
      }
      await staleDecision;
      if (boundary !== "dispose") {
        expect(overlays.snapshot.approvalBusy).toBe(currentDecision !== null);
        expectQueue(overlays, ...(boundary === "grant only" ? ["stale", "current"] : ["current"]));
      }
      if (boundary === "client" || boundary === "dispose") {
        expect(overlays.snapshot.approvalErrors).toEqual(new Map());
      }
      if (currentDecision) {
        second.resolve(recorded("current"));
        await currentDecision;
        expect(overlays.snapshot.approvalBusy).toBe(false);
        expectQueue(overlays, ...(boundary === "grant only" ? ["stale"] : []));
      }
      if (boundary === "grant only") {
        expectError(overlays, "stale", reviewOnly);
      }
    },
  );

  it("resolves OpenClaw changes through unified human approval", async () => {
    const request = successfulRequest();
    const { harness, overlays } = fixture(request);

    harness.emitSystemApproval("system-agent:1", 1_000);
    await overlays.decideApproval("allow-once");

    expect(request).toHaveBeenCalledWith("approval.resolve", {
      id: "system-agent:1",
      kind: "system-agent",
      decision: "allow-once",
    });
  });

  it.each([
    ["approved", record("lost", "allowed", "allow-once"), "Allowed: echo lost", []],
    [
      "always approved by someone else",
      record("lost", "allowed", "allow-always"),
      "Always allowed: echo lost",
      [],
    ],
    ["denied by someone else", record("lost", "denied", "deny"), "Denied: echo lost", []],
    ["expired", record("lost", "expired"), "Expired: echo lost", []],
    ["gone", null, "Expired or no longer available: echo lost", []],
  ] as const)(
    "reads back a decision whose answer was lost: %s",
    async (_name, reply, text, ids) => {
      vi.mocked(showToast).mockClear();
      const request = vi.fn<RequestFn>(async (method) => {
        if (method === "approval.resolve") {
          throw new Error("request timed out");
        }
        if (method === "approval.get") {
          if (!reply) {
            throw notFound();
          }
          return reply;
        }
        return [];
      });
      const { harness, overlays } = fixture(request);
      harness.emitApproval("lost", 1_000);

      await overlays.decideApproval("allow-once", "lost");

      expectQueue(overlays, ...ids);
      expect(overlays.snapshot.approvalErrors.size).toBe(0);
      expect(overlays.snapshot.approvalBusy).toBe(false);
      expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([text]);
      expect(decisionsSent(request)).toBe(1);
    },
  );

  it.each([
    ["the answer was lost", new Error("request timed out"), notSaved],
    [
      "the Gateway could not store it",
      new GatewayRequestError({ code: "UNAVAILABLE", message: "approval resolve unavailable" }),
      notSaved,
    ],
    [
      "the Gateway refused it",
      new GatewayRequestError({ code: "INVALID_REQUEST", message: "Update this app to decide." }),
      "Update this app to decide.",
    ],
    [
      "access is missing",
      new GatewayRequestError({
        code: "FORBIDDEN",
        message: "missing scope: operator.approvals",
      }),
      "Couldn’t complete this request. Ask an admin to grant the required access.",
    ],
  ])("says why a decision had no effect when %s", async (_name, failure, text) => {
    vi.mocked(showToast).mockClear();
    const request = vi.fn<RequestFn>(async (method) => {
      if (method === "approval.resolve") {
        throw failure;
      }
      return method === "approval.get" ? record("open", "pending") : [];
    });
    const { harness, overlays } = fixture(request);
    harness.emitApproval("open", 1_000);
    await overlays.decideApproval("allow-once", "open");
    expectQueue(overlays, "open");
    expectError(overlays, "open", text);
    expect(overlays.snapshot.approvalBusy).toBe(false);
    expect(showToast).not.toHaveBeenCalled();
    expect(decisionsSent(request)).toBe(1);
  });

  it("shows the result of a read that takes three seconds", async () => {
    vi.useFakeTimers();
    vi.mocked(showToast).mockClear();
    const request = vi.fn(
      (method: string, _params?: unknown, options?: { timeoutMs?: number | null }) =>
        method === "approval.resolve"
          ? Promise.reject(new Error("request timed out"))
          : method === "approval.get"
            ? new Promise<unknown>((resolve, reject) => {
                setTimeout(() => resolve(record("slow", "allowed", "allow-once")), 3_000);
                if (options?.timeoutMs) {
                  setTimeout(() => reject(new Error("request timed out")), options.timeoutMs);
                }
              })
            : Promise.resolve([]),
    );
    const { harness, overlays } = fixture(request);
    harness.emitApproval("slow", Date.now());
    const decision = overlays.decideApproval("allow-once", "slow");
    await vi.advanceTimersByTimeAsync(3_500);
    await decision;
    expectQueue(overlays);
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([
      "Allowed: echo slow",
    ]);
  });

  it("offers another check within thirty seconds when the record never arrives", async () => {
    vi.useFakeTimers();
    const request = vi.fn(
      (method: string, _params?: unknown, options?: { timeoutMs?: number | null }) =>
        method === "approval.resolve"
          ? Promise.reject(new Error("request timed out"))
          : method === "approval.get"
            ? new Promise<unknown>((_resolve, reject) => {
                if (options?.timeoutMs) {
                  setTimeout(() => reject(new Error("request timed out")), options.timeoutMs);
                }
              })
            : Promise.resolve([]),
    );
    const { harness, overlays } = fixture(request);
    harness.emitApproval("silent", Date.now());
    void overlays.decideApproval("allow-once", "silent");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(overlays.snapshot.approvalBusy).toBe(false);
    expectError(overlays, "silent", checking);
    void overlays.checkDecision("silent");
    await vi.advanceTimersByTimeAsync(24_000);
    expect(readsSent(request)).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expectError(overlays, "silent", unconfirmed);
    void overlays.checkDecision("silent");
    await vi.advanceTimersByTimeAsync(0);
    expectError(overlays, "silent", checking);
    expect(readsSent(request)).toBe(2);
    expect(decisionsSent(request)).toBe(1);
  });

  it("keeps reading one approval back while a decision on another fails", async () => {
    vi.mocked(showToast).mockClear();
    const reads = { first: deferred<unknown>(), second: deferred<unknown>() };
    const request = vi.fn<RequestFn>(async (method, params) => {
      if (method === "approval.resolve") {
        throw new Error("request timed out");
      }
      return method === "approval.get"
        ? reads[(params as { id: "first" | "second" }).id].promise
        : [];
    });
    const { harness, overlays } = fixture(request);
    harness.emitApproval("first", 1_000);
    harness.emitApproval("second", 2_000);
    const first = overlays.decideApproval("allow-once", "first");
    await vi.waitFor(() => expect(readsSent(request)).toBe(1));
    const second = overlays.decideApproval("deny", "second");
    await vi.waitFor(() => expect(readsSent(request)).toBe(2));
    await overlays.decideApproval("deny", "first");
    expect(decisionsSent(request)).toBe(2);
    reads.first.resolve(record("first", "allowed", "allow-once"));
    reads.second.resolve(record("second", "denied", "deny"));
    await Promise.all([first, second]);
    expectQueue(overlays);
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([
      "Allowed: echo first",
      "Denied: echo second",
    ]);
  });

  it("keeps a read after a reconnect when a decision on another approval fails", async () => {
    vi.mocked(showToast).mockClear();
    const answer = deferred<unknown>();
    const firstRead = deferred<unknown>();
    const request = vi.fn<RequestFn>(async (method, params) => {
      const first = (params as { id?: string }).id === "first";
      if (method === "approval.resolve") {
        if (first) {
          return answer.promise;
        }
        throw new Error("request timed out");
      }
      if (method !== "approval.get") {
        return [approval("first", 1_000), approval("second", 2_000)];
      }
      return first ? firstRead.promise : record("second", "denied", "deny");
    });
    const { harness, overlays } = fixture(request);
    harness.emitApproval("first", 1_000);
    harness.emitApproval("second", 2_000);
    const first = overlays.decideApproval("allow-once", "first");
    await vi.waitFor(() => expect(decisionsSent(request)).toBe(1));
    harness.update({ phase: "reconnecting" });
    answer.reject(new Error("gateway closed (1006)"));
    await first;
    harness.update({ phase: "connected" });
    await vi.waitFor(() => expect(readsSent(request)).toBe(1));
    await overlays.decideApproval("deny", "second");
    firstRead.resolve(record("first", "allowed", "allow-once"));
    await flushMicrotasks();
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([
      "Denied: echo second",
      "Allowed: echo first",
    ]);
    expect(decisionsSent(request)).toBe(2);
  });

  it.each(["the pending lists", "a terminal event"])(
    "keeps an unknown result checkable after %s no longer carry the request",
    async (source) => {
      vi.useFakeTimers();
      vi.mocked(showToast).mockClear();
      let available = false;
      const answer = deferred<unknown>();
      const request = vi.fn<RequestFn>(async (method) => {
        if (method === "approval.resolve") {
          return answer.promise;
        }
        if (method !== "approval.get") {
          return [];
        }
        if (!available) {
          throw new Error("gateway unavailable");
        }
        return record("saved", "allowed", "allow-once");
      });
      const { harness, overlays } = fixture(request);
      await flushMicrotasks();
      harness.emitApproval("saved", Date.now());
      const decision = overlays.decideApproval("allow-once", "saved");
      await vi.waitFor(() => expect(decisionsSent(request)).toBe(1));
      if (source === "the pending lists") {
        harness.update({ phase: "reconnecting" });
        answer.reject(new Error("gateway closed (1006)"));
        await decision;
        harness.update({ phase: "connected" });
      } else {
        harness.emitEvent("exec.approval.resolved", { id: "saved" });
        answer.reject(new Error("request timed out"));
      }
      await vi.advanceTimersByTimeAsync(500);
      expectQueue(overlays, "saved");
      expectError(overlays, "saved", checking);
      await vi.advanceTimersByTimeAsync(4_000);
      expectQueue(overlays, "saved");
      expectError(overlays, "saved", unconfirmed);
      expect(showToast).not.toHaveBeenCalled();

      available = true;
      await overlays.checkDecision("saved");
      expectQueue(overlays);
      expectError(overlays, "saved", undefined);
      expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([
        "Allowed: echo saved",
      ]);
      expect(decisionsSent(request)).toBe(1);
    },
  );

  it.each(["after the lost answer", "before the lost answer", "before the decision is sent"])(
    "settles an unknown result from the chat's record that arrives %s",
    async (order) => {
      vi.useFakeTimers();
      vi.mocked(showToast).mockClear();
      const answer = deferred<unknown>();
      const request = vi.fn<RequestFn>(async (method) => {
        if (method === "approval.resolve") {
          return answer.promise;
        }
        if (method === "approval.get") {
          throw new Error("gateway unavailable");
        }
        return [];
      });
      const { harness, overlays } = fixture(request);
      await flushMicrotasks();
      harness.emitApproval("saved", Date.now());
      const decision = overlays.decideApproval("allow-once", "saved");
      const sent = order !== "before the decision is sent";
      if (sent) {
        await vi.waitFor(() => expect(decisionsSent(request)).toBe(1));
      }
      const showInChat = () =>
        overlays.reconcileApprovalTerminals(harness.gateway.snapshot.client!, [
          {
            sessionKey: "agent:main:main",
            phase: "terminal",
            updatedAtMs: 2,
            approval: {
              id: "saved",
              status: "denied",
              decision: "deny",
              reason: "user",
              presentation: {
                kind: "exec",
                commandText: "echo saved",
                allowedDecisions: ["allow-once", "deny"],
              },
              urlPath: "/approve/saved",
              createdAtMs: 1,
              expiresAtMs: 10_000,
              resolvedAtMs: 2,
            },
          },
        ]);
      if (order !== "after the lost answer") {
        showInChat();
      }
      if (sent) {
        answer.reject(new Error("request timed out"));
      }
      await vi.advanceTimersByTimeAsync(30_000);
      await decision;
      if (order === "after the lost answer") {
        expectError(overlays, "saved", unconfirmed);
        expectQueue(overlays, "saved");
        showInChat();
      }
      expectQueue(overlays);
      expectError(overlays, "saved", undefined);
      expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([
        "Denied: echo saved",
      ]);
      expect(decisionsSent(request)).toBe(sent ? 1 : 0);
    },
  );

  it("drops an unknown result when the person changes", async () => {
    vi.useFakeTimers();
    const request = vi.fn<RequestFn>(async (method) => {
      if (method.startsWith("approval.")) {
        throw new Error("gateway unavailable");
      }
      return [];
    });
    const { harness, overlays } = fixture(request);
    harness.emitApproval("saved", Date.now());
    void overlays.decideApproval("allow-once", "saved");
    await vi.advanceTimersByTimeAsync(4_000);
    expectError(overlays, "saved", unconfirmed);
    harness.update({ client: client(successfulRequest()) });
    await flushMicrotasks();
    expectQueue(overlays);
    expect(overlays.snapshot.approvalErrors.size).toBe(0);
  });

  it("does not leave a card checking after approval rights are withdrawn", async () => {
    const request = vi.fn<RequestFn>(async (method) => {
      if (method === "approval.resolve") {
        throw new Error("request timed out");
      }
      return method === "approval.get" ? new Promise(() => {}) : [approval("open", 1_000)];
    });
    const { harness, overlays } = fixture(request, ["operator.approvals"]);
    await flushMicrotasks();
    void overlays.decideApproval("allow-once", "open");
    await vi.waitFor(() => expectError(overlays, "open", checking));
    harness.setScopes(["operator.read"]);
    harness.setScopes(["operator.approvals"]);
    await vi.waitFor(() => expectQueue(overlays, "open"));
    expect(overlays.snapshot.approvalErrors.size).toBe(0);
  });

  it("reads two lost decisions back after one reconnect", async () => {
    vi.mocked(showToast).mockClear();
    let answering = false;
    const request = vi.fn<RequestFn>(async (method, params) => {
      if (method === "approval.resolve") {
        throw new Error("gateway closed (1006)");
      }
      if (method !== "approval.get") {
        return [];
      }
      return answering
        ? record((params as { id: string }).id, "allowed", "allow-once")
        : new Promise(() => {});
    });
    const { harness, overlays } = fixture(request);
    harness.emitApproval("first", 1_000);
    harness.emitApproval("second", 2_000);
    void overlays.decideApproval("allow-once", "first");
    await vi.waitFor(() => expect(readsSent(request)).toBe(1));
    void overlays.decideApproval("allow-once", "second");
    await vi.waitFor(() => expect(readsSent(request)).toBe(2));
    harness.update({ phase: "reconnecting" });
    answering = true;
    harness.update({ phase: "connected" });
    await vi.waitFor(() => expectQueue(overlays));
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([
      "Allowed: echo first",
      "Allowed: echo second",
    ]);
    expect(decisionsSent(request)).toBe(2);
  });

  it.each([{}, { applied: true }, { applied: true, ...record("other", "allowed", "allow-once") }])(
    "reads the record after an invalid decision answer: %j",
    async (answer) => {
      vi.mocked(showToast).mockClear();
      const request = vi.fn<RequestFn>(async (method) =>
        method === "approval.resolve"
          ? answer
          : method === "approval.get"
            ? record("odd", "pending")
            : [],
      );
      const { harness, overlays } = fixture(request);
      harness.emitApproval("odd", 1_000);
      await overlays.decideApproval("allow-once", "odd");
      expectQueue(overlays, "odd");
      expectError(overlays, "odd", notSaved);
      expect(decisionsSent(request)).toBe(1);
    },
  );

  it("reads a lost decision back after the connection returns", async () => {
    vi.mocked(showToast).mockClear();
    const answer = deferred<unknown>();
    const request = vi.fn<RequestFn>(async (method) =>
      method === "approval.resolve"
        ? answer.promise
        : method === "approval.get"
          ? record("lost", "denied", "deny")
          : [],
    );
    const { harness, overlays } = fixture(request);
    harness.emitApproval("lost", 1_000);
    const decision = overlays.decideApproval("allow-once", "lost");
    await vi.waitFor(() => expect(decisionsSent(request)).toBe(1));
    harness.update({ phase: "reconnecting" });
    answer.reject(new Error("gateway closed (1006)"));
    await decision;
    expectQueue(overlays, "lost");
    expect(readsSent(request)).toBe(0);
    expectError(overlays, "lost", checking);

    harness.update({ phase: "connected" });

    await vi.waitFor(() => expectQueue(overlays));
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([
      "Denied: echo lost",
    ]);
    expect(decisionsSent(request)).toBe(1);
  });

  it.each([true, false])(
    "reports a recorded decision to open chats when applied is %s",
    async (applied) => {
      vi.mocked(showToast).mockClear();
      const { harness, overlays } = fixture(
        replyRequest(Promise.resolve({ ...recorded("same"), applied })),
      );
      harness.emitApproval("same", 1_000);
      await overlays.decideApproval("allow-once", "same");
      expectQueue(overlays);
      expect(overlays.snapshot.settledApprovalId).toBe("same");
      expect(showToast).not.toHaveBeenCalled();
    },
  );

  it("shows the recorded result when someone else decided first", async () => {
    vi.mocked(showToast).mockClear();
    const { harness, overlays } = fixture(
      replyRequest(Promise.resolve({ applied: false, ...record("late", "denied", "deny") })),
    );
    harness.emitApproval("late", 1_000);
    await overlays.decideApproval("allow-once", "late");
    expectQueue(overlays);
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([
      "Denied: echo late",
    ]);
  });

  it.each([
    [
      "the tool for the session",
      "plugin",
      { kind: "participant-session-grant", participant: "Carol", tool: "write" },
      "Allowed for this session: echo late",
    ],
    [
      "an automation's command for a limited time",
      "exec",
      {
        kind: "standing-grant",
        automation: "Nightly backup",
        command: "echo late",
        expiresInDays: 7,
      },
      "Allowed for later runs too: echo late",
    ],
    ["a command for good", "exec", undefined, "Always allowed: echo late"],
    ["a plugin request without a saved grant", "plugin", undefined, "Allowed: echo late"],
  ] as const)("says that someone else allowed %s", async (_name, kind, scope, text) => {
    vi.mocked(showToast).mockClear();
    const { approval: saved } = record("late", "allowed", "allow-always");
    const allowedDecisions = ["allow-once", "allow-always", "deny"] as const;
    const presentation =
      kind === "exec"
        ? { ...saved.presentation, allowedDecisions }
        : {
            kind,
            title: "echo late",
            description: "",
            severity: "warning",
            allowedDecisions,
            scope: scope ?? null,
          };
    const { overlays } = fixture(
      replyRequest(Promise.resolve({ applied: false, approval: { ...saved, presentation } })),
    );
    const pending = approval("late", 1_000);
    const projected = { ...pending, kind, request: { ...pending.request, scope } };
    await overlays.decideApproval("allow-once", "late", projected);
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([text]);
  });

  it.each([
    [
      "allowed",
      record("projected", "allowed", "allow-once"),
      undefined,
      ["Allowed: echo projected"],
    ],
    ["still open", record("projected", "pending"), notSaved, []],
  ] as const)(
    "finds a projected approval %s by checking again after three failed reads",
    async (_name, reply, error, toasts) => {
      vi.useFakeTimers();
      vi.mocked(showToast).mockClear();
      let available = false;
      const request = vi.fn<RequestFn>(async (method) => {
        if (method.startsWith("approval.") && !available) {
          throw new Error("gateway unavailable");
        }
        return method === "approval.get" ? reply : [];
      });
      const { overlays } = fixture(request);
      const projected = { ...approval("projected", 1_000), kind: "exec" as const };

      const decision = overlays.decideApproval("allow-once", projected.id, projected);
      await vi.advanceTimersByTimeAsync(3_000);
      await decision;
      expect(readsSent(request)).toBe(3);
      expectError(overlays, projected.id, unconfirmed);
      expect(overlays.snapshot.approvalBusy).toBe(false);

      available = true;
      await overlays.decideApproval("deny", projected.id, projected);
      expect(decisionsSent(request)).toBe(1);
      await overlays.checkDecision(projected.id);
      expect(readsSent(request)).toBe(4);
      expect(decisionsSent(request)).toBe(1);
      expect(overlays.snapshot.approvalErrors.get(projected.id)).toBe(error);
      expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual(toasts);

      if (error) {
        await overlays.decideApproval("deny", projected.id, projected);
        expect(decisionsSent(request)).toBe(2);
      }
    },
  );
});

registerOverlayPairingAccessTests();

describe("application update overlays", () => {
  it("rejects an update request from a read-only operator", async () => {
    const request = vi.fn<RequestFn>(() => Promise.resolve({ ok: true }));
    const drainConfigWrites = vi.fn(async () => undefined);
    const { overlays } = fixture(request, ["operator.read"], {}, { drainConfigWrites });
    await overlays.runUpdate();
    expect(request.mock.calls.filter(([method]) => method === "update.run")).toEqual([]);
    expect(drainConfigWrites).not.toHaveBeenCalled();
    expect(overlays.snapshot.updateRunning).toBe(false);
  });

  it("drains config writes and starts the update without targeting either selected chat", async () => {
    const order: string[] = [];
    const request = vi.fn<RequestFn>().mockImplementation(async (method) => {
      order.push(method);
      return { ok: true, result: { status: "ok", after: { version: "2.0.0" } } };
    });
    const harness = createGatewayHarness(client(request));
    let updateRunningWhenDrained = false;
    harness.update({ sessionKey: "agent:main:originating-chat" });
    const overlays = ownOverlays(harness.gateway, {
      drainConfigWrites: async () => {
        order.push("drain");
        updateRunningWhenDrained = overlays.snapshot.updateRunning;
        harness.update({ sessionKey: "agent:main:another-chat" });
        await Promise.resolve();
      },
    });

    await overlays.runUpdate();

    expect(order.filter((entry) => entry === "drain" || entry === "update.run")).toEqual([
      "drain",
      "update.run",
    ]);
    expect(updateRunningWhenDrained).toBe(true);
    expect(
      request.mock.calls.filter(([method]) => method === "update.run").map(([, params]) => params),
    ).toEqual([{}]);
  });
});

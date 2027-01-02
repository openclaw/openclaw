/* @vitest-environment jsdom */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createComponent } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../../api/types.ts";
import { childSessionListQuery } from "../../../lib/sessions/child-session-data.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../../../lib/sessions/session-capability.test-support.ts";
import { disposeSidebarContextLifecycles } from "../../../test-helpers/app-sidebar-context-lifecycle.ts";
import { createContext, createGatewayHarness } from "../../../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { gatewayRequestError } from "../../../test-helpers/gateway-errors.test-support.ts";
import {
  gatewayHelloForMethods,
  SESSION_MUTATION_TEST_METHODS,
} from "../../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { isUnfinishedSubagent } from "../chat-spawned-subagent.ts";
import { ChatSubagentsPanel } from "./chat-subagents-panel.tsx";

const history = (sessionId: GatewaySessionRow["sessionId"]) => ({
  sessionId,
  messages: [],
  hasMore: false,
  totalMessages: 0,
});

function mountPanel(handler: (method: string, params?: unknown) => unknown, mobile?: boolean) {
  const request = vi.fn(handler);
  const connection = createGatewayHarness(createTestGatewayClient(request));
  connection.publish({
    hello: gatewayHelloForMethods([
      ...SESSION_MUTATION_TEST_METHODS,
      "sessions.list",
      "sessions.subscribe",
      "sessions.unsubscribe",
      "sessions.messages.subscribe",
      "sessions.messages.unsubscribe",
      "chat.history",
    ]),
  });
  const sessions = createTestSessionCapability(connection.gateway);
  const provider = createSolidApplicationContextProvider(
    createContext(connection.gateway, sessions),
  );
  const view = mountSolid(
    () => createComponent(ChatSubagentsPanel, { sessionKey: "agent:main:parent", mobile }),
    { wrapper: provider.wrapper },
  );
  const panel = view.container.querySelector("openclaw-chat-subagents-panel")!;
  const find = (selector: string) => panel.querySelector<HTMLButtonElement>(selector);
  const waitForCount = (selector: string, count: number) =>
    waitForSolid(() => expect(panel.querySelectorAll(selector)).toHaveLength(count));
  onTestFinished(() => {
    view.unmount();
    sessions.dispose();
    disposeSidebarContextLifecycles();
  });
  return { panel, request, sessions, connection, find, waitForCount };
}

it("retains detail while hidden and applies a show request after its complete scope change", async () => {
  const key = (agentId: string) => `agent:${agentId}:subagent:child`;
  const child = (agentId: string, spawnedBy: string): GatewaySessionRow => ({
    key: key(agentId),
    agentId,
    sessionId: `${agentId}-child-session`,
    spawnedBy,
    kind: "direct",
    classification: "subagent",
    status: "done",
    sharingRole: "owner",
    updatedAt: 1,
  });
  const request = vi.fn((method: string, params?: unknown): unknown => {
    const values = asOptionalRecord(params);
    if (method === "sessions.list") {
      const rows =
        typeof values?.spawnedBy === "string"
          ? [
              child(
                values.subagentRequesterAgentId === "worker" ? "worker" : "main",
                values.spawnedBy,
              ),
            ]
          : [];
      return { ...sessionsResult(rows, 1), hasMore: false, nextOffset: null };
    }
    if (method === "chat.history") {
      const agentId = values?.sessionKey === key("worker") ? "worker" : "main";
      return history(`${agentId}-child-session`);
    }
    if (method === "sessions.subscribe" || method === "sessions.unsubscribe") {
      return {};
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const { panel } = mountPanel(request);
  const pane = () => panel.querySelector("openclaw-chat-pane");
  const setPresented = async (presented: boolean) => {
    panel.presented = presented;
    await panel.updateComplete;
  };
  await waitForSolid(() => expect(panel.querySelector(".chat-subagents__open")).not.toBeNull());
  panel.querySelector<HTMLButtonElement>(".chat-subagents__open")!.click();
  await panel.updateComplete;
  const retained = pane()!;
  expect(retained.sessionKey).toBe(key("main"));

  await setPresented(false);
  expect(pane()).toBe(retained);
  await setPresented(true);
  await waitForSolid(() => expect(pane()).toBe(retained));

  panel.showRequest = () => key("worker");
  panel.sessionKey = "global";
  panel.agentId = "worker";
  await panel.updateComplete;
  await waitForSolid(() => expect(pane()).toMatchObject({ sessionKey: key("worker") }));
  expect(pane()).toMatchObject({ agentId: "worker" });
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith(
      "sessions.list",
      expect.objectContaining({ spawnedBy: "global", subagentRequesterAgentId: "worker" }),
    ),
  );
  pane()!.subagentReader?.onBack();
  await panel.updateComplete;
  expect(pane()).toBeNull();
  await setPresented(false);
  await setPresented(true);
  await waitForSolid(() => expect(panel.querySelector(".chat-subagents__open")).not.toBeNull());
  expect(pane()).toBeNull();
});

const parentKey = "agent:main:parent";
const child = (id: string): GatewaySessionRow => ({
  key: `agent:worker:subagent:${id}`,
  agentId: "worker",
  sessionId: `session-${id}`,
  spawnedBy: parentKey,
  kind: "direct",
  classification: "subagent",
  status: "running",
  hasActiveRun: true,
  activeRunIds: [`run-${id}`],
  sharingRole: "owner",
  updatedAt: 1,
});
const finishedChild = (id: string, status: "done" | "failed" = "done"): GatewaySessionRow => ({
  ...child(id),
  status,
  hasActiveRun: false,
  activeRunIds: [],
});
const page = (rows: GatewaySessionRow[], extra: Partial<SessionsListResult> = {}) => ({
  ...sessionsResult(rows),
  hasMore: false,
  nextOffset: null,
  ...extra,
});
function mountRows(
  rows: (params?: Record<string, unknown>) => GatewaySessionRow[],
  mobile?: boolean,
  handlers: {
    list?: (params: Record<string, unknown>) => unknown;
    abort?: () => unknown;
    history?: () => unknown;
    describe?: (key: unknown) => unknown;
    recovery?: (params: Record<string, unknown>) => unknown;
  } = {},
) {
  return mountPanel((method, params) => {
    const values = asOptionalRecord(params);
    if (method === "sessions.list") {
      if (!values?.spawnedBy) {
        return page([]);
      }
      return (
        handlers.list?.(values) ??
        page(
          rows(values).filter((row) =>
            values.subagentView === "working"
              ? isUnfinishedSubagent(row) || row.status === "queued"
              : values.subagentView === "finished"
                ? !isUnfinishedSubagent(row) && row.status !== "queued"
                : true,
          ),
        )
      );
    }
    if (method === "chat.history") {
      if (handlers.history) {
        return handlers.history();
      }
      const entries = rows(values);
      return history(
        (entries.find((row) => row.key === values?.sessionKey) ?? entries.at(-1))?.sessionId,
      );
    }
    if (method === "sessions.describe") {
      return handlers.describe?.(values?.key) ?? {};
    }
    if (method === "sessions.subagentRecovery") {
      return handlers.recovery?.(values ?? {}) ?? { status: "inspect-only", actions: [] };
    }
    return method === "sessions.abort" ? (handlers.abort?.() ?? {}) : {};
  }, mobile);
}

const nextFrame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });

it("leaves mobile child history with the embedded transcript", async () => {
  const rows = Array.from({ length: 7 }, (_, i) => child(`mobile-${i}`));
  const getHistory = vi.fn(() => history(rows.at(-1)!.sessionId));
  const f = mountRows(() => rows, true, { history: getHistory });
  await f.waitForCount(".chat-subagents-mobile__open", 7);
  f.panel.querySelectorAll<HTMLButtonElement>(".chat-subagents-mobile__open")[6]!.click();
  await waitForSolid(() =>
    expect(f.panel.querySelector("openclaw-chat-pane")?.sessionKey).toBe(rows[6]!.key),
  );
  await f.panel.updateComplete;
  await nextFrame();
  expect(getHistory).not.toHaveBeenCalled();
  f.panel.mobile = false;
  await waitForSolid(() => expect(getHistory).toHaveBeenCalledTimes(1));
  expect(f.panel.querySelector("openclaw-chat-pane")?.sessionKey).toBe(rows[6]!.key);
});

it("leaves a warm roster on mobile without re-reading a finished detail", async () => {
  const row = finishedChild("finished");
  const read = vi.fn(() => history(row.sessionId));
  const f = mountRows(() => [row], false, { history: read });
  await f.waitForCount(openSelector(false), 1);
  const warm = f.sessions.observeList(childSessionListQuery(parentKey), () => {});
  onTestFinished(() => warm.dispose());
  f.find(openSelector(false))!.click();
  await waitForSolid(() => expect(read).toHaveBeenCalledTimes(1));
  await nextFrame();
  f.panel.mobile = true;
  await waitForSolid(() =>
    expect(f.panel.querySelector("openclaw-chat-pane")?.viewport?.mergedChrome).toBe(true),
  );
  await nextFrame();
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "files a child paused on sessions_yield as waiting on what it waits for (mobile=%s)",
  async (mobile) => {
    const idle = { status: undefined, hasActiveRun: false, activeRunIds: [], endedAt: 2 };
    const rows = [
      { ...child("background"), ...idle, subagentRunState: "paused", backgroundProcessCount: 1 },
      { ...child("paused"), ...idle, subagentRunState: "paused" },
      { ...child("delegating"), ...idle, subagentRunState: "paused", hasActiveSubagentRun: true },
    ] satisfies GatewaySessionRow[];
    const f = mountRows(() => rows, mobile);
    await f.waitForCount(openSelector(mobile), rows.length);
    const status = (id: string) => {
      const row = f.panel.querySelector(`[data-session-key="${child(id).key}"]`)!;
      return mobile
        ? [
            row.querySelector("[data-status]")!.getAttribute("data-status"),
            row.querySelector("[data-status]")!.getAttribute("aria-label"),
          ]
        : [
            row.getAttribute("data-group"),
            row.querySelector(".subagents-desktop__status")!.textContent,
          ];
    };
    expect([status("background"), status("paused"), status("delegating")]).toEqual(
      mobile
        ? [
            ["waiting", "Running in background"],
            ["waiting", "Paused"],
            ["waiting", "Waiting on subagents"],
          ]
        : [
            ["waiting", "Running in background"],
            ["waiting", "Paused"],
            ["waiting", "Waiting for subagents"],
          ],
    );
  },
);
it("resynchronizes descendants when a retained panel switches presentation", async () => {
  const coordinator = child("coordinator");
  const reviewer = { ...child("reviewer"), spawnedBy: coordinator.key };
  coordinator.childSessions = [reviewer.key];
  const f = mountRows(
    (params) => (params?.spawnedBy === parentKey ? [coordinator] : [reviewer]),
    true,
  );
  await f.waitForCount(".chat-subagents-mobile__open", 1);
  Object.assign(f.panel, { mobile: false });
  await f.waitForCount(".subagents-desktop__open", 2);
  Object.assign(f.panel, { mobile: true });
  await f.waitForCount(".chat-subagents-mobile__open", 1);
});

const openSelector = (mobile?: boolean) =>
  mobile === true
    ? ".chat-subagents-mobile__open"
    : mobile === false
      ? ".subagents-desktop__open"
      : ".chat-subagents__open";

const recoveryTarget = { taskRunId: "task-one", runId: "run-two", generation: 2, createdAt: 123 };
const recoveryButtons = ".chat-subagents__recovery button";

it.each([
  ["resume", recoveryTarget.runId],
  ["retry", recoveryTarget.runId],
  ["resume", "successor"],
  ["retry", "successor"],
] as const)(
  "lets a fresh tab check a pending %s from %s without submitting it",
  async (operation, lastRunId) => {
    const row =
      operation === "resume" ? waitingChild("selected") : finishedChild("selected", "failed");
    const selected = { ...row, lastRunId };
    const requests: Record<string, unknown>[] = [];
    const f = mountRows(() => [selected], false, {
      recovery: (request) => {
        requests.push(request);
        return {
          status: requests.length < 3 ? "unconfirmed" : "accepted",
          actions: [],
          operation,
          target: recoveryTarget,
        };
      },
    });
    await f.waitForCount(openSelector(false), 1);
    f.find(openSelector(false))!.click();
    for (let count = 1; count <= 2; count++) {
      await waitForSolid(() => {
        expect(f.find(recoveryButtons)?.textContent).toBe("Check again");
        expect(f.find(recoveryButtons)?.disabled).toBe(false);
        expect(requests).toHaveLength(count);
      });
      f.find(recoveryButtons)!.click();
    }
    await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
    const inspect = {
      key: selected.key,
      agentId: "worker",
      parentKey,
      sessionId: selected.sessionId,
      lastRunId,
      action: "inspect",
    };
    const check = { ...inspect, operation, target: recoveryTarget };
    expect(requests).toEqual([inspect, check, check]);
    expect(f.find(recoveryButtons)).toBeNull();
  },
);

it("checks a predecessor discovered beside a later pause without submitting either action", async () => {
  const current = { ...recoveryTarget, runId: "next", generation: 3, createdAt: 456 };
  const selected = { ...waitingChild("selected"), lastRunId: current.runId };
  const pending = { operation: "resume", target: recoveryTarget };
  const requests: Record<string, unknown>[] = [];
  const f = mountRows(() => [selected], false, {
    recovery: (request) => {
      requests.push(request);
      return request.operation
        ? { status: "accepted", actions: [], ...pending }
        : { status: "available", target: current, actions: ["resume"], pending };
    },
  });
  await f.waitForCount(openSelector(false), 1);
  f.find(openSelector(false))!.click();
  await f.waitForCount(recoveryButtons, 2);
  const buttons = () => Array.from(f.panel.querySelectorAll<HTMLButtonElement>(recoveryButtons));
  expect(buttons().map((b) => b.textContent)).toEqual(["Check again", "Resume"]);
  buttons()[0]!.click();
  await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
  expect(buttons().map((b) => b.textContent)).toEqual(["Resume"]);
  expect(requests[0]).toMatchObject({ action: "inspect", lastRunId: current.runId });
  expect(requests).toEqual([requests[0], { ...requests[0], ...pending }]);
});

it("distinguishes a refused Resume from an older check discovered after the refusal", async () => {
  const current = { ...recoveryTarget, runId: "next", generation: 3, createdAt: 456 };
  const selected = { ...waitingChild("selected"), lastRunId: current.runId };
  const pending = { operation: "resume", target: recoveryTarget };
  const recent = { operation: "resume", target: current };
  const requests: Record<string, unknown>[] = [];
  const f = mountRows(() => [selected], false, {
    recovery: (request) => {
      requests.push(request);
      if (request.operation) {
        return requests.length === 2
          ? { status: "rejected", actions: [], ...recent, reason: "Resume did not start." }
          : { status: "unconfirmed", actions: [], ...pending };
      }
      return requests.length === 1
        ? { status: "unconfirmed", actions: [], ...recent }
        : { status: "available", target: current, actions: ["takeover"], pending };
    },
  });
  await f.waitForCount(openSelector(false), 1);
  f.find(openSelector(false))!.click();
  await f.waitForCount(recoveryButtons, 1);
  f.find(recoveryButtons)!.click();
  await f.waitForCount(recoveryButtons, 2);
  expect(f.panel.textContent).toContain("Resume (run 3): Resume did not start.");
  expect(f.panel.textContent).toContain("Resume (run 2): Couldn’t confirm recovery.");
  f.find(recoveryButtons)!.click();
  await waitForSolid(() => expect(requests).toHaveLength(4));
  const read = requests[0];
  expect(requests).toEqual([read, { ...read, ...recent }, read, { ...read, ...pending }]);
});

it("does not offer an action for a successor ahead of the selected roster", async () => {
  const selected = { ...finishedChild("selected", "failed"), lastRunId: "old-run" };
  const recovery = vi.fn(() => ({
    status: "available",
    actions: ["retry"],
    target: recoveryTarget,
  }));
  const f = mountRows(() => [selected], false, { recovery });
  await f.waitForCount(openSelector(false), 1);
  f.find(openSelector(false))!.click();
  await f.waitForCount(".chat-subagents__recovery [role=status]", 1);
  expect(recovery).toHaveBeenCalledWith(
    expect.objectContaining({ action: "inspect", lastRunId: "old-run" }),
  );
  expect(f.find(recoveryButtons)).toBeNull();
});

it.each(["paused", "finished"])(
  "keeps the original receipt check when the successor is %s",
  async (state) => {
    const first = { ...waitingChild("selected"), lastRunId: recoveryTarget.runId };
    const later = { ...recoveryTarget, runId: "run-four", generation: 4, createdAt: 456 };
    let selected: GatewaySessionRow = first;
    const held = createDeferred<unknown>();
    onTestFinished(() => held.resolve({ status: "unconfirmed", actions: [] }));
    const requests: Record<string, unknown>[] = [];
    let confirmed = false;
    const f = mountRows(() => [selected], false, {
      recovery: (request) => {
        requests.push(request);
        if (request.action === "resume") {
          return held.promise;
        }
        if (request.operation) {
          return {
            status: "accepted",
            actions: [],
            operation: "resume",
            target: confirmed ? recoveryTarget : { ...recoveryTarget, taskRunId: "another-task" },
          };
        }
        if (selected === first) {
          return { status: "available", actions: ["resume"], target: recoveryTarget };
        }
        return state === "paused"
          ? { status: "available", actions: ["takeover"], target: later }
          : { status: "inspect-only", actions: [] };
      },
    });
    await f.waitForCount(openSelector(false), 1);
    f.find(openSelector(false))!.click();
    await f.waitForCount(recoveryButtons, 1);
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(f.find(recoveryButtons)?.disabled).toBe(true));
    selected = {
      ...(state === "paused" ? waitingChild("selected") : finishedChild("selected")),
      lastRunId: later.runId,
      updatedAt: 2,
    };
    f.connection.publish({ phase: "reconnecting" });
    f.connection.publish({ phase: "connected" });
    const buttons = () => Array.from(f.panel.querySelectorAll<HTMLButtonElement>(recoveryButtons));
    const controls = state === "paused" ? ["Parent takeover"] : [];
    await waitForSolid(() =>
      expect(buttons().map((b) => b.textContent)).toEqual(["Check again", ...controls]),
    );
    held.resolve({ status: "accepted", operation: "resume", target: recoveryTarget, actions: [] });
    await nextFrame();
    expect(f.panel.textContent).toContain("wasn’t repeated");
    confirmed = true;
    buttons()[0]!.click();
    await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
    expect(buttons().map((b) => b.textContent)).toEqual(controls);
    const inspect = {
      key: first.key,
      parentKey,
      sessionId: first.sessionId,
      agentId: "worker",
      action: "inspect",
      lastRunId: recoveryTarget.runId,
    };
    const lookup = { ...inspect, operation: "resume", target: recoveryTarget };
    expect(requests.filter((req) => !req.operation)).toEqual([
      inspect,
      { ...inspect, action: "resume", target: recoveryTarget },
      { ...inspect, lastRunId: later.runId },
    ]);
    expect(requests.filter((req) => req.operation)).toEqual([lookup, lookup]);
  },
);

it.each(["settling failure", "changed inspection"])(
  "rechecks a %s without a roster change or a second command",
  async (state) => {
    const selected = { ...finishedChild("selected", "failed"), lastRunId: recoveryTarget.runId };
    const recheck = createDeferred<unknown>();
    onTestFinished(() => recheck.resolve({ status: "inspect-only", actions: [] }));
    const reason =
      state === "settling failure" ? "The helper is still finishing its previous run." : undefined;
    const message = reason ?? "Couldn’t confirm recovery. The request wasn’t repeated.";
    const recovery = vi
      .fn()
      .mockResolvedValueOnce({ status: "unconfirmed", actions: [], reason })
      .mockImplementationOnce(() => recheck.promise)
      .mockResolvedValue({
        status: "accepted",
        actions: [],
        target: recoveryTarget,
        operation: "retry",
      });
    const f = mountRows(() => [selected], false, { recovery });
    await f.waitForCount(openSelector(false), 1);
    f.find(openSelector(false))!.click();
    await waitForSolid(() => expect(f.panel.textContent).toContain(message));
    const button = f.find(recoveryButtons);
    expect(button?.textContent).toBe("Check again");
    if (reason) {
      expect(f.panel.textContent).not.toContain("wasn’t repeated");
    }
    button!.click();
    button!.click();
    recheck.resolve({ status: "available", actions: ["retry"], target: recoveryTarget });
    await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Retry"));
    expect(f.panel.textContent).not.toContain(message);
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
    const read = {
      key: selected.key,
      parentKey,
      agentId: "worker",
      sessionId: selected.sessionId,
      action: "inspect",
      lastRunId: recoveryTarget.runId,
    };
    expect(recovery.mock.calls).toEqual([
      [read],
      [read],
      [{ ...read, action: "retry", target: recoveryTarget }],
    ]);
  },
);

const waitingChild = (id: string): GatewaySessionRow => ({
  ...child(id),
  status: undefined,
  hasActiveRun: false,
  activeRunIds: [],
  subagentRunState: "paused",
  yieldWaitReasons: ["message"],
});

it.each(["reply first", "inspection first", "retry inspection", "reselect"])(
  "inspects a later pause while Resume is pending on the same connection (%s)",
  async (order) => {
    let selected = waitingChild("selected");
    const reply = createDeferred<unknown>();
    const inspection = createDeferred<unknown>();
    onTestFinished(() => {
      reply.resolve({ status: "unconfirmed", actions: [] });
      inspection.resolve({ status: "inspect-only", actions: [] });
    });
    const later = { ...recoveryTarget, runId: "run-three", generation: 3, createdAt: 456 };
    const calls: Record<string, unknown>[] = [];
    const f = mountRows(() => [selected], false, {
      recovery: (request) => {
        calls.push(request);
        if (request.action === "resume") {
          return reply.promise;
        }
        if (request.action === "takeover") {
          return { status: "accepted", operation: "takeover", target: later, actions: [] };
        }
        if (request.operation) {
          return { status: "unconfirmed", actions: [] };
        }
        if (order === "retry inspection" && calls.length === 3) {
          throw gatewayRequestError("UNAVAILABLE", "Still starting", { retryable: true });
        }
        return calls.length === 1
          ? { status: "available", actions: ["resume"], target: recoveryTarget }
          : inspection.promise;
      },
    });
    await f.waitForCount(openSelector(false), 1);
    f.find(openSelector(false))!.click();
    await f.waitForCount(recoveryButtons, 1);
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(f.find(recoveryButtons)?.disabled).toBe(true));
    selected = { ...selected, updatedAt: 2, endedAt: 2 };
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey, 100),
      subagentView: "working",
      force: true,
    });
    await waitForSolid(() =>
      expect(calls.filter((r) => r.action === "inspect" && !r.target)).toHaveLength(2),
    );
    if (order === "retry inspection") {
      await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Check again"));
      f.find(recoveryButtons)!.click();
      await waitForSolid(() => expect(calls).toHaveLength(4));
    }
    const finish = () =>
      reply.resolve({
        status: "accepted",
        operation: "resume",
        target: recoveryTarget,
        actions: [],
      });
    if (order === "reply first") {
      finish();
      await nextFrame();
    }
    inspection.resolve({ status: "available", actions: ["takeover"], target: later });
    await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Parent takeover"));
    if (order === "reselect") {
      f.panel.querySelector("openclaw-chat-pane")!.subagentReader?.onBack();
      await f.waitForCount(openSelector(false), 1);
      f.find(openSelector(false))!.click();
      await waitForSolid(() =>
        expect(f.find(recoveryButtons)?.textContent).toBe("Parent takeover"),
      );
    }
    if (order !== "reply first") {
      finish();
      await nextFrame();
    }
    const button = f.find(recoveryButtons)!;
    expect(button.textContent).toBe("Parent takeover");
    button.click();
    button.click();
    await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
    expect(calls.filter((r) => r.action !== "inspect")).toEqual([
      { ...calls[0], action: "resume", target: recoveryTarget },
      { ...calls[0], action: "takeover", target: later },
    ]);
  },
);

it.each([
  gatewayRequestError("INVALID_REQUEST", "unknown method: sessions.subagentRecovery"),
  gatewayRequestError("FORBIDDEN", "missing scope: operator.admin", {
    details: {
      code: "MISSING_SCOPE",
      missingScope: "operator.admin",
      requiredScopes: ["operator.admin"],
    },
  }),
])("keeps the transcript readable without retrying unsupported recovery: %s", async (error) => {
  const selected = waitingChild("selected");
  const recovery = vi.fn(() => {
    throw error;
  });
  const f = mountRows(() => [selected], false, { recovery });
  await f.waitForCount(openSelector(false), 1);
  f.find(openSelector(false))!.click();
  await waitForSolid(() =>
    expect(f.panel.textContent).toContain("This Gateway does not support this session action."),
  );
  expect(f.panel.querySelector("openclaw-chat-pane")?.sessionKey).toBe(selected.key);
  expect(recovery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: "inspect" }));
  expect(f.find(recoveryButtons)).toBeNull();
});

it("keeps the uncertainty notice without a dead receipt check on an unsupported Gateway", async () => {
  let unsupported = false;
  const f = mountRows(() => [waitingChild("selected")], false, {
    recovery: (request) => {
      if (unsupported) {
        throw gatewayRequestError("INVALID_REQUEST", "unknown method: sessions.subagentRecovery");
      }
      return request.target
        ? { status: "unconfirmed", actions: [] }
        : { status: "available", actions: ["resume"], target: recoveryTarget };
    },
  });
  await f.waitForCount(openSelector(false), 1);
  f.find(openSelector(false))!.click();
  await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Resume"));
  f.find(recoveryButtons)!.click();
  await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Check again"));
  unsupported = true;
  f.connection.publish({ phase: "reconnecting" });
  f.connection.publish({ phase: "connected" });
  await waitForSolid(() =>
    expect(f.panel.textContent).toContain("This Gateway does not support this session action."),
  );
  expect(f.panel.textContent).toContain("wasn’t repeated");
  expect(f.find(recoveryButtons)).toBeNull();
});

it("lets the user check again after a transient recovery inspection failure", async () => {
  const recovery = vi
    .fn()
    .mockRejectedValueOnce(gatewayRequestError("UNAVAILABLE", "Starting up", { retryable: true }))
    .mockResolvedValue({ status: "available", actions: ["resume"], target: recoveryTarget });
  const f = mountRows(() => [waitingChild("selected")], false, { recovery });
  await f.waitForCount(openSelector(false), 1);
  f.find(openSelector(false))!.click();
  await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Check again"));
  f.find(recoveryButtons)!.click();
  await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Resume"));
  expect(recovery.mock.calls).toEqual([
    [expect.objectContaining({ action: "inspect" })],
    [expect.objectContaining({ action: "inspect" })],
  ]);
});

it.each(["account", "session", "lifecycle"])(
  "drops the old receipt on a change of %s",
  async (change) => {
    let row = { ...waitingChild("selected"), lifecycleRevision: "first" };
    const calls: Record<string, unknown>[] = [];
    const f = mountRows(() => [row], false, {
      recovery: (request) => {
        calls.push(request);
        if (calls.length === 1) {
          return { status: "available", actions: ["resume"], target: recoveryTarget };
        }
        if (request.action === "resume") {
          return { status: "accepted", actions: [], target: recoveryTarget, operation: "takeover" };
        }
        return { status: "inspect-only", actions: [] };
      },
    });
    await f.waitForCount(openSelector(false), 1);
    f.find(openSelector(false))!.click();
    await f.waitForCount(recoveryButtons, 1);
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(f.panel.textContent).toContain("wasn’t repeated"));
    expect(calls[2]).toEqual({ ...calls[0], target: recoveryTarget, operation: "resume" });
    f.connection.publish({ phase: "reconnecting" });
    if (change === "session") {
      row = { ...row, sessionId: "new-child" };
    } else if (change === "lifecycle") {
      row = { ...row, lifecycleRevision: "replacement" };
    } else {
      vi.spyOn(f.connection.gateway.snapshot.client!, "recoveryScope", "get").mockReturnValue(
        "other-account",
      );
    }
    f.connection.publish({ phase: "connected" });
    await waitForSolid(() => expect(calls).toHaveLength(4));
    await nextFrame();
    expect(calls.slice(3)).toEqual([{ ...calls[0], sessionId: row.sessionId }]);
    expect(f.panel.querySelector(".chat-subagents__recovery")).toBeNull();
  },
);

it.each([
  "status first",
  "availability first",
  "in progress first",
  "in progress last",
  "pending receipt first",
  "pending receipt last",
  "ineligible first",
  "ineligible last",
])("keeps same-run eligibility accurate after the exact Resume rejection (%s)", async (order) => {
  let row = waitingChild("selected");
  const inProgress = order.startsWith("in progress");
  const pendingReceipt = order.startsWith("pending receipt");
  const ineligible = order.startsWith("ineligible");
  const retry = { status: "available", target: recoveryTarget, actions: ["retry"] };
  const rejected = createDeferred<unknown>();
  const availability = createDeferred<unknown>();
  onTestFinished(() => {
    rejected.resolve({ status: "unconfirmed", actions: [] });
    availability.resolve({ status: "inspect-only", actions: [] });
  });
  const calls: Record<string, unknown>[] = [];
  const f = mountRows(() => [row], false, {
    recovery: (request) => {
      calls.push(request);
      if (calls.length === 1) {
        return { status: "available", actions: ["resume"], target: recoveryTarget };
      }
      if (request.action === "retry") {
        return { status: "accepted", actions: [], target: recoveryTarget, operation: "retry" };
      }
      if (!row.endedAt) {
        return { status: "unconfirmed", actions: [] };
      }
      if (!request.operation && calls.length === 6) {
        return retry;
      }
      return request.operation ? rejected.promise : availability.promise;
    },
  });
  await f.waitForCount(openSelector(false), 1);
  f.find(openSelector(false))!.click();
  await f.waitForCount(recoveryButtons, 1);
  f.find(recoveryButtons)!.click();
  await waitForSolid(() => expect(calls).toHaveLength(3));
  row = { ...row, endedAt: 2, updatedAt: 2 };
  f.connection.publish({ phase: "reconnecting" });
  f.connection.publish({ phase: "connected" });
  await waitForSolid(() => expect(calls).toHaveLength(5));
  const decline = () =>
    rejected.resolve({
      status: "rejected",
      operation: "resume",
      target: recoveryTarget,
      actions: [],
      reason: "Resume did not start.",
    });
  const offer = () => {
    if (pendingReceipt) {
      availability.resolve({
        status: "unconfirmed",
        operation: "resume",
        target: recoveryTarget,
        actions: [],
      });
    } else if (ineligible || inProgress) {
      availability.resolve({
        status: "inspect-only",
        actions: [],
        ...(inProgress
          ? { reason: "A recovery request is unconfirmed. Inspect the task before continuing." }
          : {}),
      });
    } else {
      availability.resolve(retry);
    }
  };
  if (order !== "status first" && order.endsWith("first")) {
    offer();
    await nextFrame();
    expect(f.find(recoveryButtons)?.textContent).toBe("Check again");
    expect(f.panel.textContent).not.toContain("Retry");
    decline();
  } else {
    decline();
    await nextFrame();
    offer();
  }
  if (ineligible) {
    await waitForSolid(() => expect(f.panel.textContent).toContain("Resume did not start."));
    await nextFrame();
    expect(f.find(recoveryButtons)).toBeNull();
    expect(calls).toHaveLength(5);
    return;
  }
  await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Retry"));
  expect(f.panel.textContent).toContain("Resume did not start.");
  expect(f.panel.textContent).not.toContain("is unconfirmed");
  f.find(recoveryButtons)!.click();
  await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
  const read = calls[0];
  const check = { ...read, operation: "resume", target: recoveryTarget };
  expect(calls).toEqual([
    read,
    { ...read, action: "resume", target: recoveryTarget },
    check,
    check,
    read,
    ...(inProgress || pendingReceipt ? [read] : []),
    { ...read, action: "retry", target: recoveryTarget },
  ]);
});

it.each(["switch child", "older rejected first", "older rejected last", "older unconfirmed"])(
  "checks each outstanding operation once (%s)",
  async (order) => {
    const first = waitingChild("selected");
    let selected = first;
    const other = waitingChild("other");
    const second = { ...recoveryTarget, runId: "later", generation: 3, createdAt: 456 };
    const a = createDeferred<unknown>();
    const b = createDeferred<unknown>();
    onTestFinished(() => {
      a.resolve({ status: "unconfirmed", actions: [] });
      b.resolve({ status: "unconfirmed", actions: [] });
    });
    let confirm = false;
    const calls: Record<string, unknown>[] = [];
    const f = mountRows(() => [selected, other], false, {
      recovery: (request) => {
        calls.push(request);
        if (request.key === other.key) {
          return { status: "inspect-only", actions: [] };
        }
        if (request.operation && confirm) {
          return request.operation === "resume" ? a.promise : b.promise;
        }
        if (request.target) {
          return { status: "unconfirmed", actions: [] };
        }
        return selected === first
          ? { status: "available", actions: ["resume"], target: recoveryTarget }
          : { status: "available", actions: ["takeover"], target: second };
      },
    });
    const select = async (key: string) => {
      await f.waitForCount(openSelector(false), 2);
      f.find('[data-session-key="' + key + '"] ' + openSelector(false))!.click();
    };
    await select(selected.key);
    await f.waitForCount(recoveryButtons, 1);
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(calls).toHaveLength(3));
    selected = { ...first, endedAt: 2, updatedAt: 2 };
    await f.sessions.refreshList({
      ...childSessionListQuery(parentKey, 100),
      subagentView: "working",
      force: true,
    });
    await f.waitForCount(recoveryButtons, 2);
    const takeover = f.panel.querySelectorAll<HTMLButtonElement>(recoveryButtons)[1]!;
    expect(takeover.textContent).toBe("Parent takeover");
    takeover.click();
    takeover.click();
    await waitForSolid(() => expect(calls).toHaveLength(6));
    await f.waitForCount(recoveryButtons, 1);
    expect(f.panel.textContent).toContain("2 recovery requests");
    confirm = true;
    const check = f.find(recoveryButtons)!;
    expect(check.textContent).toBe("Check again");
    check.click();
    check.click();
    await waitForSolid(() => expect(check.disabled).toBe(true));
    const inspect = calls[0];
    const lookupA = { ...inspect, operation: "resume", target: recoveryTarget };
    const lookupB = { ...inspect, operation: "takeover", target: second };
    expect(calls).toEqual([
      inspect,
      { ...inspect, action: "resume", target: recoveryTarget },
      lookupA,
      inspect,
      { ...inspect, action: "takeover", target: second },
      lookupB,
      lookupA,
      lookupB,
    ]);
    const rejectResume = () =>
      a.resolve({
        status: "rejected",
        actions: [],
        operation: "resume",
        target: recoveryTarget,
        reason: "The recovery did not start.",
      });
    const acceptTakeover = () =>
      b.resolve({ status: "accepted", actions: [], operation: "takeover", target: second });
    if (order === "older rejected first") {
      rejectResume();
    } else {
      acceptTakeover();
    }
    await nextFrame();
    expect(f.panel.textContent).toContain("wasn’t repeated");
    if (order !== "older rejected first") {
      expect(f.panel.textContent).toContain("Parent takeover (run 3): Recovery request accepted.");
    }
    expect(f.find(recoveryButtons)?.textContent).toBe("Check again");
    if (order === "older unconfirmed") {
      a.resolve({ status: "unconfirmed", actions: [] });
      await waitForSolid(() => expect(check.disabled).toBe(false));
      expect(f.panel.textContent).toContain("Parent takeover (run 3): Recovery request accepted.");
      expect(f.panel.textContent).toContain("Resume (run 2): Couldn’t confirm recovery.");
      expect(calls).toHaveLength(8);
      return;
    }
    if (order !== "switch child") {
      if (order === "older rejected first") {
        acceptTakeover();
      } else {
        rejectResume();
      }
      await waitForSolid(() => expect(f.find(recoveryButtons)).toBeNull());
      expect(f.panel.textContent).toContain("Resume (run 2): The recovery did not start.");
      expect(f.panel.textContent).toContain("Parent takeover (run 3): Recovery request accepted.");
      expect(calls).toHaveLength(8);
      return;
    }
    f.panel.querySelector("openclaw-chat-pane")!.subagentReader?.onBack();
    await select(other.key);
    await waitForSolid(() => expect(calls.at(-1)?.key).toBe(other.key));
    a.resolve({ status: "accepted", actions: [], operation: "resume", target: recoveryTarget });
    await nextFrame();
    expect(f.panel.querySelector(".chat-subagents__recovery")).toBeNull();
    expect(calls.slice(8)).toEqual([{ ...inspect, key: other.key, sessionId: other.sessionId }]);
  },
);

it.each(["failed", "conflicting", "delayed", "accepted", "refused", "both failed"])(
  "checks the next message wait without a roster run ID (reconnect: %s)",
  async (receipt) => {
    const selected = waitingChild("selected");
    const delayed = createDeferred<unknown>();
    onTestFinished(() => delayed.resolve({ status: "unconfirmed", actions: [] }));
    const later = { ...recoveryTarget, runId: "run-four", generation: 4, createdAt: 456 };
    let current = recoveryTarget;
    let confirm = false;
    let failCurrent = receipt === "accepted" || receipt === "refused" || receipt === "both failed";
    const refusal = "Ask a Gateway admin to restore access.";
    const requests: Record<string, unknown>[] = [];
    const f = mountRows(() => [selected], false, {
      recovery: (request) => {
        requests.push(request);
        if (request.action === "resume") {
          throw new Error("Connection lost");
        }
        if (request.action === "takeover") {
          return { status: "accepted", operation: "takeover", target: later, actions: [] };
        }
        if (request.target) {
          if (current === recoveryTarget) {
            return { status: "unconfirmed", actions: [] };
          }
          if (receipt === "both failed" && failCurrent) {
            return delayed.promise;
          }
          if (confirm || receipt === "both failed") {
            return { status: "accepted", operation: "resume", target: recoveryTarget, actions: [] };
          }
          if (receipt === "failed") {
            throw new Error("Receipt unavailable");
          }
          if (receipt === "accepted" || receipt === "refused") {
            return { status: "accepted", operation: "resume", target: recoveryTarget, actions: [] };
          }
          return receipt === "delayed"
            ? delayed.promise
            : { status: "accepted", operation: "takeover", target: recoveryTarget, actions: [] };
        }
        if (current === later && failCurrent) {
          if (receipt !== "accepted") {
            return { status: "rejected", actions: [], reason: refusal };
          }
          throw new Error("Checkpoint unavailable");
        }
        return { status: "available", actions: ["resume", "takeover"], target: current };
      },
    });
    await f.waitForCount(openSelector(false), 1);
    f.find(openSelector(false))!.click();
    await f.waitForCount(recoveryButtons, 2);
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Check again"));
    await f.waitForCount(recoveryButtons, 1);
    current = later;
    f.connection.publish({ phase: "reconnecting" });
    f.connection.publish({ phase: "connected" });
    if (failCurrent) {
      const message = receipt === "accepted" ? "Checkpoint unavailable" : refusal;
      await waitForSolid(() => expect(f.panel.textContent).toContain(message));
      if (receipt === "both failed") {
        delayed.reject(new Error("Receipt unavailable"));
        await nextFrame();
        expect(f.panel.textContent).toContain(refusal);
      } else {
        await waitForSolid(() =>
          expect(f.panel.textContent).toContain("Recovery request accepted"),
        );
      }
      expect(f.find(recoveryButtons)?.textContent).toBe("Check again");
      failCurrent = false;
      f.find(recoveryButtons)!.click();
    }
    const outstanding = receipt === "failed" || receipt === "conflicting" || receipt === "delayed";
    if (outstanding) {
      await f.waitForCount(recoveryButtons, 3);
      expect(f.find(recoveryButtons)?.textContent).toBe("Check again");
      expect(f.panel.textContent).toContain("wasn’t repeated");
      const before = requests.length;
      if (receipt === "delayed") {
        expect(f.find(recoveryButtons)?.disabled).toBe(true);
        delayed.resolve({
          status: "accepted",
          operation: "resume",
          target: recoveryTarget,
          actions: [],
        });
      } else {
        if (receipt === "failed") {
          expect(f.panel.textContent).toContain("Receipt unavailable");
        }
        confirm = true;
        f.find(recoveryButtons)!.click();
      }
      await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
      expect(requests.slice(before)).toEqual(
        receipt === "delayed"
          ? []
          : [{ ...requests[0], operation: "resume", target: recoveryTarget }],
      );
    }
    await f.waitForCount(recoveryButtons, 2);
    expect(f.panel.textContent).not.toContain("wasn’t repeated");
    expect(f.panel.querySelector(".chat-subagents__recovery [role=alert]")).toBeNull();
    const buttons = f.panel.querySelectorAll<HTMLButtonElement>(recoveryButtons);
    expect(Array.from(buttons, (button) => button.textContent)).toEqual([
      "Resume",
      "Parent takeover",
    ]);
    buttons[1]!.click();
    buttons[1]!.click();
    await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
    const inspect = {
      action: "inspect",
      key: selected.key,
      agentId: "worker",
      sessionId: selected.sessionId,
      parentKey,
    };
    expect(requests.filter((request) => request.action !== "inspect")).toEqual([
      { ...inspect, action: "resume", target: recoveryTarget },
      { ...inspect, action: "takeover", target: later },
    ]);
    const lookup = { ...inspect, operation: "resume", target: recoveryTarget };
    expect(requests.filter((request) => request.operation)).toEqual(
      ["both failed", "failed", "conflicting"].includes(receipt)
        ? [lookup, lookup, lookup]
        : [lookup, lookup],
    );
  },
);

it.each(["listed", "off-page"])(
  "uses the selected helper's supplying parent for takeover and reconnect (%s)",
  async (placement) => {
    const coordinator = { ...child("coordinator"), childOwnerSessionKeys: [parentKey] };
    const helper = {
      ...waitingChild("reviewer"),
      spawnedBy: coordinator.key,
      childOwnerSessionKeys: [coordinator.key],
    };
    coordinator.childSessions = [helper.key];
    let reconnected = false;
    const requests: Record<string, unknown>[] = [];
    const f = mountRows(
      (params) => (params?.spawnedBy === parentKey ? [coordinator] : [helper]),
      false,
      {
        list: ({ subagentView }) =>
          reconnected && placement === "off-page"
            ? subagentView === "finished"
              ? page([finishedChild("other")], { hasMore: true, nextOffset: 1, totalCount: 20 })
              : page([])
            : undefined,
        describe: (key) => ({
          session: key === helper.key ? helper : key === coordinator.key ? coordinator : null,
        }),
        recovery: (request) => {
          requests.push(request);
          if (request.key === coordinator.key || request.parentKey !== coordinator.key) {
            return { status: "inspect-only", actions: [] };
          }
          if (request.action === "takeover") {
            throw new Error("Connection lost");
          }
          if (request.operation === "takeover") {
            return reconnected
              ? { status: "accepted", operation: "takeover", target: recoveryTarget, actions: [] }
              : { status: "unconfirmed", actions: [] };
          }
          return { status: "available", actions: ["takeover"], target: recoveryTarget };
        },
      },
    );
    const select = async (key: string) => {
      await f.waitForCount(openSelector(false), 2);
      f.find('[data-session-key="' + key + '"] ' + openSelector(false))!.click();
    };
    await select(coordinator.key);
    await waitForSolid(() =>
      expect(requests[0]).toMatchObject({ key: coordinator.key, parentKey }),
    );
    f.panel.querySelector("openclaw-chat-pane")!.subagentReader?.onBack();
    await select(helper.key);
    await waitForSolid(() =>
      expect(requests.at(-1)).toMatchObject({ key: helper.key, parentKey: coordinator.key }),
    );
    await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Parent takeover"));
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Check again"));
    reconnected = true;
    f.connection.publish({ phase: "reconnecting" });
    f.connection.publish({ phase: "connected" });
    await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
    expect(
      requests
        .slice(1)
        .every((request) => request.key === helper.key && request.parentKey === coordinator.key),
    ).toBe(true);
    expect(requests.filter((request) => request.action === "takeover")).toEqual([
      { ...requests[1], action: "takeover", target: recoveryTarget },
    ]);
    const check = { ...requests[1], operation: "takeover", target: recoveryTarget };
    expect(requests.filter((request) => request.operation)).toEqual([check, check]);
  },
);

it("reconciles an off-page helper under the original global parent across agents", async () => {
  const helper = {
    ...waitingChild("reviewer"),
    spawnedBy: "global",
    parentSessionKey: "global",
    childOwnerSessionKeys: ["global"],
  };
  const done = {
    ...finishedChild("reviewer"),
    spawnedBy: "global",
    parentSessionKey: "global",
    childOwnerSessionKeys: ["global"],
  };
  let reconnected = false;
  const requests: Record<string, unknown>[] = [];
  const f = mountRows(
    (query) =>
      query?.spawnedBy === "global" && query.subagentRequesterAgentId === "research"
        ? [helper]
        : [],
    false,
    {
      list: ({ subagentView, search, subagentRequesterAgentId }) =>
        search === helper.key && subagentRequesterAgentId === "research"
          ? page([done])
          : reconnected
            ? subagentView === "finished"
              ? page([finishedChild("other")], { hasMore: true, nextOffset: 1, totalCount: 20 })
              : page([])
            : undefined,
      describe: (key) => ({ session: key === helper.key ? done : null }),
      recovery: (request) => {
        requests.push(request);
        if (request.action === "resume") {
          throw new Error("Connection lost");
        }
        if (request.operation) {
          return reconnected
            ? { status: "accepted", operation: "resume", target: recoveryTarget, actions: [] }
            : { status: "unconfirmed", actions: [] };
        }
        return reconnected
          ? { status: "inspect-only", actions: [] }
          : { status: "available", actions: ["resume"], target: recoveryTarget };
      },
    },
  );
  f.panel.sessionKey = "global";
  f.panel.agentId = "research";
  await f.waitForCount(openSelector(false), 1);
  f.find(openSelector(false))!.click();
  await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Resume"));
  f.find(recoveryButtons)!.click();
  await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Check again"));
  reconnected = true;
  f.connection.publish({ phase: "reconnecting" });
  f.connection.publish({ phase: "connected" });
  await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
  expect(requests[0]).toMatchObject({ key: helper.key, agentId: "worker", parentKey: "global" });
  expect(f.panel.querySelector("openclaw-chat-pane")?.subagentReader).toMatchObject({
    globalParentAgentId: "research",
  });
  const check = { ...requests[0], operation: "resume", target: recoveryTarget };
  expect(requests.filter((request) => request.operation)).toEqual([check, check]);
  expect(requests.filter((request) => request.action !== "inspect")).toEqual([
    { ...requests[0], action: "resume", target: recoveryTarget },
  ]);
  expect(f.request).not.toHaveBeenCalledWith(
    "sessions.describe",
    expect.objectContaining({ key: "global", agentId: "worker" }),
  );
});

it.each(["research", "worker"])(
  "verifies an off-page helper from the %s global roster before offering actions",
  async (agentId) => {
    const helper = {
      ...finishedChild("reviewer"),
      spawnedBy: "global",
      childOwnerSessionKeys: ["global"],
      lifecycleRevision: "first",
    };
    const recovery = vi.fn(() => ({
      status: "available",
      actions: ["takeover"],
      target: recoveryTarget,
    }));
    const described = createDeferred();
    const f = mountRows(() => [helper], false, {
      list: (query) =>
        query.search === helper.key
          ? page(query.subagentRequesterAgentId === "research" ? [helper] : [])
          : page([], { hasMore: true, nextOffset: 1, totalCount: 2 }),
      describe: (key) => {
        if (key === helper.key) {
          described.resolve();
        }
        return { session: key === helper.key ? helper : null };
      },
      recovery,
    });
    f.panel.sessionKey = "global";
    f.panel.agentId = agentId;
    f.panel.showRequest = () => helper.key;
    await described.promise;
    await nextFrame();
    if (agentId === "research") {
      await waitForSolid(() =>
        expect(f.find(recoveryButtons)?.textContent).toBe("Parent takeover"),
      );
      expect(recovery).toHaveBeenCalledWith(
        expect.objectContaining({ key: helper.key, parentKey: "global", agentId: "worker" }),
      );
    } else {
      expect(recovery).not.toHaveBeenCalled();
      expect(f.find(recoveryButtons)).toBeNull();
    }
    expect(f.request).toHaveBeenCalledWith(
      "sessions.list",
      expect.objectContaining({
        spawnedBy: "global",
        subagentRequesterAgentId: agentId,
        search: helper.key,
        subagentView: "finished",
      }),
    );
  },
);

it.each(["complete roster", "parent event"])(
  "drops a verified off-page global helper on exclusion by a %s",
  async (change) => {
    const helper = {
      ...waitingChild("delegated"),
      spawnedBy: "global",
      childOwnerSessionKeys: ["global"],
      lifecycleRevision: "first",
    };
    const visible = {
      ...waitingChild("visible"),
      label: "Visible helper",
      spawnedBy: "global",
      childOwnerSessionKeys: ["global"],
    };
    let complete = false;
    const recovery = vi.fn(() => ({
      status: "available",
      actions: ["resume"],
      target: recoveryTarget,
    }));
    const f = mountRows(() => [helper], false, {
      list: ({ subagentView, search }) =>
        search === helper.key
          ? page(complete ? [] : [helper])
          : subagentView === "working"
            ? page(
                [visible],
                complete ? { totalCount: 1 } : { hasMore: true, nextOffset: 1, totalCount: 2 },
              )
            : page([]),
      describe: (key) => ({ session: key === helper.key ? helper : null }),
      recovery,
    });
    f.panel.sessionKey = "global";
    f.panel.agentId = "research";
    f.panel.showRequest = () => helper.key;
    await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Resume"));
    complete = true;
    if (change === "parent event") {
      f.connection.publishEvent("sessions.changed", {
        sessionKey: "global",
        agentId: "research",
        reason: "patch",
        ts: Date.now(),
      });
    } else {
      for (const subagentView of ["working", "finished"] as const) {
        await f.sessions.refreshList({
          ...childSessionListQuery("global", subagentView === "finished" ? 10 : 100),
          subagentView,
          subagentRequesterAgentId: "research",
          force: true,
        });
      }
    }
    await waitForSolid(() => {
      expect(f.find(recoveryButtons)).toBeNull();
      expect(f.find(openSelector(false))?.textContent).toContain(visible.label);
    });
    expect(recovery).toHaveBeenCalledTimes(1);
  },
);

it("does not use unverified ancestry for an off-page recovery", async () => {
  const coordinator = child("coordinator");
  const helper = { ...waitingChild("reviewer"), childOwnerSessionKeys: [coordinator.key] };
  const recovery = vi.fn(() => ({
    status: "available",
    actions: ["resume"],
    target: recoveryTarget,
  }));
  const described = createDeferred();
  const f = mountRows(() => [helper], false, {
    list: () => page([], { hasMore: true, nextOffset: 1, totalCount: 2 }),
    describe: (key) => {
      if (key === coordinator.key) {
        described.resolve();
        return { session: coordinator };
      }
      return { session: key === helper.key ? helper : null };
    },
    recovery,
  });
  f.panel.showRequest = () => helper.key;
  await described.promise;
  await nextFrame();
  expect(f.panel.querySelector("openclaw-chat-pane")?.sessionKey).toBe(helper.key);
  expect(recovery).not.toHaveBeenCalled();
});

it("keeps the original action and target through failed rechecks and conflicting receipts", async () => {
  const selected = finishedChild("selected", "failed");
  const requests: Record<string, unknown>[] = [];
  const f = mountRows(() => [selected], false, {
    recovery: (request) => {
      requests.push(request);
      switch (requests.length) {
        case 1:
          return { status: "available", actions: ["resume", "takeover"], target: recoveryTarget };
        case 2:
        case 3:
          throw new Error("Connection lost");
        case 4:
          return { status: "accepted", operation: "takeover", target: recoveryTarget, actions: [] };
        default:
          return { status: "accepted", operation: "resume", target: recoveryTarget, actions: [] };
      }
    },
  });
  await f.waitForCount(openSelector(false), 1);
  f.find(openSelector(false))!.click();
  await f.waitForCount(recoveryButtons, 2);
  f.find(recoveryButtons)!.click();
  await waitForSolid(() => expect(f.panel.textContent).toContain("Connection lost"));
  f.find(recoveryButtons)!.click();
  await waitForSolid(() => expect(f.panel.textContent).not.toContain("Connection lost"));
  await waitForSolid(() => expect(f.find(recoveryButtons)?.disabled).toBe(false));
  expect(f.find(recoveryButtons)?.textContent).toBe("Check again");
  expect(f.panel.textContent).toContain("wasn’t repeated");
  f.find(recoveryButtons)!.click();
  await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
  const inspect = { ...requests[0], target: recoveryTarget, operation: "resume" };
  expect(requests.slice(2)).toEqual([inspect, inspect, inspect]);
});

it.each(["roster", "hidden", "reopened", "reconnected"])(
  "settles the original recovery on its own connection when the panel is %s",
  async (state) => {
    const selected = finishedChild("selected", "failed");
    const reply = createDeferred<unknown>();
    onTestFinished(() => reply.resolve({ status: "rejected", actions: [] }));
    const calls: Record<string, unknown>[] = [];
    const f = mountRows(() => [selected], false, {
      recovery: (request) => {
        calls.push(request);
        if (request.action !== "inspect") {
          return reply.promise;
        }
        return request.target
          ? { status: "unconfirmed", actions: [] }
          : { status: "available", actions: ["resume"], target: recoveryTarget };
      },
    });
    await f.waitForCount(openSelector(false), 1);
    f.find(openSelector(false))!.click();
    await f.waitForCount(recoveryButtons, 1);
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(f.find(recoveryButtons)?.disabled).toBe(true));
    if (state === "roster") {
      f.panel.querySelector("openclaw-chat-pane")!.subagentReader?.onBack();
    } else {
      f.panel.presented = false;
    }
    await f.waitForCount(recoveryButtons, 0);
    if (state === "reconnected") {
      f.connection.publish({ phase: "reconnecting" });
      f.connection.publish({ phase: "connected" });
    }
    if (state === "reopened" || state === "reconnected") {
      f.panel.presented = true;
      await f.waitForCount(recoveryButtons, 1);
      expect(f.find(recoveryButtons)?.disabled).toBe(state === "reopened");
    }
    reply.resolve({ status: "rejected", actions: [] });
    await nextFrame();
    if (state === "roster") {
      f.find(openSelector(false))!.click();
    } else if (state === "hidden") {
      f.panel.presented = true;
    }
    await waitForSolid(() => expect(f.find(recoveryButtons)?.disabled).toBe(false));
    const disconnected = state === "reconnected";
    expect(f.find(recoveryButtons)?.textContent).toBe(disconnected ? "Check again" : "Resume");
    expect(calls).toEqual([
      calls[0],
      { ...calls[0], action: "resume", target: recoveryTarget },
      disconnected ? { ...calls[0], operation: "resume", target: recoveryTarget } : calls[0],
    ]);
  },
);

it.each(["forbidden", "rejected"])(
  "keeps the original receipt check when reconnect inspection is %s",
  async (denial) => {
    const selected = { ...finishedChild("selected", "failed"), lastRunId: recoveryTarget.runId };
    const calls: Record<string, unknown>[] = [];
    const reason = "Ask a Gateway admin to restore write access.";
    let access = "original";
    const f = mountRows(() => [selected], false, {
      recovery: (request) => {
        calls.push(request);
        if (access === "read-only") {
          if (denial === "forbidden") {
            throw gatewayRequestError("FORBIDDEN", reason);
          }
          return { status: "rejected", actions: [], reason };
        }
        if (access === "restored") {
          return { status: "accepted", operation: "retry", target: recoveryTarget, actions: [] };
        }
        return request.action === "retry" || request.operation
          ? { status: "unconfirmed", actions: [] }
          : { status: "available", actions: ["retry"], target: recoveryTarget };
      },
    });
    await f.waitForCount(openSelector(false), 1);
    f.find(openSelector(false))!.click();
    await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Retry"));
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(f.find(recoveryButtons)?.textContent).toBe("Check again"));
    access = "read-only";
    f.connection.publish({ phase: "reconnecting" });
    f.connection.publish({ phase: "connected" });
    await waitForSolid(() => expect(f.panel.textContent).toContain(reason));
    expect(f.panel.textContent).toContain("wasn’t repeated");
    expect(f.find(recoveryButtons)?.textContent).toBe("Check again");
    access = "restored";
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(f.panel.textContent).toContain("Recovery request accepted"));
    expect(f.panel.textContent).not.toContain(reason);
    expect(f.find(recoveryButtons)).toBeNull();
    const check = { ...calls[0], target: recoveryTarget, operation: "retry" };
    expect(calls).toEqual([
      calls[0],
      { ...calls[0], action: "retry", target: recoveryTarget },
      check,
      check,
      check,
    ]);
  },
);

it("settles a matching receipt even when the user leaves before the check completes", async () => {
  const reply = createDeferred<unknown>();
  onTestFinished(() => reply.resolve({ status: "unconfirmed", actions: [] }));
  const calls: Record<string, unknown>[] = [];
  const f = mountRows(() => [finishedChild("selected")], false, {
    recovery: (request) => {
      calls.push(request);
      if (request.action !== "inspect") {
        return { status: "unconfirmed", actions: [] };
      }
      return request.target
        ? reply.promise
        : { status: "available", actions: ["resume"], target: recoveryTarget };
    },
  });
  await f.waitForCount(openSelector(false), 1);
  f.find(openSelector(false))!.click();
  await f.waitForCount(recoveryButtons, 1);
  f.find(recoveryButtons)!.click();
  await waitForSolid(() => expect(calls).toHaveLength(3));
  f.panel.querySelector("openclaw-chat-pane")!.subagentReader?.onBack();
  await f.waitForCount(recoveryButtons, 0);
  reply.resolve({ status: "rejected", operation: "resume", target: recoveryTarget, actions: [] });
  await nextFrame();
  f.find(openSelector(false))!.click();
  await f.waitForCount(recoveryButtons, 1);
  expect(f.find(recoveryButtons)?.textContent).toBe("Resume");
  expect(calls).toEqual([
    calls[0],
    { ...calls[0], action: "resume", target: recoveryTarget },
    { ...calls[0], operation: "resume", target: recoveryTarget },
    calls[0],
  ]);
});

it.each(["resume", "retry"])(
  "preserves the failure and current choices after exhausted %s",
  async (action) => {
    const reason = "The child could not start with the updated model runtime.";
    const calls: Record<string, unknown>[] = [];
    const f = mountRows(() => [finishedChild("selected", "failed")], false, {
      recovery: (request) => {
        calls.push(request);
        if (calls.length === 1) {
          return { status: "available", actions: [action], target: recoveryTarget };
        }
        if (request.action === "resume") {
          throw new Error("Connection lost");
        }
        if (request.action === "retry") {
          return { status: "stale", actions: [], reason };
        }
        if (request.target) {
          return {
            status: "rejected",
            operation: action,
            target: recoveryTarget,
            actions: [],
            reason,
          };
        }
        return action === "resume"
          ? { status: "available", actions: ["retry"], target: recoveryTarget }
          : { status: "inspect-only", actions: [] };
      },
    });
    await f.waitForCount(openSelector(false), 1);
    f.find(openSelector(false))!.click();
    await f.waitForCount(recoveryButtons, 1);
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(calls).toHaveLength(action === "resume" ? 4 : 3));
    await nextFrame();
    expect(f.panel.textContent).toContain(reason);
    expect(f.find(recoveryButtons)?.textContent).toBe(action === "resume" ? "Retry" : undefined);
    expect(calls.at(-1)).toEqual(calls[0]);
    expect(calls.filter((call) => call.action !== "inspect")).toEqual([
      { ...calls[0], action, target: recoveryTarget },
    ]);
  },
);

it.each(["before claim", "after claim"])(
  "shows a definitive refusal once without suggesting an uncertain outcome: %s",
  async (stage) => {
    const reason = "Ask a Gateway admin to restore access.";
    const calls: unknown[] = [];
    const f = mountRows(() => [finishedChild("selected")], false, {
      recovery: ({ action }) => {
        calls.push(action);
        if (calls.length === 1) {
          return { status: "available", actions: ["resume"], target: recoveryTarget };
        }
        const refusal = { status: "rejected", actions: [], reason };
        return action === "resume" && stage === "after claim"
          ? { ...refusal, operation: action, target: recoveryTarget }
          : refusal;
      },
    });
    await f.waitForCount(openSelector(false), 1);
    f.find(openSelector(false))!.click();
    await f.waitForCount(recoveryButtons, 1);
    f.find(recoveryButtons)!.click();
    await waitForSolid(() => expect(f.panel.textContent).toContain(reason));
    await nextFrame();
    expect(calls).toEqual(
      stage === "after claim" ? ["inspect", "resume", "inspect"] : ["inspect", "resume"],
    );
    expect(f.find(".chat-subagents__recovery")?.textContent).toBe(reason);
    expect(f.panel.textContent).not.toContain("wasn’t repeated");
    expect(f.find(recoveryButtons)).toBeNull();
  },
);

it.each([
  { mobile: false, action: "resume", label: "Resume" },
  { mobile: true, action: "retry", label: "Retry" },
  { mobile: false, action: "takeover", label: "Parent takeover" },
])(
  "sends $action once for the inspected run (mobile: $mobile)",
  async ({ mobile, action, label }) => {
    const selected = finishedChild("selected", "failed");
    const rows = [finishedChild("sibling"), selected];
    const result = createDeferred<unknown>();
    onTestFinished(() => result.resolve({ status: "accepted", actions: [] }));
    const recovery = vi.fn((params: Record<string, unknown>) =>
      params.action === "inspect"
        ? { status: "available", actions: [action], target: recoveryTarget }
        : result.promise,
    );
    const f = mountRows(() => rows, mobile, { recovery });
    await f.waitForCount(openSelector(mobile), 2);
    expect(recovery).not.toHaveBeenCalled();
    f.find('[data-session-key="' + selected.key + '"] ' + openSelector(mobile))!.click();
    await f.waitForCount(recoveryButtons, 1);
    const button = f.find(recoveryButtons)!;
    expect(button.textContent).toBe(label);
    button.click();
    button.click();
    await waitForSolid(() => expect(button.disabled).toBe(true));
    const request = {
      key: selected.key,
      agentId: "worker",
      sessionId: "session-selected",
      parentKey,
    };
    expect(recovery.mock.calls).toEqual([
      [{ ...request, action: "inspect" }],
      [{ ...request, action, target: recoveryTarget }],
    ]);
    result.resolve({ status: "accepted", actions: [], operation: action, target: recoveryTarget });
    await f.waitForCount(recoveryButtons, 0);
    expect(f.panel.textContent).toContain("Recovery request accepted");
  },
);

it.each([false, true])(
  "shows each child's model in the %s roster without guessing",
  async (mobile) => {
    const rows = [
      {
        ...child("named"),
        model: "model-a",
        modelProvider: "openai",
        activeModel: "model-a",
        activeModelProvider: "openai",
        modelDisplayName: "Model A",
        runtimeMs: 18_000,
      },
      {
        ...child("fallback"),
        model: "model-b",
        modelProvider: "openai",
        modelDisplayName: "Model B",
        activeModel: "model-c",
      },
      {
        ...finishedChild("done"),
        model: "model-d",
        modelProvider: "google",
      },
      {
        ...child("unknown"),
        activeModel: " ",
        modelDisplayName: " ",
        model: " ",
        runtimeMs: 12_000,
      },
      {
        ...child("rerouted"),
        model: "shared-id",
        modelProvider: "openai",
        modelDisplayName: "First provider's model",
        activeModel: "shared-id",
        activeModelProvider: "anthropic",
      },
    ] satisfies [GatewaySessionRow, ...GatewaySessionRow[]];
    const [named, fallback, done, unknown, rerouted] = rows;
    const f = mountRows(() => rows, mobile);
    await f.waitForCount(openSelector(mobile), rows.length);
    const text = (row: GatewaySessionRow) =>
      f.panel.querySelector('[data-session-key="' + row.key + '"] ' + openSelector(mobile))
        ?.textContent;
    const icon = (row: GatewaySessionRow) =>
      f.panel.querySelector(
        `[data-session-key="${row.key}"] .chat-subagents__model .provider-brand-icon`,
      );
    expect(icon(named)?.getAttribute("data-provider-icon")).toBe("codex");
    expect(icon(done)?.getAttribute("data-provider-icon")).toBe("gemini");
    expect(icon(rerouted)?.getAttribute("data-provider-icon")).toBe("claude");
    expect(icon(fallback)).toBeNull();
    expect(icon(unknown)).toBeNull();
    expect(text(named)).toMatch(/18s.*·.*Model A/);
    expect(text(named)?.includes("Working for")).toBe(!mobile);
    expect(text(unknown)).toMatch(/Working for.*12s/);
    expect(text(fallback)).toContain("model-c");
    expect(text(fallback)).not.toContain("Model B");
    expect(text(done)).toContain("model-d");
    expect(text(unknown)).not.toContain("·");
    expect(text(rerouted)).toContain("shared-id");
    expect(text(rerouted)).not.toContain("First provider's model");
  },
);

function rosterPage(rows: GatewaySessionRow[], offset: number, limit: number) {
  const window = rows.slice(offset, offset + limit);
  const next = offset + window.length;
  return page(window, {
    offset,
    totalCount: rows.length,
    hasMore: next < rows.length,
    nextOffset: next < rows.length ? next : null,
  });
}

it.each([undefined, false, true])(
  "shows working agents before finished history and pages the %s list on demand",
  async (mobile) => {
    const working = child("working");
    const finished = Array.from({ length: 21 }, (_, index) =>
      finishedChild(`finished-${index}`, index < 10 ? "failed" : "done"),
    );
    const preview = createDeferred();
    const secondPage = createDeferred();
    const pages: Array<{ offset: number; limit: number }> = [];
    const f = mountPanel((method, params) => {
      const values = asOptionalRecord(params);
      if (method === "sessions.list" && values?.spawnedBy === parentKey) {
        if (values.subagentView === "working") {
          return page([working]);
        }
        const offset = Number(values.offset ?? 0);
        const limit = Number(values.limit);
        pages.push({ offset, limit });
        const result = rosterPage(finished, offset, limit);
        return offset === 0
          ? preview.promise.then(() => result)
          : offset === 10
            ? secondPage.promise.then(() => result)
            : result;
      }
      if (method === "chat.history") {
        return history(String(values?.sessionKey));
      }
      return {};
    }, mobile);
    onTestFinished(() => {
      preview.resolve();
      secondPage.resolve();
    });
    const selector = openSelector(mobile);
    const more = () => f.find(".chat-subagents__more, .subagents-desktop__more");

    await f.waitForCount(selector, 1);
    expect(
      f.panel.querySelector(selector)?.closest<HTMLElement>("[data-session-key]")?.dataset
        .sessionKey,
    ).toBe(working.key);
    preview.resolve();
    await f.waitForCount(selector, 11);
    expect(f.panel.textContent).toContain("10 loaded");
    expect(more()?.textContent).toContain("Show more finished agents");
    expect(pages).toEqual([{ offset: 0, limit: 10 }]);

    const last = finished.at(-1)!;
    f.panel.showRequest = () => last.key;
    const detail = () => f.panel.querySelector("openclaw-chat-pane");
    await waitForSolid(() => expect(detail()?.sessionKey).toBe(last.key));
    detail()!.subagentReader?.onBack();
    await waitForSolid(() => expect(detail()).toBeNull());

    more()!.click();
    await waitForSolid(() => expect(more()?.disabled).toBe(true));
    expect(f.panel.querySelectorAll(selector)).toHaveLength(11);
    secondPage.resolve();
    await f.waitForCount(selector, 21);
    expect(pages).toEqual([
      { offset: 0, limit: 10 },
      { offset: 10, limit: 10 },
    ]);
    more()!.click();
    await f.waitForCount(selector, 22);
    expect(f.panel.textContent).not.toContain(" loaded");
    expect(pages).toEqual([
      { offset: 0, limit: 10 },
      { offset: 10, limit: 10 },
      { offset: 0, limit: 30 },
    ]);
    expect(more()).toBeNull();

    f.find(selector)!.click();
    await waitForSolid(() => expect(detail()?.sessionKey).toBe(working.key));
  },
);

it.each([undefined, false, true])(
  "pages Finished directly while Working also has more in the %s list",
  async (mobile) => {
    const working = Array.from({ length: 101 }, (_, index) => child(`working-${index}`));
    const finished = Array.from({ length: 11 }, (_, index) => finishedChild(`finished-${index}`));
    const requests: unknown[] = [];
    const f = mountRows(() => [], mobile, {
      list: ({ subagentView, offset, limit }) => {
        requests.push([subagentView, limit]);
        return rosterPage(
          subagentView === "working" ? working : finished,
          Number(offset ?? 0),
          Number(limit),
        );
      },
    });
    await f.waitForCount(openSelector(mobile), 110);
    const controls = () =>
      Array.from(
        f.panel.querySelectorAll<HTMLButtonElement>(
          ".chat-subagents__more, .subagents-desktop__more",
        ),
      );
    const button = (label: string) => controls().find((item) => item.textContent === label);
    expect(button("Show more working agents")).toBeDefined();
    const moreFinished = button("Show more finished agents");
    expect(moreFinished).toBeDefined();
    moreFinished!.click();
    await f.waitForCount(openSelector(mobile), 111);
    expect(f.panel.querySelector(`[data-session-key="${finished[10]!.key}"]`)).not.toBeNull();
    expect(requests).toEqual([
      ["working", 100],
      ["finished", 10],
      ["finished", 20],
    ]);
    expect(button("Show more working agents")).toBeDefined();
    expect(button("Show more finished agents")).toBeUndefined();
  },
);

it("identifies a working continuation without assigning its remaining rows to Done", async () => {
  const working = Array.from({ length: 101 }, (_, index) => child(`working-${index}`));
  const pages: Array<{ offset: number; limit: number }> = [];
  const failed = finishedChild("failed", "failed");
  const f = mountRows(() => [], false, {
    list: (params) => {
      if (params.subagentView === "finished") {
        return page([failed]);
      }
      const offset = Number(params.offset ?? 0);
      const limit = Number(params.limit);
      pages.push({ offset, limit });
      return rosterPage(working, offset, limit);
    },
  });
  await f.waitForCount(openSelector(false), 101);
  expect(pages).toEqual([{ offset: 0, limit: 100 }]);
  const more = f.find(".subagents-desktop__more")!;
  expect(more.textContent).toBe("Show more working agents");
  expect(
    f.panel.querySelector('[aria-label="Active"] .subagents-desktop__count')?.textContent,
  ).toBe("100 loaded");
  expect(
    f.panel.querySelector('[aria-label="Failed"] .subagents-desktop__count')?.textContent,
  ).toBe("1 loaded");
  more.click();
  await f.waitForCount(openSelector(false), 102);
  expect(pages).toEqual([
    { offset: 0, limit: 100 },
    { offset: 0, limit: 200 },
  ]);
  expect(
    f.panel.querySelector('[aria-label="Active"] .subagents-desktop__count')?.textContent,
  ).toBe("101");
  expect(f.find(".subagents-desktop__more")).toBeNull();
});

it.each([undefined, false, true])(
  "keeps the working row and Stop usable when a finished preview needs retry in the %s list",
  async (mobile) => {
    const working = child("active");
    const done = finishedChild("done");
    let attempts = 0;
    const f = mountRows(() => [], mobile, {
      list: (params) => {
        if (params.subagentView === "working") {
          return page([working]);
        }
        if (++attempts === 1) {
          throw gatewayRequestError("UNAVAILABLE", "Finished preview unavailable", {
            retryable: true,
          });
        }
        return page([done]);
      },
    });
    const selector = openSelector(mobile);
    const notice = () => f.panel.querySelector('[role="alert"]');
    await waitForSolid(() =>
      expect(notice()?.textContent).toContain("Finished preview unavailable"),
    );
    const retained = f.find(selector);
    expect(retained).not.toBeNull();
    const stop = f.find(
      ".subagents-desktop__stop, .chat-subagents-mobile__stop, .chat-subagents__stop",
    );
    expect(stop?.disabled).toBe(false);
    expect(f.panel.textContent).toContain("1 loaded");
    notice()!.querySelector<HTMLButtonElement>("button")!.click();
    await f.waitForCount(selector, 2);
    expect(attempts).toBe(2);
    expect(f.find(selector)).toBe(retained);
    expect(notice()).toBeNull();
  },
);

it.each([undefined, false, true])(
  "retains the %s list through an observed refresh and recovers a failed read",
  async (mobile) => {
    const first = child("first");
    const last = child("last");
    const initial = createDeferred<SessionsListResult>();
    const revalidation = createDeferred<SessionsListResult>();
    const metrics = createDeferred();
    let phase: "initial" | "refresh" | "ready" = "initial";
    const f = mountPanel((method, params) => {
      const values = asOptionalRecord(params);
      if (method === "sessions.list") {
        if (!values?.spawnedBy || values.subagentView === "finished") {
          return page([]);
        }
        if (phase === "refresh") {
          return revalidation.promise;
        }
        if (phase === "ready") {
          return page([first, last]);
        }
        return initial.promise;
      }
      if (method === "chat.history") {
        return metrics.promise;
      }
      return {};
    }, mobile);
    onTestFinished(() => {
      initial.resolve(page([first, last]));
      revalidation.resolve(page([first, last]));
      metrics.resolve();
    });
    await waitForSolid(() => expect(f.panel.querySelector("[role=status]")).not.toBeNull());
    expect(f.panel.querySelector(openSelector(mobile))).toBeNull();
    initial.resolve(page([first, last]));
    await f.waitForCount(openSelector(mobile), 2);
    const retained = f.find(openSelector(mobile))!;
    retained.focus();
    phase = "refresh";
    const refresh = f.sessions.refreshList({
      ...childSessionListQuery(parentKey),
      subagentView: "working",
      force: true,
    });
    await waitForSolid(() => expect(f.panel.querySelector('[aria-busy="true"]')).not.toBeNull());
    expect(f.panel.querySelector(openSelector(mobile))).toBe(retained);
    expect(document.activeElement).toBe(retained);
    revalidation.reject(new Error("Child list read denied"));
    await refresh;
    await waitForSolid(() =>
      expect(f.panel.querySelector('[role="alert"]')?.textContent).toContain(
        "Child list read denied",
      ),
    );
    expect(f.panel.querySelector(openSelector(mobile))).toBeNull();
    phase = "ready";
    f.panel.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    await f.waitForCount(openSelector(mobile), 2);
  },
);

it.each([undefined, false, true])(
  "retains an accepted empty %s list during event refresh",
  async (mobile) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const initial = createDeferred<SessionsListResult>();
    const refreshed = createDeferred<SessionsListResult>();
    const replacement = createDeferred<SessionsListResult>();
    let reads = 0;
    const f = mountRows(() => [], mobile, {
      list: (params) => {
        if (params.subagentView === "finished") {
          return page([]);
        }
        return ++reads === 1
          ? initial.promise
          : reads === 2
            ? refreshed.promise
            : replacement.promise;
      },
    });
    onTestFinished(() => {
      initial.resolve(page([]));
      refreshed.resolve(page([]));
      replacement.resolve(page([]));
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.panel.querySelector("[role=status]")).not.toBeNull();
    expect(f.panel.querySelector(".empty-state")).toBeNull();
    initial.resolve(page([]));
    await vi.advanceTimersByTimeAsync(0);
    const empty = f.panel.querySelector(".empty-state");
    expect(empty).not.toBeNull();
    f.connection.publishEvent("sessions.changed", { sessionKey: parentKey, reason: "sharing" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toBe(2);
    expect(f.panel.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(f.panel.querySelector(".empty-state")).toBe(empty);
    expect(f.panel.querySelector('[aria-label="Loading…"]')).toBeNull();
    refreshed.resolve(page([]));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.panel.querySelector(".empty-state")).toBe(empty);
    f.panel.sessionKey = "agent:main:replacement";
    await f.panel.updateComplete;
    await vi.advanceTimersByTimeAsync(0);
    await waitForSolid(() => expect(f.panel.querySelector(".empty-state")).toBeNull());
    expect(f.panel.querySelector('[aria-label="Loading…"]')).not.toBeNull();
  },
);

it.each([undefined, true])(
  "retries a rejected Stop from the %s notice and restores mobile feedback focus",
  async (mobile) => {
    const row = child("retry");
    const f = mountRows(() => [row], mobile, {
      abort: () => {
        throw new Error("Stop denied by fixture");
      },
    });
    const stopSelector = mobile ? ".chat-subagents-mobile__stop" : ".chat-subagents__stop";
    await f.waitForCount(stopSelector, 1);
    f.find(stopSelector)!.click();
    if (mobile) {
      const confirm = () =>
        document.querySelector<HTMLButtonElement>("openclaw-modal-actions .danger");
      await vi.dynamicImportSettled();
      await waitForSolid(() => expect(confirm()).not.toBeNull());
      confirm()!.click();
    }
    const retry = () => f.find('[role="alert"] button');
    await waitForSolid(() =>
      expect(f.panel.querySelector('[role="alert"]')?.textContent).toContain(
        "Stop denied by fixture",
      ),
    );
    if (mobile) {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      f.find(openSelector(mobile))!.click();
      await waitForSolid(() => expect(f.panel.querySelector("openclaw-chat-pane")).not.toBeNull());
      f.panel.querySelector("openclaw-chat-pane")!.subagentReader?.onBack();
      await waitForSolid(() => expect(document.activeElement).toBe(retry()));
    }
    retry()!.click();
    await waitForSolid(() => expect(f.panel.querySelector('[role="alert"]')).toBeNull());
    expect(f.panel.querySelector(openSelector(mobile))).not.toBeNull();
  },
);

it("keeps desktop row Stop feedback independent, preserves navigation, and releases it at acknowledgement", async () => {
  const rows = [child("first"), child("second")];
  const aborted = createDeferred<{ aborted: boolean }>();
  const revalidation = createDeferred<SessionsListResult>();
  let holdRefresh = false;
  const f = mountRows(() => rows, false, {
    list: () => (holdRefresh ? revalidation.promise : page(rows)),
    abort: () => aborted.promise,
  });
  onTestFinished(() => {
    aborted.resolve({ aborted: true });
    revalidation.resolve(page(rows));
  });
  const stops = () => f.panel.querySelectorAll<HTMLButtonElement>(".subagents-desktop__stop");
  await waitForSolid(() => expect(stops()).toHaveLength(2));
  const retainedStop = stops()[0]!;
  const retainedOpen = f.find(".subagents-desktop__open")!;
  retainedStop.click();
  await waitForSolid(() => expect(retainedStop.disabled).toBe(true));
  expect(stops()[1]!.disabled).toBe(false);
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  retainedOpen.click();
  await waitForSolid(() =>
    expect(
      f.panel.querySelector("openclaw-chat-pane"),
      "opens detail while Stop is held",
    ).not.toBeNull(),
  );
  f.panel.querySelector("openclaw-chat-pane")!.subagentReader?.onBack();
  await waitForSolid(() => expect(f.panel.querySelector("openclaw-chat-pane")).toBeNull());
  expect(f.panel.querySelector(".subagents-desktop__open")).toBe(retainedOpen);
  holdRefresh = true;
  aborted.resolve({ aborted: true });
  await waitForSolid(() => expect(retainedStop.disabled).toBe(false));
  expect(f.panel.querySelector(".subagents-desktop__stop")).toBe(retainedStop);
  expect(
    f.panel.querySelector('[aria-busy="true"]'),
    "shows pending post-Stop refresh",
  ).not.toBeNull();
  revalidation.resolve(page(rows));
  await waitForSolid(() => expect(f.panel.querySelector('[aria-busy="true"]')).toBeNull());
});

it("does not redirect a mobile confirmation to a replacement run", async () => {
  let row = child("confirm");
  const f = mountRows(() => [row], true, { abort: () => ({ aborted: true }) });
  await f.waitForCount(".chat-subagents-mobile__stop", 1);
  f.find(".chat-subagents-mobile__stop")!.click();
  const confirm = () => document.querySelector<HTMLButtonElement>("openclaw-modal-actions .danger");
  await vi.dynamicImportSettled();
  await waitForSolid(() => expect(confirm()).not.toBeNull());
  row = { ...row, activeRunIds: ["replacement-run"], updatedAt: 2 };
  await f.sessions.refreshList({
    ...childSessionListQuery(parentKey),
    subagentView: "working",
    force: true,
  });
  await f.waitForCount(".chat-subagents-mobile__stop", 1);
  confirm()!.click();
  await waitForSolid(() => expect(confirm()).toBeNull());
  expect(f.request.mock.calls.filter(([method]) => method === "sessions.abort")).toEqual([]);
});

it.each(["parent", "hidden", "connection"] as const)(
  "retires held Stop feedback on %s replacement",
  async (replacement) => {
    const aborted = createDeferred<{ aborted: boolean }>();
    const f = mountRows(
      (params) => {
        const spawnedBy = typeof params?.spawnedBy === "string" ? params.spawnedBy : parentKey;
        return [{ ...child(spawnedBy), spawnedBy }];
      },
      false,
      { abort: () => aborted.promise, history: () => history(`session-${parentKey}`) },
    );
    onTestFinished(() => aborted.resolve({ aborted: true }));
    const stop = () => f.find(".subagents-desktop__stop");
    await waitForSolid(() => expect(stop()).not.toBeNull());
    stop()!.click();
    await waitForSolid(() => expect(stop()!.disabled).toBe(true));
    if (replacement === "parent") {
      f.panel.sessionKey = "agent:main:replacement";
    } else if (replacement === "hidden") {
      f.panel.presented = false;
      await f.panel.updateComplete;
      f.panel.presented = true;
    } else {
      f.connection.publish({ phase: "reconnecting" });
      f.connection.publish({ phase: "connected" });
    }
    await waitForSolid(() => expect(stop()?.disabled).toBe(false));
    aborted.resolve({ aborted: true });
    await waitForSolid(() => expect(f.panel.querySelector('[role="alert"]')).toBeNull());
    expect(stop()?.disabled).toBe(false);
  },
);

it("dismisses a confirmed deletion of the inspected incarnation while finished pages remain", async () => {
  const selected = child("selected-detail");
  const f = mountPanel((method, params) => {
    const query = asOptionalRecord(params);
    if (method === "sessions.list") {
      return query?.subagentView === "finished"
        ? page([], { hasMore: true, nextOffset: 10, totalCount: 40 })
        : page(query?.spawnedBy ? [selected] : []);
    }
    return method === "chat.history" ? history(selected.sessionId) : {};
  }, false);
  const button = ".subagents-desktop__open";
  await f.waitForCount(button, 1);
  f.find(button)!.click();
  const detail = () => f.panel.querySelector("openclaw-chat-pane");
  await waitForSolid(() => expect(detail()?.sessionKey).toBe(selected.key));
  let phase: "confirmed" | "pending" = "confirmed";
  const notify = () => f.sessions.refresh({ force: true });
  let deletedId = "previous-incarnation";
  const deletion = vi
    .spyOn(f.sessions, "deletionState")
    .mockImplementation((key, agent, id) =>
      key === selected.key && agent === selected.agentId && (!id || id === deletedId)
        ? phase
        : undefined,
    );
  onTestFinished(() => deletion.mockRestore());
  await notify();
  await f.panel.updateComplete;
  expect(detail()).not.toBeNull();
  deletedId = selected.sessionId!;
  phase = "pending";
  await notify();
  await f.panel.updateComplete;
  expect(detail()).not.toBeNull();
  phase = "confirmed";
  await notify();
  await waitForSolid(() => expect(detail()).toBeNull());
});

it("holds an off-page successor detail until its own generation is known", async () => {
  const successor = child("successor");
  const other = finishedChild("other");
  const wait = createDeferred<{ session: GatewaySessionRow }>();
  const started = createDeferred();
  const f = mountPanel((method, params) => {
    const q = asOptionalRecord(params);
    if (method === "sessions.list") {
      return q?.subagentView === "finished"
        ? page([other], { hasMore: true, nextOffset: 1, totalCount: 20 })
        : page([]);
    }
    if (method === "sessions.describe" && q?.key === successor.key) {
      started.resolve();
      return wait.promise;
    }
    return method === "chat.history" ? history(successor.sessionId) : {};
  }, false);
  onTestFinished(() => wait.resolve({ session: successor }));
  await f.waitForCount(".subagents-desktop__open", 1);
  f.panel.showRequest = () => successor.key;
  await started.promise;
  const detail = () => f.panel.querySelector("openclaw-chat-pane");
  await waitForSolid(() => expect(detail()?.sessionKey).toBe(successor.key));
  const deletion = vi
    .spyOn(f.sessions, "deletionState")
    .mockImplementation((key, agent, id) =>
      key === successor.key && agent === successor.agentId && (!id || id === "old")
        ? "confirmed"
        : undefined,
    );
  onTestFinished(() => deletion.mockRestore());
  await f.sessions.refresh({ force: true });
  await f.sessions.refreshList({
    ...childSessionListQuery(parentKey, 10),
    subagentView: "finished",
    force: true,
  });
  await f.panel.updateComplete;
  expect(detail()?.sessionKey).toBe(successor.key);
  wait.resolve({ session: successor });
  await f.panel.updateComplete;
  expect(detail()?.sessionKey).toBe(successor.key);
});

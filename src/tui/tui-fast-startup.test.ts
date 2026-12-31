import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "../../packages/gateway-client/src/request-error.js";
import * as toolsManager from "../agents/utils/tools-manager.js";
import { isAbortRequestText } from "../auto-reply/reply/abort-primitives.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import type { TuiAgentsList, TuiBackend } from "./tui-backend.js";
import { createTuiLastSessionRestore } from "./tui-last-session-restore.js";
import * as tuiLastSession from "./tui-last-session.js";
import { resolveTuiChatSubmitAdmission } from "./tui-submit-state.js";

const { FakeTerminal, terminalRef } = vi.hoisted(() => {
  class HoistedFakeTerminal {
    columns = 120;
    rows = 36;
    started = false;
    stopped = false;
    writes: string[] = [];
    private onInput?: (data: string) => void;
    private onResize?: () => void;

    start(onInput: (data: string) => void, onResize?: () => void): void {
      this.started = true;
      this.onInput = onInput;
      this.onResize = onResize;
    }

    emitResize(columns: number): void {
      this.columns = columns;
      this.onResize?.();
    }

    stop(): void {
      this.stopped = true;
    }

    async drainInput(): Promise<void> {}

    write(data: string): void {
      this.writes.push(data);
    }

    moveBy(): void {}
    hideCursor(): void {}
    showCursor(): void {}
    clearLine(): void {}
    clearFromCursor(): void {}
    clearScreen(): void {}
    setTitle(): void {}

    emitInput(data: string): void {
      this.onInput?.(data);
    }

    renderedText(): string {
      return stripVTControlCharacters(this.writes.join(""));
    }
  }

  return {
    FakeTerminal: HoistedFakeTerminal,
    terminalRef: { current: null as HoistedFakeTerminal | null },
  };
});

vi.mock("./tui-process-terminal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tui-process-terminal.js")>()),
  TuiProcessTerminal: class MockTuiProcessTerminal extends FakeTerminal {
    constructor() {
      super();
      terminalRef.current = this;
    }
  },
}));

const connectGateway = vi.hoisted(() => vi.fn<() => Promise<TuiBackend>>());
// mock-isolation: startup must not open a real Gateway connection; only connect is used.
vi.mock("./gateway-chat.js", () => ({ GatewayChatClient: { connect: connectGateway } }));

import { runTui } from "./tui.js";

function createControlledBackend(overrides: Partial<TuiBackend> = {}) {
  const agentsGate = createDeferredCore<TuiAgentsList>();
  const historyGate = createDeferredCore<unknown>();
  const questionsGate = createDeferredCore<{ questions: [] }>();
  const approvalsGate = createDeferredCore<unknown[]>();
  const suggestionsGate = createDeferredCore<[]>();
  const commandsGate = createDeferredCore<[]>();
  const sendChat = vi.fn(async ({ runId }: { runId?: string }) => ({
    runId: runId ?? "run-1",
    status: "ok",
  }));

  const backend: TuiBackend = {
    connection: { url: "ws://127.0.0.1:18789" },
    start: vi.fn(),
    stop: vi.fn(),
    subscribeSessionEvents: vi.fn(async () => ({ ok: true })),
    sendChat,
    abortChat: vi.fn(async () => ({ ok: true, aborted: false })),
    loadHistory: vi.fn(() => historyGate.promise),
    listSessions: vi.fn(async () => ({ ts: 0, path: "", count: 0, sessions: [] })),
    describeSession: vi.fn(async () => ({ session: null })),
    listAgents: vi.fn(() => agentsGate.promise),
    patchSession: vi.fn(async () => ({
      ok: true as const,
      path: "",
      key: "agent:main:main",
      entry: { sessionId: "sess-1", updatedAt: 1 },
    })),
    createSession: vi.fn(async () => ({ ok: true })),
    resetSession: vi.fn(async () => ({ ok: true })),
    getGatewayStatus: vi.fn(async () => ({})),
    listModels: vi.fn(async () => []),
    listCommands: vi.fn(() => commandsGate.promise),
    listPluginApprovals: vi.fn(() => approvalsGate.promise),
    listQuestions: vi.fn(() => questionsGate.promise),
    listTaskSuggestions: vi.fn(() => suggestionsGate.promise),
    ...overrides,
  };

  return {
    backend,
    resolveAgents(name?: string) {
      agentsGate.resolve({
        defaultId: "main",
        mainKey: "main",
        scope: "per-sender",
        agents: [{ id: "main", name }],
      });
    },
    resolveMainHistory() {
      historyGate.resolve({
        messages: [],
        sessionId: "sess-1",
        sessionInfo: { key: "agent:main:main", sessionId: "sess-1" },
      });
    },
    historyGate,
    questionsGate,
    approvalsGate,
    suggestionsGate,
    commandsGate,
    sendChat,
  };
}

async function startTui(session?: string) {
  const ctrl = createControlledBackend();
  const runPromise = runTui({ backend: ctrl.backend, config: {}, session });
  await vi.waitFor(() => {
    expect(terminalRef.current?.started).toBe(true);
  });
  return { ctrl, runPromise, term: terminalRef.current! };
}

afterEach(() => {
  terminalRef.current = null;
  vi.restoreAllMocks();
});

describe("runTui progressive non-blocking startup", () => {
  it("renders immediately, accepts typing, and reaches ready without waiting on slow background metadata RPCs", async () => {
    const ctrl = createControlledBackend();
    const runPromise = runTui({
      backend: ctrl.backend,
      config: {},
      session: "agent:main:main",
    });

    await vi.waitFor(() => {
      expect(terminalRef.current?.started).toBe(true);
      expect(ctrl.backend.start).toHaveBeenCalledOnce();
      expect(terminalRef.current?.renderedText()).toContain("openclaw tui");
    });

    const term = terminalRef.current!;

    term.emitInput("draft typed before connect");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("draft typed before connect");
    });

    ctrl.backend.onConnected?.();
    await vi.waitFor(() => {
      expect(ctrl.backend.listAgents).toHaveBeenCalledOnce();
    });
    ctrl.resolveAgents();
    await vi.waitFor(() => {
      expect(ctrl.backend.loadHistory).toHaveBeenCalledOnce();
    });
    ctrl.historyGate.resolve({
      messages: [{ role: "assistant", content: [{ type: "text", text: "previous reply" }] }],
      sessionId: "sess-1",
      sessionInfo: { key: "agent:main:main", sessionId: "sess-1" },
    });

    await vi.waitFor(() => {
      const rendered = term.renderedText();
      expect(rendered).toContain("previous reply");
      expect(rendered).toContain("local ready");
    });

    expect(ctrl.backend.listQuestions).toHaveBeenCalledOnce();
    expect(ctrl.backend.listPluginApprovals).toHaveBeenCalledOnce();
    expect(ctrl.backend.listTaskSuggestions).toHaveBeenCalledOnce();

    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(ctrl.sendChat).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: "agent:main:main",
          message: "draft typed before connect",
        }),
      );
    });

    term.emitInput("\u0004");
    await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
    expect(term.stopped).toBe(true);
  });

  it("shows a renamed agent live and restores the replacement chat during reconnect", async () => {
    const { ctrl, runPromise, term } = await startTui("agent:main:main");
    vi.mocked(ctrl.backend.loadHistory).mockImplementation(async ({ sessionKey }) => ({
      messages: [],
      sessionInfo: { key: sessionKey },
    }));
    const subscription = createDeferredCore();
    vi.mocked(ctrl.backend.subscribeSessionEvents!).mockReturnValueOnce(subscription.promise);
    ctrl.backend.onConnected?.();
    ctrl.resolveAgents("Molty");
    try {
      for (const [field, main, other] of [
        ["main", "Clawtrice", "Robin"],
        ["main.identity.name", "Nova", "Robin"],
        ["other.identity", "Nova", "Pip"],
        ["other", "Nova", undefined],
      ] as const) {
        if (!other) {
          ctrl.backend.onDisconnected?.("transport lost");
          vi.mocked(ctrl.backend.loadHistory)
            .mockClear()
            .mockReturnValueOnce(ctrl.historyGate.promise);
          ctrl.backend.onConnected?.();
          await vi.waitFor(() => expect(ctrl.backend.loadHistory).toHaveBeenCalled());
          term.writes.length = 0;
        }
        vi.mocked(ctrl.backend.listAgents).mockResolvedValue({
          defaultId: "main",
          mainKey: "main",
          scope: "per-sender",
          agents: [{ id: "main", name: main }, ...(other ? [{ id: "other", name: other }] : [])],
        });
        if (!other) {
          vi.mocked(ctrl.backend.loadHistory).mockResolvedValue({
            messages: [{ role: "assistant", content: [{ type: "text", text: "back in main" }] }],
            sessionInfo: { key: "agent:main:main" },
          });
        }
        ctrl.backend.onEvent?.({
          event: "config.changed",
          payload: { changedPaths: [`agents.entries.${field}`] },
        });
        const switching = field.startsWith("other.");
        if (switching) {
          term.emitInput("/agent other");
          term.emitInput("\r");
        }
        const agent = switching ? `other (${other})` : `main (${main})`;
        await vi.waitFor(() =>
          expect(term.renderedText()).toContain(`agent ${agent} | session main`),
        );
        if (field === "main") {
          subscription.resolve();
          await vi.waitFor(() => expect(term.renderedText()).toContain("local ready"));
          expect(term.renderedText()).not.toContain("agent main (Molty)");
        } else if (!other) {
          ctrl.historyGate.resolve({ messages: [] });
          await vi.waitFor(() => expect(term.renderedText()).toContain("back in main"));
        }
      }
    } finally {
      term.emitInput("\u0004");
      await runPromise;
    }
  });

  it("shows the loading footer while the first history read is held and keeps submission gated", async () => {
    const { ctrl, runPromise, term } = await startTui("agent:main:main");
    try {
      ctrl.backend.onConnected?.();
      ctrl.resolveAgents();
      await vi.waitFor(() => expect(ctrl.backend.loadHistory).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(term.renderedText()).toContain("loading session history"));
      term.emitInput("draft during first history read");
      term.emitInput("\r");
      await vi.waitFor(() =>
        expect(term.renderedText()).toContain("queued — will send once connected"),
      );
      expect(ctrl.sendChat).not.toHaveBeenCalled();
      ctrl.resolveMainHistory();
      await vi.waitFor(() =>
        expect(ctrl.sendChat).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            sessionKey: "agent:main:main",
            message: "draft during first history read",
          }),
        ),
      );
    } finally {
      term.emitInput("\u0004");
      await runPromise;
    }
  });

  it("keeps the disconnect footer when a chat is reopened offline, then recovers on reconnect", async () => {
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockResolvedValueOnce({
        sessionInfo: { key: "agent:main:main", sessionId: "sess-1" },
        messages: [],
      })
      .mockRejectedValueOnce(new Error("gateway not connected"))
      .mockImplementation(async ({ sessionKey }) => ({
        sessionInfo: { key: sessionKey, sessionId: "sess-2" },
        messages: [{ role: "assistant", content: `history for ${sessionKey}` }],
      }));
    const ctrl = createControlledBackend({ loadHistory });
    connectGateway.mockResolvedValueOnce(ctrl.backend);
    const run = runTui({ config: {}, session: "agent:main:main" });
    await vi.waitFor(() => expect(ctrl.backend.start).toHaveBeenCalledOnce());
    const term = terminalRef.current!;
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
      ctrl.backend.onDisconnected?.("transport lost");
      await vi.waitFor(() => expect(term.renderedText()).toContain("gateway disconnected"));
      term.writes.length = 0;
      term.emitInput("/session agent:main:recover");
      term.emitInput("\r");
      await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2));
      await vi.waitFor(() =>
        expect(term.renderedText()).toContain("history failed: gateway not connected"),
      );
      expect(term.renderedText()).toContain("gateway disconnected");
      expect(term.renderedText()).not.toContain("loading session history");
      expect(term.renderedText()).not.toContain("session history unavailable");
      ctrl.backend.onConnected?.();
      await vi.waitFor(() =>
        expect(term.renderedText()).toContain("history for agent:main:recover"),
      );
      expect(loadHistory).toHaveBeenCalledTimes(3);
    } finally {
      term.emitInput("\u0003");
      term.emitInput("\u0003");
      await run;
    }
  });

  it("keeps the launch retry notice until the withheld message is sent, then retires it", async () => {
    const snapshot = createDeferredCore<unknown>();
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockRejectedValueOnce(
        new GatewayClientRequestTimeoutError({
          method: "chat.history",
          timeoutMs: 30_000,
          requestSent: true,
        }),
      )
      .mockImplementationOnce(() => snapshot.promise)
      .mockImplementation(async ({ sessionKey }) => ({
        sessionId: "recovered",
        sessionInfo: { key: sessionKey, sessionId: "recovered" },
        messages: [{ role: "assistant", content: `history for ${sessionKey}` }],
      }));
    const sendGate = createDeferredCore<{ runId: string; status: string }>();
    const sendChat = vi.fn(({ runId }: { runId?: string }) =>
      sendGate.promise.then(() => ({ runId: runId ?? "run-1", status: "started" })),
    );
    const ctrl = createControlledBackend({ loadHistory, sendChat });
    connectGateway.mockResolvedValueOnce(ctrl.backend);
    const session = "agent:main:main";
    const run = runTui({ config: {}, session, message: "withheld at launch" });
    await vi.waitFor(() => expect(ctrl.backend.start).toHaveBeenCalledOnce());
    const term = terminalRef.current!;
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => {
        expect(term.renderedText()).toContain("initial message not sent");
        expect(term.renderedText()).toContain("session history unavailable");
      });
      ctrl.backend.onGap?.({ expected: 4, received: 6 });
      expect(loadHistory).toHaveBeenCalledOnce();
      term.emitInput("withheld at launch");
      await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2), { timeout: 3_000 });
      expect(loadHistory.mock.calls[1]?.[0].recovery).toBe(true);
      expect(sendChat).not.toHaveBeenCalled();
      const before = term.writes.length;
      snapshot.resolve({
        sessionId: "recovered",
        sessionInfo: { key: session, sessionId: "recovered" },
        messages: [{ role: "assistant", content: "history recovered" }],
      });
      await vi.waitFor(() => {
        const output = stripVTControlCharacters(term.writes.slice(before).join(""));
        expect(output).toContain("history recovered");
        expect(output).toContain("initial message not sent");
        expect(output).toContain("gateway event gap: expected 4, got 6");
        expect(term.renderedText()).toContain("withheld at launch");
      });
      expect(sendChat).not.toHaveBeenCalled();
      term.emitInput("\r");
      await vi.waitFor(() =>
        expect(sendChat).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionKey: session, message: "withheld at launch" }),
        ),
      );
      const beforeAck = term.writes.length;
      sendGate.resolve({ runId: "run-1", status: "started" });
      await vi.waitFor(() => expect(term.writes.length).toBeGreaterThan(beforeAck));
      const beforeResize = term.writes.length;
      term.emitResize(119);
      await vi.waitFor(() => {
        const output = stripVTControlCharacters(term.writes.slice(beforeResize).join(""));
        expect(output).toContain("history recovered");
        expect(output).toContain("withheld at launch");
        expect(output).not.toContain("initial message not sent");
      });
      expect(loadHistory).toHaveBeenCalledTimes(2);
      expect(sendChat).toHaveBeenCalledOnce();
      for (const target of ["agent:main:other", session]) {
        const beforeSwitch = term.writes.length;
        term.emitInput(`/session ${target}`);
        term.emitInput("\r");
        await vi.waitFor(() => {
          const output = stripVTControlCharacters(term.writes.slice(beforeSwitch).join(""));
          expect(output).toContain(`history for ${target}`);
          expect(output).not.toContain("initial message not sent");
        });
      }
      expect(sendChat).toHaveBeenCalledOnce();
    } finally {
      term.emitInput("\u0003");
      term.emitInput("\u0003");
      await run;
    }
  });

  it("carries the launch retry notice when a missing qualified-global session resolves to Home", async () => {
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockRejectedValueOnce(
        new GatewayClientRequestTimeoutError({
          method: "chat.history",
          timeoutMs: 30_000,
          requestSent: true,
        }),
      )
      .mockImplementation(async ({ sessionKey }) =>
        sessionKey === "agent:research:global"
          ? { messages: [] }
          : {
              sessionId: "home",
              sessionInfo: { key: sessionKey, sessionId: "home" },
              messages: [{ role: "assistant", content: `history for ${sessionKey}` }],
            },
      );
    const sendGate = createDeferredCore<{ runId: string; status: string }>();
    const sendChat = vi.fn(({ runId }: { runId?: string }) =>
      sendGate.promise.then(() => ({ runId: runId ?? "run-1", status: "started" })),
    );
    const ctrl = createControlledBackend({ loadHistory, sendChat });
    connectGateway.mockResolvedValueOnce(ctrl.backend);
    const run = runTui({
      config: {},
      session: "agent:research:global",
      message: "Follow up",
    });
    await vi.waitFor(() => expect(ctrl.backend.start).toHaveBeenCalledOnce());
    const term = terminalRef.current!;
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => {
        expect(term.renderedText()).toContain("initial message not sent");
        expect(term.renderedText()).toContain("session history unavailable");
      });
      expect(sendChat).not.toHaveBeenCalled();
      const beforeRecovery = term.writes.length;
      await vi.waitFor(
        () => {
          const output = stripVTControlCharacters(term.writes.slice(beforeRecovery).join(""));
          expect(output).toContain("history for agent:research:main");
          expect(output).toContain("initial message not sent");
        },
        { timeout: 5_000 },
      );
      expect(loadHistory.mock.calls.map((call) => call[0].sessionKey)).toEqual([
        "agent:research:global",
        "agent:research:global",
        "agent:research:main",
      ]);
      expect(sendChat).not.toHaveBeenCalled();
      term.emitInput("Follow up");
      term.emitInput("\r");
      await vi.waitFor(() =>
        expect(sendChat).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionKey: "agent:research:main", message: "Follow up" }),
        ),
      );
      const beforeAck = term.writes.length;
      sendGate.resolve({ runId: "run-1", status: "started" });
      await vi.waitFor(() => expect(term.writes.length).toBeGreaterThan(beforeAck));
      const beforeResize = term.writes.length;
      term.emitResize(119);
      await vi.waitFor(() => {
        const output = stripVTControlCharacters(term.writes.slice(beforeResize).join(""));
        expect(output).toContain("history for agent:research:main");
        expect(output).toContain("Follow up");
        expect(output).not.toContain("initial message not sent");
      });
      expect(loadHistory).toHaveBeenCalledTimes(3);
    } finally {
      term.emitInput("\u0003");
      term.emitInput("\u0003");
      await run;
    }
  });

  it("retires the launch retry notice when the recovered chat is reset under the same key", async () => {
    const snapshot = createDeferredCore<unknown>();
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockRejectedValueOnce(
        new GatewayClientRequestTimeoutError({
          method: "chat.history",
          timeoutMs: 30_000,
          requestSent: true,
        }),
      )
      .mockImplementationOnce(() => snapshot.promise)
      .mockImplementation(async ({ sessionKey }) => ({
        sessionId: "replacement",
        sessionInfo: { key: sessionKey, sessionId: "replacement" },
        messages: [{ role: "assistant", content: `history for ${sessionKey}` }],
      }));
    const session = "agent:main:main";
    const resetSession = vi.fn(async () => ({
      ok: true,
      key: session,
      entry: { sessionId: "replacement", updatedAt: 2 },
    }));
    const ctrl = createControlledBackend({ loadHistory, resetSession });
    connectGateway.mockResolvedValueOnce(ctrl.backend);
    const run = runTui({ config: {}, session, message: "withheld at launch" });
    await vi.waitFor(() => expect(ctrl.backend.start).toHaveBeenCalledOnce());
    const term = terminalRef.current!;
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => {
        expect(term.renderedText()).toContain("initial message not sent");
        expect(term.renderedText()).toContain("session history unavailable");
      });
      await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2), { timeout: 3_000 });
      const beforeRecovery = term.writes.length;
      snapshot.resolve({
        sessionId: "recovered",
        sessionInfo: { key: session, sessionId: "recovered" },
        messages: [{ role: "assistant", content: "history recovered" }],
      });
      await vi.waitFor(() => {
        const output = stripVTControlCharacters(term.writes.slice(beforeRecovery).join(""));
        expect(output).toContain("history recovered");
        expect(output).toContain("initial message not sent");
      });
      expect(ctrl.sendChat).not.toHaveBeenCalled();
      const beforeReset = term.writes.length;
      term.emitInput("/reset");
      term.emitInput("\r");
      await vi.waitFor(() => {
        const output = stripVTControlCharacters(term.writes.slice(beforeReset).join(""));
        expect(output).toContain(`session ${session}`);
        expect(resetSession).toHaveBeenCalledOnce();
      });
      expect(resetSession).toHaveBeenCalledExactlyOnceWith(session, "reset", undefined);
      const beforeResize = term.writes.length;
      term.emitResize(119);
      await vi.waitFor(() => {
        const output = stripVTControlCharacters(term.writes.slice(beforeResize).join(""));
        expect(output).toContain(`session ${session}`);
        expect(output).not.toContain("initial message not sent");
        expect(output).not.toContain("history recovered");
      });
      expect(ctrl.sendChat).not.toHaveBeenCalled();
    } finally {
      term.emitInput("\u0003");
      term.emitInput("\u0003");
      await run;
    }
  });

  it("queues a prompt submitted while connecting/hydrating and sends it once after history loads", async () => {
    const { ctrl, runPromise, term } = await startTui("agent:main:main");

    term.emitInput("early startup prompt");
    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("queued — will send once connected (Esc to cancel)");
    });
    expect(ctrl.sendChat).not.toHaveBeenCalled();

    ctrl.backend.onConnected?.();
    ctrl.resolveAgents();
    ctrl.resolveMainHistory();

    await vi.waitFor(() => {
      expect(ctrl.sendChat).toHaveBeenCalledTimes(1);
    });
    expect(ctrl.sendChat).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        message: "early startup prompt",
      }),
    );

    term.emitInput("\u0004");
    await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
  });

  it.for([
    { entry: "is damaged", previewFails: false, remembered: undefined },
    { entry: "names a chat that is gone", previewFails: true, remembered: "agent:main:gone" },
  ])(
    "sends a prompt queued for Home once when the remembered entry $entry",
    async ({ previewFails, remembered }) => {
      const read = vi.spyOn(tuiLastSession, "readTuiLastSessionKey").mockResolvedValue(remembered);
      if (previewFails) {
        read.mockRejectedValueOnce(new Error("preview read failed"));
      }
      const { ctrl, runPromise, term } = await startTui();

      term.emitInput("typed for Home");
      term.emitInput("\r");
      await vi.waitFor(() => {
        expect(term.renderedText()).toContain("queued — will send once connected");
      });

      ctrl.backend.onConnected?.();
      ctrl.resolveAgents();
      ctrl.resolveMainHistory();

      await vi.waitFor(() => {
        expect(term.renderedText()).toContain("local ready");
      });
      await vi.waitFor(() => {
        expect(ctrl.sendChat).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionKey: "agent:main:main", message: "typed for Home" }),
        );
      });
      expect(ctrl.backend.describeSession).toHaveBeenCalledTimes(remembered ? 1 : 0);

      term.emitInput("\u0004");
      await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
    },
  );

  it("cancels a queued startup prompt on Escape and restores it to the editor without sending", async () => {
    const { ctrl, runPromise, term } = await startTui("agent:main:main");

    term.emitInput("cancel before connect");
    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("queued — will send once connected");
    });

    term.emitInput("\x1b");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("canceled queued message");
    });

    ctrl.backend.onConnected?.();
    ctrl.resolveAgents();
    ctrl.resolveMainHistory();

    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("local ready");
    });
    expect(ctrl.sendChat).not.toHaveBeenCalled();

    term.emitInput("\u0003");
    term.emitInput("\u0004");
    await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
  });

  it("applies Ctrl+T on the pending history read without restarting recovery", async () => {
    const first = createDeferredCore<unknown>();
    const recovered = createDeferredCore<unknown>();
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation(() => recovered.promise);
    const ctrl = createControlledBackend({ loadHistory });
    connectGateway.mockResolvedValueOnce(ctrl.backend);
    const run = runTui({ config: {}, session: "agent:main:main" });
    await vi.waitFor(() => expect(ctrl.backend.start).toHaveBeenCalledOnce());
    const term = terminalRef.current!;
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledOnce());
      term.emitInput("\x14");
      expect(loadHistory).toHaveBeenCalledOnce();
      vi.useFakeTimers();
      first.reject(
        new GatewayClientRequestError({
          code: "UNAVAILABLE",
          message: "history unavailable",
          retryable: true,
          retryAfterMs: 120_000,
        }),
      );
      await vi.advanceTimersByTimeAsync(500);
      term.emitInput("\x14");
      await vi.advanceTimersByTimeAsync(119_499);
      expect(loadHistory).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(loadHistory).toHaveBeenCalledTimes(2);
      term.emitInput("\x14");
      expect(loadHistory.mock.calls[1]?.[0].signal?.aborted).toBe(false);
      recovered.resolve({
        messages: [
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "visible thinking marker" },
              { type: "text", text: "recovered answer" },
            ],
          },
        ],
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(loadHistory).toHaveBeenCalledTimes(2);
      expect(term.renderedText()).toContain("visible thinking marker");
      expect(term.renderedText()).toContain("recovered answer");
      expect(ctrl.sendChat).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      term.emitInput("\u0003");
      term.emitInput("\u0003");
      await run;
    }
  });

  it.each([
    { retryAfterMs: 0, remaining: 0, callsBeforeDeadline: 4 },
    { retryAfterMs: 1_000, remaining: 500, callsBeforeDeadline: 3 },
    { retryAfterMs: 120_000, remaining: 119_500, callsBeforeDeadline: 3 },
  ])(
    "drops local backoff on replacement but keeps the $retryAfterMs ms Gateway retry floor",
    async ({ retryAfterMs, remaining, callsBeforeDeadline }) => {
      const session = "agent:main:replaceable";
      const offline = createDeferredCore<unknown>();
      const timeout = new GatewayClientRequestTimeoutError({
        method: "chat.history",
        timeoutMs: 30_000,
        requestSent: true,
      });
      const loadHistory = vi
        .fn<TuiBackend["loadHistory"]>()
        .mockResolvedValueOnce({ sessionInfo: { key: session, sessionId: "prior" }, messages: [] })
        .mockImplementationOnce(() => offline.promise)
        .mockRejectedValueOnce(
          new GatewayClientRequestError({
            code: "UNAVAILABLE",
            message: "history unavailable",
            retryable: true,
            retryAfterMs,
          }),
        )
        .mockRejectedValueOnce(timeout)
        .mockResolvedValue({
          sessionInfo: { key: session, sessionId: "next" },
          messages: [{ role: "assistant", content: "replacement history" }],
        });
      const ctrl = createControlledBackend({ loadHistory });
      connectGateway.mockResolvedValueOnce(ctrl.backend);
      const run = runTui({ config: {}, session });
      await vi.waitFor(() => expect(ctrl.backend.start).toHaveBeenCalledOnce());
      const term = terminalRef.current!;
      try {
        ctrl.resolveAgents();
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
        ctrl.backend.onDisconnected?.("lost connection");
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2));
        vi.useFakeTimers();
        offline.reject(timeout);
        await vi.advanceTimersByTimeAsync(2_500);
        expect(loadHistory).toHaveBeenCalledTimes(3);
        const changed = (details: Record<string, string>) =>
          ctrl.backend.onEvent?.({
            event: "sessions.changed",
            payload: { sessionKey: session, agentId: "main", ...details },
          });
        changed({ phase: "message", sessionId: "prior" });
        changed({ reason: "delete", sessionId: "prior" });
        changed({ reason: "reset", sessionId: "next" });
        changed({ phase: "message", sessionId: "next" });
        await vi.advanceTimersByTimeAsync(Math.max(0, remaining - 1));
        expect(loadHistory).toHaveBeenCalledTimes(callsBeforeDeadline);
        await vi.advanceTimersByTimeAsync(Math.min(1, remaining));
        expect(loadHistory).toHaveBeenCalledTimes(4);
        expect(loadHistory.mock.calls[3]?.[0]).toMatchObject({
          sessionKey: session,
          recovery: true,
        });
        await vi.advanceTimersByTimeAsync(1_999);
        expect(loadHistory).toHaveBeenCalledTimes(4);
        await vi.advanceTimersByTimeAsync(1);
        expect(loadHistory).toHaveBeenCalledTimes(5);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(loadHistory).toHaveBeenCalledTimes(5);
        expect(term.renderedText()).toContain("replacement history");
        expect(ctrl.sendChat).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        term.emitInput("\u0003");
        term.emitInput("\u0003");
        await run;
      }
    },
  );

  it.each(["event", "snapshot"])(
    "adopts a replacement chat from a reconnect %s without waiting for stale history",
    async (source) => {
      const session = "agent:main:main";
      const prior = { key: session, sessionId: "old", updatedAt: 1 };
      const latest = { key: session, sessionId: "new", updatedAt: 2 };
      const stalled = createDeferredCore<unknown>();
      const current = {
        sessionId: latest.sessionId,
        messages: [{ role: "assistant", content: "replacement history" }],
      };
      const loadHistory = vi
        .fn<TuiBackend["loadHistory"]>()
        .mockResolvedValueOnce({
          sessionInfo: prior,
          messages: [{ role: "assistant", content: "prior history" }],
        })
        .mockImplementationOnce(async () => (source === "event" ? stalled.promise : current))
        .mockResolvedValue({ ...current, sessionInfo: latest });
      const ctrl = createControlledBackend({
        loadHistory,
        describeSession: vi.fn(async () => ({ session: latest })),
      });
      connectGateway.mockResolvedValueOnce(ctrl.backend);
      const run = runTui({ config: {}, session });
      await vi.waitFor(() => expect(ctrl.backend.start).toHaveBeenCalledOnce());
      const term = terminalRef.current!;
      try {
        ctrl.resolveAgents();
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(term.renderedText()).toContain("prior history"));
        ctrl.backend.onDisconnected?.("lost connection");
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2));
        if (source === "event") {
          const signal = loadHistory.mock.calls[1]![0].signal;
          expect(signal?.aborted).toBe(false);
          ctrl.backend.onEvent?.({
            event: "session.message",
            payload: {
              sessionKey: session,
              sessionId: latest.sessionId,
              updatedAt: latest.updatedAt,
              messageId: "replacement-user",
              message: { role: "user", content: "new prompt" },
              session: latest,
            },
          });
          expect(signal?.aborted).toBe(true);
          await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(3), { timeout: 3_000 });
          expect(loadHistory.mock.calls[2]![0]).toMatchObject({
            sessionKey: session,
            recovery: true,
          });
        }
        await vi.waitFor(() => expect(term.renderedText()).toContain("replacement history"));
        expect(loadHistory).toHaveBeenCalledTimes(source === "event" ? 3 : 2);
        stalled.resolve({
          sessionInfo: prior,
          messages: [{ role: "assistant", content: "stale result" }],
        });
        term.emitInput("after rotation");
        term.emitInput("\r");
        await vi.waitFor(() =>
          expect(ctrl.sendChat).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              sessionKey: session,
              sessionId: latest.sessionId,
              message: "after rotation",
            }),
          ),
        );
        expect(term.renderedText()).not.toContain("stale result");
      } finally {
        stalled.resolve({});
        term.emitInput("\u0003");
        term.emitInput("\u0003");
        await run;
      }
    },
  );

  it("exits cleanly on Ctrl+C during pending background hydration with zero unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { ctrl, runPromise, term } = await startTui("agent:main:main");

      ctrl.backend.onConnected?.();
      await vi.waitFor(() => {
        expect(ctrl.backend.listAgents).toHaveBeenCalledOnce();
      });
      ctrl.resolveAgents();
      await vi.waitFor(() => {
        expect(ctrl.backend.loadHistory).toHaveBeenCalledOnce();
        expect(ctrl.backend.listQuestions).toHaveBeenCalledOnce();
        expect(ctrl.backend.listPluginApprovals).toHaveBeenCalledOnce();
        expect(ctrl.backend.listTaskSuggestions).toHaveBeenCalledOnce();
      });
      term.emitInput("\u0003");
      term.emitInput("\u0003");

      await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
      ctrl.historyGate.reject(new Error("late history error"));
      ctrl.questionsGate.reject(new Error("late questions error"));
      ctrl.approvalsGate.reject(new Error("late approvals error"));
      ctrl.suggestionsGate.reject(new Error("late suggestions error"));
      await delay(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("cancels an unfinished tool download on exit", async () => {
    const ensureTool = vi.spyOn(toolsManager, "ensureTool").mockImplementation(
      async (_tool, signal) =>
        await new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve(undefined), { once: true });
        }),
    );
    const { runPromise, term } = await startTui("agent:main:main");
    await vi.waitFor(() => expect(ensureTool).toHaveBeenCalledOnce());
    term.emitInput("\u0003");
    term.emitInput("\u0003");
    await runPromise;
    expect(ensureTool.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(term.stopped).toBe(true);
  });

  it("stays responsive and sends messages when background metadata RPCs fail", async () => {
    const { ctrl, runPromise, term } = await startTui("agent:main:main");

    ctrl.backend.onConnected?.();
    await vi.waitFor(() => {
      expect(ctrl.backend.listAgents).toHaveBeenCalledOnce();
    });
    ctrl.resolveAgents();
    await vi.waitFor(() => {
      expect(ctrl.backend.listQuestions).toHaveBeenCalledOnce();
      expect(ctrl.backend.listPluginApprovals).toHaveBeenCalledOnce();
      expect(ctrl.backend.listTaskSuggestions).toHaveBeenCalledOnce();
      expect(ctrl.backend.loadHistory).toHaveBeenCalledOnce();
    });
    ctrl.questionsGate.reject(new Error("questions timeout"));
    ctrl.approvalsGate.reject(new Error("approvals timeout"));
    ctrl.suggestionsGate.reject(new Error("suggestions timeout"));
    ctrl.resolveMainHistory();

    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("local ready");
    });
    await vi.waitFor(() => {
      expect(ctrl.backend.listCommands).toHaveBeenCalledOnce();
    });
    ctrl.commandsGate.reject(new Error("commands timeout"));

    term.emitInput("still works after metadata errors");
    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(ctrl.sendChat).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: "agent:main:main",
          message: "still works after metadata errors",
        }),
      );
    });

    term.emitInput("\u0004");
    await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
  });

  it("declines startup queueing for global-scope sessions and preserves the draft in the editor", async () => {
    const ctrl = createControlledBackend();
    const runPromise = runTui({
      backend: ctrl.backend,
      config: { session: { scope: "global" } },
    });

    await vi.waitFor(() => {
      expect(terminalRef.current?.started).toBe(true);
    });
    const term = terminalRef.current!;

    term.emitInput("global scope draft");
    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("local runtime not ready — message not sent");
    });
    expect(term.renderedText()).not.toContain("queued — will send once connected");

    term.emitInput("\u0003");
    term.emitInput("\u0004");
    await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
    expect(ctrl.sendChat).not.toHaveBeenCalled();
  });

  it("restores queued startup prompt to its original conversation editor after /session switch", async () => {
    const workHistoryGate = createDeferredCore<unknown>();
    let historyCalls = 0;
    const ctrl = createControlledBackend({
      loadHistory: vi.fn((params) => {
        historyCalls += 1;
        if (params.sessionKey === "agent:main:work") {
          return workHistoryGate.promise;
        }
        return ctrl.historyGate.promise;
      }),
    });
    const runPromise = runTui({
      backend: ctrl.backend,
      config: {},
      session: "agent:main:work",
    });

    await vi.waitFor(() => {
      expect(terminalRef.current?.started).toBe(true);
    });
    const term = terminalRef.current!;

    term.emitInput("work prompt");
    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("queued — will send once connected");
    });

    term.emitInput("/session agent:main:other");
    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("session other");
    });

    ctrl.backend.onConnected?.();
    await vi.waitFor(() => {
      expect(ctrl.backend.listAgents).toHaveBeenCalledOnce();
    });
    ctrl.resolveAgents();
    await vi.waitFor(() => {
      expect(historyCalls).toBeGreaterThanOrEqual(1);
    });
    ctrl.historyGate.resolve({
      messages: [],
      sessionId: "sess-other",
      sessionInfo: { key: "agent:main:other", sessionId: "sess-other" },
    });

    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("local ready");
    });
    expect(ctrl.sendChat).not.toHaveBeenCalled();

    term.emitInput("\r");
    await delay(20);
    expect(ctrl.sendChat).not.toHaveBeenCalled();

    const writesBeforeWorkReturn = term.writes.length;
    term.emitInput("/session agent:main:work");
    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(ctrl.backend.loadHistory).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: "agent:main:work" }),
      );
    });
    workHistoryGate.resolve({
      messages: [],
      sessionId: "sess-work",
      sessionInfo: { key: "agent:main:work", sessionId: "sess-work" },
    });
    await vi.waitFor(() => {
      const renderedAfterReturn = stripVTControlCharacters(
        term.writes.slice(writesBeforeWorkReturn).join(""),
      );
      expect(renderedAfterReturn).toContain("session work");
      expect(renderedAfterReturn).toContain("work prompt");
    });

    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(ctrl.sendChat).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: "agent:main:work",
          message: "work prompt",
        }),
      );
    });

    term.emitInput("\u0004");
    await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
  });

  it("discards a late remembered-session preview after explicit selection", async () => {
    const readGate = createDeferredCore<string | null>();
    const readSpy = vi
      .spyOn(tuiLastSession, "readTuiLastSessionKey")
      .mockReturnValue(readGate.promise);
    try {
      const state = {
        currentAgentId: "main",
        currentSessionKey: "agent:main:main",
        sessionGeneration: 0,
      };
      const restore = createTuiLastSessionRestore({
        explicitSession: false,
        state,
        buildScopeKey: () => "scope:main",
        resolveSelection: (raw, agentId) => ({ key: raw, agentId }),
        describeSession: vi.fn(async () => ({ session: null })),
        ownsConnection: () => true,
      });

      const previewPromise = restore.preview();
      state.currentSessionKey = "agent:main:other";
      state.sessionGeneration += 1;
      restore.supersede();
      readGate.resolve("agent:main:saved");
      await previewPromise;

      expect(restore.pending).toBe(false);
      expect(restore.provisionalSessionKey).toBeNull();
      expect(restore.hasRememberedCandidate).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
  });

  it("discards a late remembered-session preview even on same-session explicit selection", async () => {
    const readGate = createDeferredCore<string | null>();
    const readSpy = vi
      .spyOn(tuiLastSession, "readTuiLastSessionKey")
      .mockReturnValue(readGate.promise);
    try {
      const state = {
        currentAgentId: "main",
        currentSessionKey: "agent:main:main",
        sessionGeneration: 0,
      };
      const restore = createTuiLastSessionRestore({
        explicitSession: false,
        state,
        buildScopeKey: () => "scope:main",
        resolveSelection: (raw, agentId) => ({ key: raw, agentId }),
        describeSession: vi.fn(async () => ({ session: null })),
        ownsConnection: () => true,
      });

      const previewPromise = restore.preview();
      restore.supersede();
      readGate.resolve("agent:main:saved");
      await previewPromise;

      expect(restore.pending).toBe(false);
      expect(restore.provisionalSessionKey).toBeNull();
      expect(restore.hasRememberedCandidate).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
  });

  async function checkQueuedStop(draft: string, input: string) {
    const { ctrl, runPromise, term } = await startTui("agent:main:work");

    term.emitInput(draft);
    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("queued — will send once connected");
    });

    const writesBeforeStop = term.writes.length;
    term.emitInput(input);
    term.emitInput("\r");
    await vi.waitFor(() => {
      const renderedAfterStop = stripVTControlCharacters(
        term.writes.slice(writesBeforeStop).join(""),
      );
      expect(renderedAfterStop).toContain("canceled queued message");
      expect(renderedAfterStop).toContain(draft);
    });

    ctrl.backend.onConnected?.();
    await vi.waitFor(() => {
      expect(ctrl.backend.listAgents).toHaveBeenCalledOnce();
    });
    ctrl.resolveAgents();
    await vi.waitFor(() => {
      expect(ctrl.backend.loadHistory).toHaveBeenCalledOnce();
    });
    ctrl.historyGate.resolve({
      messages: [],
      sessionId: "sess-work",
      sessionInfo: { key: "agent:main:work", sessionId: "sess-work" },
    });

    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("local ready");
    });
    expect(ctrl.sendChat).not.toHaveBeenCalled();

    term.emitInput("\u0003");
    term.emitInput("\u0004");
    await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
    expect(ctrl.sendChat).not.toHaveBeenCalled();
  }

  it("cancels a startup-queued prompt on /stop and restores it without sending when history loads", async () => {
    await checkQueuedStop("hello", "/stop");
  });

  it("cancels a startup-queued prompt on multiline /stop and restores it without sending", async () => {
    await checkQueuedStop(
      "queued before multiline stop",
      "\u001b[200~/stop\nplease stop\u001b[201~",
    );
  });

  it("deduplicates concurrent preview and restore remembered-session reads", async () => {
    const readGate = createDeferredCore<string | null>();
    const readSpy = vi
      .spyOn(tuiLastSession, "readTuiLastSessionKey")
      .mockReturnValue(readGate.promise);
    try {
      const state = {
        currentAgentId: "main",
        currentSessionKey: "agent:main:main",
        sessionGeneration: 0,
      };
      const describeSession = vi.fn(async () => ({
        session: { key: "agent:main:saved", sessionId: "sess-saved" },
      }));
      const applySelection = vi.fn();
      const restore = createTuiLastSessionRestore({
        explicitSession: false,
        state,
        buildScopeKey: () => "scope:main",
        resolveSelection: (raw, agentId) => ({ key: raw, agentId }),
        describeSession,
        ownsConnection: () => true,
      });

      const previewPromise = restore.preview();
      const restorePromise = restore.restore(1, applySelection);
      expect(readSpy).toHaveBeenCalledTimes(1);

      readGate.resolve("agent:main:saved");
      await Promise.all([previewPromise, restorePromise]);

      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(describeSession).toHaveBeenCalledOnce();
      expect(state.currentSessionKey).toBe("agent:main:saved");
    } finally {
      readSpy.mockRestore();
    }
  });

  it("warms remembered-session lookup without setting provisional label until preview runs", async () => {
    const readGate = createDeferredCore<string | null>();
    const readSpy = vi
      .spyOn(tuiLastSession, "readTuiLastSessionKey")
      .mockReturnValue(readGate.promise);
    try {
      const state = {
        currentAgentId: "main",
        currentSessionKey: "agent:main:main",
        sessionGeneration: 0,
      };
      let scopeKey = "scope:initial";
      const restore = createTuiLastSessionRestore({
        explicitSession: false,
        state,
        buildScopeKey: () => scopeKey,
        resolveSelection: (raw, agentId) => ({ key: raw, agentId }),
        describeSession: vi.fn(async () => ({ session: null })),
        ownsConnection: () => true,
      });

      restore.warm();
      expect(readSpy).toHaveBeenCalledTimes(1);
      readGate.resolve("agent:main:saved");
      await delay(0);

      expect(restore.provisionalSessionKey).toBeNull();
      expect(restore.hasRememberedCandidate).toBe(true);

      scopeKey = "scope:resolved-different";
      expect(restore.hasRememberedCandidate).toBe(false);

      scopeKey = "scope:initial";
      await restore.preview();
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(restore.provisionalSessionKey).toBe("agent:main:saved");
    } finally {
      readSpy.mockRestore();
    }
  });

  it("treats returning Home remembered key as non-candidate while preserving global alias guard", async () => {
    const readSpy = vi
      .spyOn(tuiLastSession, "readTuiLastSessionKey")
      .mockImplementation(async ({ scopeKey }) =>
        scopeKey === "scope:home" ? "agent:main:main" : "global",
      );
    try {
      const state = {
        currentAgentId: "main",
        currentSessionKey: "agent:main:main",
        sessionGeneration: 0,
      };
      let scopeKey = "scope:home";
      const restore = createTuiLastSessionRestore({
        explicitSession: false,
        state,
        buildScopeKey: () => scopeKey,
        resolveSelection: (raw, agentId) => ({
          key: raw === "global" ? "agent:main:main" : raw,
          agentId,
        }),
        describeSession: vi.fn(async () => ({ session: null })),
        ownsConnection: () => true,
      });

      await restore.preview();
      expect(restore.provisionalSessionKey).toBeNull();
      expect(restore.hasRememberedCandidate).toBe(false);

      scopeKey = "scope:global";
      await restore.preview();
      expect(restore.provisionalSessionKey).toBeNull();
      expect(restore.hasRememberedCandidate).toBe(true);
    } finally {
      readSpy.mockRestore();
    }
  });

  it("prevents a slower stale-scope warm read from clobbering a newer resolved scope", async () => {
    const gateA = createDeferredCore<string | null>();
    const gateB = createDeferredCore<string | null>();
    const readSpy = vi
      .spyOn(tuiLastSession, "readTuiLastSessionKey")
      .mockImplementation(({ scopeKey }) =>
        scopeKey === "scope:a" ? gateA.promise : gateB.promise,
      );
    try {
      const state = {
        currentAgentId: "main",
        currentSessionKey: "agent:main:main",
        sessionGeneration: 0,
      };
      let scopeKey = "scope:a";
      const restore = createTuiLastSessionRestore({
        explicitSession: false,
        state,
        buildScopeKey: () => scopeKey,
        resolveSelection: (raw, agentId) => ({ key: raw, agentId }),
        describeSession: vi.fn(async () => ({ session: null })),
        ownsConnection: () => true,
      });

      restore.warm();
      scopeKey = "scope:b";
      const previewB = restore.preview();
      gateB.resolve("agent:main:saved-b");
      await previewB;
      expect(restore.provisionalSessionKey).toBe("agent:main:saved-b");
      expect(restore.hasRememberedCandidate).toBe(true);

      gateA.resolve("agent:main:saved-a");
      await delay(0);

      expect(restore.hasRememberedCandidate).toBe(true);
      await restore.preview();
      expect(readSpy).toHaveBeenCalledTimes(2);
      expect(restore.provisionalSessionKey).toBe("agent:main:saved-b");
    } finally {
      readSpy.mockRestore();
    }
  });

  it("follows env.vars.OPENCLAW_CONFIG_PATH redirect in fallback config loading", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-tui-redirect-"));
    const pointerPath = path.join(dir, "openclaw.json");
    const targetPath = path.join(dir, "target.json");
    await fs.writeFile(
      pointerPath,
      JSON.stringify({
        env: { vars: { OPENCLAW_CONFIG_PATH: targetPath } },
        agents: { defaults: { verboseDefault: "off" } },
      }),
    );
    await fs.writeFile(
      targetPath,
      JSON.stringify({
        agents: { defaults: { verboseDefault: "full" } },
      }),
    );
    const ctrl = createControlledBackend();
    clearRuntimeConfigSnapshot();
    try {
      await withEnvAsync({ OPENCLAW_CONFIG_PATH: undefined, OPENCLAW_STATE_DIR: dir }, async () => {
        const runPromise = runTui({
          backend: ctrl.backend,
          session: "agent:main:main",
        });

        await vi.waitFor(() => {
          expect(terminalRef.current?.started).toBe(true);
        });
        expect(process.env.OPENCLAW_CONFIG_PATH).toBe(targetPath);
        expect(getRuntimeConfigSnapshot()?.agents?.defaults?.verboseDefault).toBe("full");

        terminalRef.current!.emitInput("\u0004");
        await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
      });
    } finally {
      clearRuntimeConfigSnapshot();
      await closeOpenClawStateDatabaseAsync();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("stops startup queueing after an initial connect error before first connection", async () => {
    const { ctrl, runPromise, term } = await startTui("agent:main:main");

    ctrl.backend.onConnectError?.(new Error("connect ECONNREFUSED 127.0.0.1:18789"));
    term.emitInput("offline draft");
    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("local runtime not ready — message not sent");
    });
    expect(term.renderedText()).not.toContain("queued — will send once connected");

    term.emitInput("\u0003");
    term.emitInput("\u0004");
    await expect(runPromise).resolves.toEqual({ exitReason: "exit" });
    expect(ctrl.sendChat).not.toHaveBeenCalled();
  });

  it("preserves canonical multiline /stop admission while a send is pending", () => {
    expect(isAbortRequestText("/stop\nplease stop")).toBe(true);
    expect(
      resolveTuiChatSubmitAdmission({
        isConnected: true,
        historyLoaded: true,
        activeChatRunId: null,
        pendingSubmit: { phase: "accepted", runId: "run-1", draftText: null },
        message: "/stop\nplease stop",
        transition: { active: null, boundary: null, epoch: 0 },
        allowDuringPending: false,
      }),
    ).toEqual({ status: "allowed" });
  });
});

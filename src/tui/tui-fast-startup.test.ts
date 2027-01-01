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
import { ChatLog } from "./components/chat-log.js";
import type { TuiAgentsList, TuiBackend } from "./tui-backend.js";
import { TUI_MAX_PENDING_IMAGES } from "./tui-image-attachments.js";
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

function startBufferedPaste(term: InstanceType<typeof FakeTerminal>, mime: string) {
  const b64 = (value: string) => Buffer.from(value).toString("base64");
  const packet = (body: string) => term.emitInput(`\u001b]5522;type=read:status=${body}\u001b\\`);
  const pw = b64("paste");
  packet(`OK:pw=${pw}`);
  packet(`DATA:mime=${b64(".")}:pw=${pw};${b64(mime)}`);
  return {
    finishTypes() {
      packet(`DONE:pw=${pw}`);
      expect(term.writes.some((value) => value.includes("type=read:id=oc-1:"))).toBe(true);
    },
    deliver(body: string) {
      packet("OK:id=oc-1");
      packet(`DATA:id=oc-1:mime=${b64(mime)};${body}`);
      packet("DONE:id=oc-1");
    },
  };
}

async function expectLoadingHistory(term: InstanceType<typeof FakeTerminal>) {
  const offset = term.writes.length;
  term.emitResize(term.columns - 1);
  await vi.waitFor(() => {
    const text = stripVTControlCharacters(term.writes.slice(offset).join(""));
    expect(text).toContain("loading session history");
    expect(text).not.toContain("subscribing to session events");
  });
}

function createControlledBackend(overrides: Partial<TuiBackend> = {}) {
  const agentsGate = createDeferredCore<TuiAgentsList>();
  const historyGate = createDeferredCore<unknown>();
  const questionsGate = createDeferredCore<{ questions: [] }>();
  const approvalsGate = createDeferredCore<unknown[]>();
  const suggestionsGate = createDeferredCore<[]>();
  const commandsGate = createDeferredCore<[]>();
  const sendChat = vi.fn<TuiBackend["sendChat"]>(async ({ runId }) => ({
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

async function startTui(session?: string, submitBurstWindowMs?: number) {
  const ctrl = createControlledBackend();
  const runPromise = runTui({ backend: ctrl.backend, config: {}, session, submitBurstWindowMs });
  await vi.waitFor(() => {
    expect(terminalRef.current?.started).toBe(true);
  });
  return { ctrl, runPromise, term: terminalRef.current! };
}

async function startGatewayTui(
  ctrl: ReturnType<typeof createControlledBackend>,
  options: Pick<Parameters<typeof runTui>[0], "session" | "message" | "submitBurstWindowMs">,
) {
  connectGateway.mockResolvedValueOnce(ctrl.backend);
  const run = runTui({ config: {}, ...options });
  await vi.waitFor(() => expect(ctrl.backend.start).toHaveBeenCalledOnce());
  const term = terminalRef.current!;
  return {
    term,
    close: () => {
      if (!term.stopped) {
        term.emitInput("\u0003");
        term.emitInput("\u0003");
      }
      return run;
    },
  };
}

function historyTimeout() {
  return new GatewayClientRequestTimeoutError({
    method: "chat.history",
    timeoutMs: 30_000,
    requestSent: true,
  });
}

async function deferClipboardImage() {
  const clipboard = await import("./tui-clipboard-local.js");
  const pending =
    createDeferredCore<Awaited<ReturnType<typeof clipboard.readLocalClipboardImage>>>();
  vi.spyOn(clipboard, "hasLocalClipboardDisplay").mockReturnValue(true);
  const read = vi.spyOn(clipboard, "readLocalClipboardImage").mockReturnValue(pending.promise);
  const content =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const image = {
    ok: true as const,
    bytes: Buffer.from(content, "base64"),
    mimeType: "image/png" as const,
  };
  return { content, image, pending, read };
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

  it.each(["launch", "queued", "reset", "disconnect", "exit"] as const)(
    "settles a %s submission when a live event replaces opening history",
    async (step) => {
      const session = "agent:main:work";
      const message = "open the work chat";
      const first = createDeferredCore<unknown>();
      const replacement = createDeferredCore<unknown>();
      const loadHistory = vi
        .fn<TuiBackend["loadHistory"]>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValue(replacement.promise);
      const ctrl = createControlledBackend({ loadHistory });
      const { term, close } = await startGatewayTui(ctrl, {
        session,
        message: step === "queued" ? undefined : message,
      });
      try {
        if (step === "queued") {
          term.emitInput(message);
          term.emitInput("\r");
          await vi.waitFor(() => expect(term.renderedText()).toContain("queued — will send"));
        }
        ctrl.backend.onConnected?.();
        ctrl.resolveAgents();
        await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledOnce());
        if (step === "launch") {
          await expectLoadingHistory(term);
          expect(ctrl.sendChat).not.toHaveBeenCalled();
        }
        if (step === "queued" || step === "reset") {
          ctrl.backend.onEvent?.({
            event: "sessions.changed",
            payload:
              step === "reset"
                ? { sessionKey: session, reason: "reset", sessionId: "rotated" }
                : { sessionKey: session, phase: "message" },
          });
        } else {
          ctrl.backend.onEvent?.({
            event: "session.message",
            payload: {
              sessionKey: session,
              sessionId: "work",
              messageId: "reply",
              message: { role: "assistant", content: "earlier result" },
            },
          });
        }
        await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2));
        expect(loadHistory.mock.calls[0]![0].signal?.aborted).toBe(true);
        expect(ctrl.sendChat).not.toHaveBeenCalled();
        if (step === "exit") {
          await close();
        } else if (step === "disconnect") {
          ctrl.backend.onDisconnected?.("lost connection");
        } else if (step === "reset") {
          await vi.waitFor(() => expect(term.renderedText()).toContain("initial message not sent"));
        }
        replacement.resolve({
          sessionId: step === "reset" ? "rotated" : "work",
          messages: [{ role: "assistant", content: "replacement history" }],
        });
        if (step === "launch" || step === "queued") {
          await vi.waitFor(() =>
            expect(ctrl.sendChat).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ sessionKey: session, message }),
            ),
          );
          expect(term.renderedText()).not.toContain("initial message not sent");
          expect(term.renderedText()).not.toContain("queued message restored");
        } else if (step === "reset") {
          await vi.waitFor(() => expect(term.renderedText()).toContain("replacement history"));
        } else {
          expect(loadHistory.mock.calls[1]![0].signal?.aborted).toBe(true);
        }
        first.resolve({ messages: [{ role: "assistant", content: "obsolete reply" }] });
      } finally {
        first.resolve({ messages: [] });
        replacement.resolve({ messages: [] });
        await close();
      }
      expect(ctrl.sendChat).toHaveBeenCalledTimes(step === "launch" || step === "queued" ? 1 : 0);
      expect(term.renderedText()).not.toContain("obsolete reply");
    },
  );

  it.each(["early switch", "pending switch", "return", "parked reset", "reopen"] as const)(
    "keeps an explicit launch in the original chat during a %s",
    async (step) => {
      const first = createDeferredCore<unknown>();
      const replacement = createDeferredCore<unknown>();
      const other = "agent:main:other";
      const session = "agent:main:work";
      const message = "launch for work";
      const loadHistory = vi
        .fn<TuiBackend["loadHistory"]>()
        .mockImplementation(({ sessionKey }) => {
          if (sessionKey === other) {
            return step === "pending switch"
              ? replacement.promise
              : Promise.resolve({ messages: [] });
          }
          return replacement.promise;
        });
      if (step !== "early switch") {
        loadHistory.mockReturnValueOnce(first.promise);
      }
      const ctrl = createControlledBackend({ loadHistory });
      const { term, close } = await startGatewayTui(ctrl, { session, message });
      const select = (key: string) => {
        term.emitInput(`/session ${key}`);
        term.emitInput("\r");
      };
      try {
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(ctrl.backend.listAgents).toHaveBeenCalledOnce());
        if (step === "early switch") {
          select(other);
          await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledOnce());
          ctrl.resolveAgents();
        } else {
          ctrl.resolveAgents();
          await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledOnce());
          select(step === "reopen" ? session : other);
        }
        await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2));
        expect(ctrl.sendChat).not.toHaveBeenCalled();
        if (step === "return" || step === "parked reset") {
          ctrl.backend.onEvent?.({
            event: "sessions.changed",
            payload: {
              reason: "reset",
              sessionKey: step === "parked reset" ? session : "agent:main:unrelated",
              sessionId: "replacement",
            },
          });
          select(session);
          await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(3));
        }
        if (step === "parked reset") {
          const offset = term.writes.length;
          replacement.resolve({
            sessionId: "replacement",
            messages: [{ role: "assistant", content: "after parked reset" }],
          });
          const reopened = () => stripVTControlCharacters(term.writes.slice(offset).join(""));
          await vi.waitFor(() => expect(reopened()).toContain("after parked reset"));
          expect(reopened()).not.toContain("initial message not sent");
          term.emitInput("\u001b[A");
          term.emitInput("!");
          await vi.waitFor(() => expect(reopened()).toContain("!"));
          expect(reopened()).not.toContain(message);
          expect(ctrl.sendChat).not.toHaveBeenCalled();
          return;
        }
        replacement.resolve({ messages: [] });
        if (step === "reopen") {
          await vi.waitFor(() =>
            expect(ctrl.sendChat).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ sessionKey: session, message }),
            ),
          );
          expect(term.renderedText()).not.toContain("initial message not sent");
          return;
        }
        if (step !== "return") {
          await vi.waitFor(() => expect(term.renderedText()).toContain("connected"));
          expect(term.renderedText()).not.toContain("initial message not sent");
          expect(ctrl.sendChat).not.toHaveBeenCalled();
          select(session);
        }
        await vi.waitFor(() => expect(term.renderedText()).toContain("initial message not sent"));
        expect(ctrl.sendChat).not.toHaveBeenCalled();
      } finally {
        first.resolve({ messages: [] });
        replacement.resolve({ messages: [] });
        await close();
      }
    },
  );

  it("carries the launch retry notice when a missing qualified-global session resolves to Home", async () => {
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockRejectedValueOnce(historyTimeout())
      .mockImplementation(async ({ sessionKey }) =>
        sessionKey === "agent:research:global"
          ? { messages: [] }
          : {
              sessionId: "home",
              sessionInfo: { key: sessionKey, sessionId: "home" },
              messages: [{ role: "assistant", content: `history for ${sessionKey}` }],
            },
      );
    const sendGate = createDeferredCore();
    const ctrl = createControlledBackend({ loadHistory });
    const sendChat = ctrl.sendChat.mockImplementation(async ({ runId }) => {
      await sendGate.promise;
      return { runId: runId ?? "run-1", status: "started" };
    });
    const { term, close } = await startGatewayTui(ctrl, {
      session: "agent:research:global",
      message: "Follow up",
    });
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
      sendGate.resolve();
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
      sendGate.resolve();
      await close();
    }
  });

  async function checkLaunchRetry(message: string, recall: boolean) {
    const snapshot = createDeferredCore<unknown>();
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockRejectedValueOnce(historyTimeout())
      .mockImplementationOnce(() => snapshot.promise)
      .mockResolvedValueOnce({
        sessionId: "recovered",
        messages: [
          { role: "user", content: "draft during recovery" },
          { role: "assistant", content: "draft received" },
        ],
      })
      .mockResolvedValueOnce({
        sessionId: "recovered",
        messages: [{ role: "assistant", content: "launch received" }],
      })
      .mockResolvedValueOnce({
        sessionId: "recovered",
        messages: [
          { role: "user", content: message },
          { role: "assistant", content: "history after explicit resend" },
        ],
      })
      .mockImplementation(async ({ sessionKey }) => ({
        sessionId: "recovered",
        sessionInfo: { key: sessionKey, sessionId: "recovered" },
        messages: [{ role: "assistant", content: `history for ${sessionKey}` }],
      }));
    const ctrl = createControlledBackend({ loadHistory });
    const session = "agent:main:main";
    const { term, close } = await startGatewayTui(ctrl, {
      session,
      message,
      ...(recall ? { submitBurstWindowMs: 50 } : {}),
    });
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => {
        expect(term.renderedText()).toContain("initial message not sent");
        expect(term.renderedText()).toContain("session history unavailable");
      });
      ctrl.backend.onGap?.({ expected: 4, received: 6 });
      expect(loadHistory).toHaveBeenCalledOnce();
      term.emitInput("draft during recovery");
      await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2), { timeout: 3_000 });
      expect(loadHistory.mock.calls[1]?.[0].recovery).toBe(true);
      expect(ctrl.sendChat).not.toHaveBeenCalled();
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
        expect(term.renderedText()).toContain("draft during recovery");
      });
      expect(ctrl.sendChat).not.toHaveBeenCalled();
      const beforeDraft = term.writes.length;
      term.emitInput("\r");
      if (recall) {
        term.emitInput("\u001b[A");
        term.emitInput("\r");
      }
      await vi.waitFor(() =>
        expect(ctrl.sendChat).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionKey: session, message: "draft during recovery" }),
        ),
      );
      await vi.waitFor(() => expect(term.renderedText()).toContain("draft received"));
      expect(loadHistory).toHaveBeenCalledTimes(3);
      expect(loadHistory.mock.calls[2]?.[0].recovery).toBeUndefined();
      expect(ctrl.sendChat).toHaveBeenCalledOnce();
      expect(stripVTControlCharacters(term.writes.slice(beforeDraft).join(""))).toContain(
        "initial message not sent",
      );

      if (recall) {
        term.emitInput("\u001b[A");
        await vi.waitFor(() => expect(term.renderedText()).toContain(message));
        for (const restore of ["\u001b[B", "\x1f"]) {
          term.emitInput("\x01");
          const browse = term.writes.length;
          term.emitInput("\u001b[A");
          await vi.waitFor(() =>
            expect(stripVTControlCharacters(term.writes.slice(browse).join(""))).toContain(
              "draft during recovery",
            ),
          );
          const back = term.writes.length;
          term.emitInput(restore);
          await vi.waitFor(() =>
            expect(stripVTControlCharacters(term.writes.slice(back).join(""))).toContain(message),
          );
        }
        expect(ctrl.sendChat).toHaveBeenCalledOnce();
      } else {
        term.emitInput(message);
      }
      const beforeResend = term.writes.length;
      term.emitInput("\r");
      await vi.waitFor(() => {
        const output = stripVTControlCharacters(term.writes.slice(beforeResend).join(""));
        expect(output).toContain("launch received");
        expect(output).not.toContain("initial message not sent");
      });
      const beforeToggle = term.writes.length;
      term.emitInput("\x14");
      await vi.waitFor(() => {
        const output = stripVTControlCharacters(term.writes.slice(beforeToggle).join(""));
        expect(output).toContain("history after explicit resend");
        expect(output).toContain("gateway event gap: expected 4, got 6");
        expect(output).not.toContain("initial message not sent");
      });
      expect(ctrl.sendChat).toHaveBeenCalledTimes(2);
      expect(ctrl.sendChat).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ sessionKey: session, message }),
      );
      expect(ctrl.backend.createSession).not.toHaveBeenCalled();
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
      expect(ctrl.sendChat).toHaveBeenCalledTimes(2);
    } finally {
      await close();
    }
  }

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

  it("keeps the launch retry notice until the withheld message is sent, then retires it", async () => {
    await checkLaunchRetry("withheld at launch", false);
  });

  it("recalls a withheld launch command as chat input only on request", async () => {
    await checkLaunchRetry("/new", true);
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
    const { term, close } = await startGatewayTui(ctrl, { session: "agent:main:main" });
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
      const offset = term.writes.length;
      term.emitResize(term.columns - 1);
      await vi.waitFor(() => {
        const screen = stripVTControlCharacters(term.writes.slice(offset).join(""));
        expect(screen).toContain("gateway disconnected");
        expect(screen).not.toContain("loading session history");
        expect(screen).not.toContain("session history unavailable");
      });
      vi.useFakeTimers();
      term.emitInput("\x14");
      await vi.advanceTimersByTimeAsync(0);
      expect(loadHistory).toHaveBeenCalledTimes(2);
      ctrl.backend.onConnected?.();
      await vi.advanceTimersByTimeAsync(500);
      expect(term.renderedText()).toContain("history for agent:main:recover");
      expect(term.renderedText()).toContain("gateway reconnected | idle");
      const afterReconnect = term.writes.length;
      await vi.advanceTimersByTimeAsync(4_000);
      const redraw = stripVTControlCharacters(term.writes.slice(afterReconnect).join(""));
      expect(redraw).toMatch(/\bconnected \| idle/u);
      expect(redraw).not.toContain("gateway connected | idle");
      expect(loadHistory).toHaveBeenCalledTimes(3);
      expect(ctrl.sendChat).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await close();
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
    const { ctrl, runPromise, term } = await startTui("agent:main:main", 50);

    term.emitInput("cancel before connect");
    term.emitInput("\r");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("queued — will send once connected");
    });

    term.emitInput("/help");
    term.emitInput("\r");
    term.emitInput("\x1b");
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("canceled queued message");
    });
    await vi.waitFor(() => {
      expect(term.renderedText()).toContain("Slash commands:");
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

  it("applies Ctrl+T to local opening history without cancelling the launch message", async () => {
    const ctrl = createControlledBackend();
    const message = "local request";
    const session = "agent:main:work";
    const run = runTui({ backend: ctrl.backend, config: {}, session, message });
    await vi.waitFor(() => expect(ctrl.backend.start).toHaveBeenCalledOnce());
    const term = terminalRef.current!;
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      const load = vi.mocked(ctrl.backend.loadHistory);
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
      term.emitInput("\x14");
      expect(load).toHaveBeenCalledOnce();
      expect(load.mock.calls[0]?.[0].signal?.aborted).toBe(false);
      expect(ctrl.sendChat).not.toHaveBeenCalled();
      ctrl.historyGate.resolve({
        messages: [
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "local thinking marker" },
              { type: "text", text: "local history" },
            ],
          },
        ],
      });
      await vi.waitFor(() =>
        expect(ctrl.sendChat).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionKey: session, message }),
        ),
      );
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(term.renderedText()).toContain("local thinking marker"));
      expect(term.renderedText()).not.toContain("initial message not sent");
    } finally {
      ctrl.resolveMainHistory();
      term.emitInput("\u0003");
      term.emitInput("\u0003");
      await run;
    }
  });

  it.each(["loading", "unavailable"] as const)(
    "applies Ctrl+T while history is %s without restarting recovery",
    async (phase) => {
      const first = createDeferredCore<unknown>();
      const recovered = createDeferredCore<unknown>();
      const manual = phase === "unavailable";
      const attempts = manual ? 2 : 1;
      const loadHistory = vi.fn<TuiBackend["loadHistory"]>();
      if (manual) {
        loadHistory.mockRejectedValueOnce(new Error("history read refused"));
      }
      loadHistory
        .mockImplementationOnce(() => first.promise)
        .mockImplementation(() => recovered.promise);
      const ctrl = createControlledBackend({ loadHistory });
      const { term, close } = await startGatewayTui(ctrl, {
        session: "agent:main:main",
        message: "withheld",
      });
      try {
        ctrl.resolveAgents();
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledOnce());
        if (manual) {
          await vi.waitFor(() =>
            expect(term.renderedText()).toContain("session history unavailable"),
          );
        }
        term.emitInput("\x14");
        await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(attempts));
        expect(loadHistory.mock.calls[attempts - 1]?.[0].recovery).toBeUndefined();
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
        expect(loadHistory).toHaveBeenCalledTimes(attempts);
        await vi.advanceTimersByTimeAsync(1);
        expect(loadHistory).toHaveBeenCalledTimes(attempts + 1);
        term.emitInput("\x14");
        expect(loadHistory.mock.calls[attempts]?.[0].recovery).toBe(true);
        expect(loadHistory.mock.calls[attempts]?.[0].signal?.aborted).toBe(false);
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
        expect(loadHistory).toHaveBeenCalledTimes(attempts + 1);
        expect(term.renderedText()).toContain("visible thinking marker");
        expect(term.renderedText()).toContain("recovered answer");
        expect(ctrl.sendChat).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        await close();
      }
    },
  );

  it.each([
    { retryAfterMs: 0, remaining: 0, callsBeforeDeadline: 4 },
    { retryAfterMs: 1_000, remaining: 500, callsBeforeDeadline: 3 },
    { retryAfterMs: 120_000, remaining: 119_500, callsBeforeDeadline: 3 },
  ])(
    "drops local backoff on replacement but keeps the $retryAfterMs ms Gateway retry floor",
    async ({ retryAfterMs, remaining, callsBeforeDeadline }) => {
      const session = "agent:main:replaceable";
      const offline = createDeferredCore<unknown>();
      const timeout = historyTimeout();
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
      const { term, close } = await startGatewayTui(ctrl, { session });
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
        await close();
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
      const { term, close } = await startGatewayTui(ctrl, { session });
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
        await close();
      }
    },
  );

  const reconnectCases = [
    "same",
    "reopen",
    "replaced",
    "reset",
    "legacy reset",
    "live same",
    "live reset",
  ] as const;
  it.each(reconnectCases)(
    "keeps queued input with its original chat after reconnect (%s)",
    async (chat) => {
      const session = "agent:main:main";
      const sessionId = chat === "replaced" ? "replacement" : "prior";
      const same = chat === "same" || chat === "live same" || chat === "reopen";
      const live = chat === "live same" || chat === "live reset";
      const original = {
        key: session,
        sessionId: "prior",
        effectiveQueueMode: "followup",
        ...(chat === "legacy reset" ? {} : { lifecycleRevision: "first" }),
      };
      const reconnect = createDeferredCore<unknown>();
      const stale = createDeferredCore<unknown>();
      const current = createDeferredCore<unknown>();
      const loadHistory = vi
        .fn<TuiBackend["loadHistory"]>()
        .mockResolvedValueOnce({ sessionInfo: original, messages: [] })
        .mockImplementationOnce(() => reconnect.promise);
      if (live) {
        loadHistory.mockImplementationOnce(() => stale.promise);
      }
      loadHistory.mockImplementation(() => current.promise);
      const ctrl = createControlledBackend({ loadHistory });
      ctrl.sendChat.mockImplementation(async ({ runId }) => ({
        runId: runId ?? "accepted",
        status: "started",
      }));
      const { term, close } = await startGatewayTui(ctrl, { session });
      try {
        ctrl.resolveAgents();
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
        term.emitInput("first");
        term.emitInput("\r");
        await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
        if (!live && chat !== "replaced") {
          ctrl.backend.onEvent?.({
            event: "chat",
            payload: {
              sessionKey: session,
              runId: ctrl.sendChat.mock.calls[0]![0].runId,
              state: "delta",
              message: { role: "assistant", content: "partial" },
            },
          });
        }
        term.emitInput("follow-up");
        term.emitInput("\r");
        await vi.waitFor(() => expect(term.renderedText()).toContain("Queued (1)"));
        ctrl.backend.onDisconnected?.("lost connection");
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2));
        if (chat === "same") {
          await expectLoadingHistory(term);
          expect(ctrl.sendChat).toHaveBeenCalledOnce();
        }
        if (chat === "reopen") {
          term.emitInput("/session " + session);
          term.emitInput("\r");
          await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(3));
          expect(loadHistory.mock.calls[1]?.[0].signal?.aborted).toBe(true);
          reconnect.resolve({ messages: [] });
          vi.useFakeTimers();
        } else {
          vi.useFakeTimers();
          reconnect.reject(historyTimeout());
          await vi.advanceTimersByTimeAsync(2_500);
        }
        expect(loadHistory).toHaveBeenCalledTimes(3);
        const runId = ctrl.sendChat.mock.calls[0]![0].runId;
        const inputReceipts = [{ runId, state: "consumed", consumedByEventId: "input-1" }];
        if (live) {
          expect(loadHistory.mock.calls[2]?.[0].inputRunIds).toEqual([runId]);
          ctrl.backend.onEvent?.({
            event: "sessions.changed",
            payload: { sessionKey: session, agentId: "main", sessionId: "prior", reason: "new" },
          });
          expect(loadHistory.mock.calls[2]?.[0].signal?.aborted).toBe(true);
          if (!same) {
            stale.reject(new Error("obsolete chat"));
          }
          await vi.advanceTimersByTimeAsync(0);
          expect(ctrl.sendChat).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(3_999);
          expect(loadHistory).toHaveBeenCalledTimes(3);
          await vi.advanceTimersByTimeAsync(1);
          expect(loadHistory).toHaveBeenCalledTimes(4);
          expect(ctrl.sendChat).toHaveBeenCalledOnce();
          if (same) {
            stale.resolve({ sessionInfo: original, messages: [], inputReceipts });
          }
          expect(term.renderedText()).not.toContain("obsolete chat");
        }
        current.resolve({
          sessionInfo: { ...original, sessionId, lifecycleRevision: same ? "first" : "second" },
          messages: [{ role: "assistant", content: "recovered history" }],
          ...(live ? { inputReceipts } : {}),
        });
        await vi.waitFor(() => expect(term.renderedText()).toContain("recovered history"));
        expect(ctrl.sendChat.mock.calls[0]![0].signal?.aborted).toBe(!same);
        if (!same) {
          expect(ctrl.sendChat).toHaveBeenCalledOnce();
          expect(term.renderedText()).toContain("Queued (1) · Paused");
          term.emitInput("\u0018");
          term.emitInput("\u0013");
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(ctrl.sendChat).toHaveBeenCalledTimes(2);
        expect(ctrl.sendChat).toHaveBeenLastCalledWith(
          expect.objectContaining({ sessionKey: session, sessionId, message: "follow-up" }),
        );
      } finally {
        stale.resolve({ messages: [] });
        current.resolve({ messages: [] });
        vi.useRealTimers();
        await close();
      }
    },
  );

  it.each([
    ["launch", "/help"],
    ["requeued", "/help"],
    ["launch", "/browser-setup inspect"],
    ["paste", "/browser-setup inspect"],
    ["deferred", "/browser-setup inspect"],
    ["deferred", "/new"],
    ["retyped", "/new"],
    ["edited", "/new"],
    ["send now", "/new"],
    ["late text", "/new"],
    ["queued", "hold this prompt"],
  ] as const)(
    "offers explicit recall when a reset cancels a held %s message (%s)",
    async (source, input) => {
      const cancelPaste = source === "paste" || source === "deferred";
      const message = cancelPaste && input !== "/new" ? `${input}\nmore` : input;
      const session = "agent:main:main";
      const held = createDeferredCore<never>();
      const ctrl = createControlledBackend();
      ctrl.sendChat.mockReturnValueOnce(held.promise);
      const { term, close } = await startGatewayTui(ctrl, {
        session,
        message: source === "queued" ? undefined : message,
      });
      try {
        if (source === "queued") {
          term.emitInput(message);
          term.emitInput("\r");
          await vi.waitFor(() => expect(term.renderedText()).toContain("queued — will send"));
        }
        ctrl.backend.onConnected?.();
        ctrl.resolveAgents();
        ctrl.resolveMainHistory();
        await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
        ctrl.backend.onEvent?.({
          event: "sessions.changed",
          payload: { sessionKey: session, sessionId: "sess-1", reason: "reset" },
        });
        expect(ctrl.sendChat.mock.calls[0]![0].signal?.aborted).toBe(true);
        held.reject(new DOMException("canceled", "AbortError"));
        await vi.waitFor(() => expect(term.renderedText()).toContain("Press ↑"));
        const recall = async () => {
          const beforeRecall = term.writes.length;
          term.emitInput("\u001b[A");
          await vi.waitFor(() => {
            const output = stripVTControlCharacters(term.writes.slice(beforeRecall).join(""));
            for (const line of message.split("\n")) {
              expect(output).toContain(line);
            }
            expect(output).not.toContain("Press ↑");
          });
        };
        if (source === "requeued") {
          const blocker = createDeferredCore<Awaited<ReturnType<TuiBackend["sendChat"]>>>();
          ctrl.sendChat.mockReturnValueOnce(blocker.promise);
          term.emitInput("blocker");
          term.emitInput("\r");
          await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledTimes(2));
          await recall();
          term.emitInput("\r");
          await vi.waitFor(() => expect(term.renderedText()).toContain("Queued (1)"));
          await recall();
          const reads = vi.mocked(ctrl.backend.loadHistory).mock.calls;
          const beforeAck = reads.length;
          blocker.resolve({ runId: ctrl.sendChat.mock.calls[1]![0].runId!, status: "ok" });
          await vi.waitFor(() => expect(reads.length).toBeGreaterThan(beforeAck));
        } else {
          await recall();
        }
        if (source === "retyped") {
          for (let left = message.length; left > 0; left -= 1) {
            term.emitInput("\u007f");
          }
          term.emitInput(message);
          term.emitInput("\r");
          await vi.waitFor(() => expect(ctrl.backend.createSession).toHaveBeenCalledOnce());
          expect(ctrl.sendChat).toHaveBeenCalledOnce();
          return;
        }
        if (cancelPaste) {
          term.emitInput("\x16");
          if (source === "deferred") {
            term.emitInput("\r");
          }
          term.emitInput("\u001b");
          await vi.waitFor(() =>
            expect(term.renderedText()).toContain("canceled pending image attachment"),
          );
        }
        const prior = source === "requeued" ? 2 : 1;
        expect(ctrl.sendChat).toHaveBeenCalledTimes(prior);
        if (source === "edited" || source === "send now" || source === "requeued") {
          term.emitInput(" ");
        }
        if (source === "send now") {
          term.emitInput("\x18");
          term.emitInput("\x13");
        } else if (source === "late text") {
          const paste = startBufferedPaste(term, "text/plain");
          paste.finishTypes();
          term.emitInput("\r");
          expect(ctrl.sendChat).toHaveBeenCalledTimes(prior);
          paste.deliver(Buffer.from(" suffix").toString("base64"));
        } else {
          term.emitInput("\r");
        }
        await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledTimes(prior + 1));
        expect(ctrl.backend.createSession).not.toHaveBeenCalled();
        expect(ctrl.sendChat.mock.calls[prior]![0]).toMatchObject({
          sessionKey: session,
          message: source === "late text" ? message + " suffix" : message,
        });
      } finally {
        await close();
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

  it.each(["reset", "new"] as const)(
    "reloads an external %s seen first through session metadata without cancelling a newer send",
    async (reason) => {
      const key = "agent:main:main";
      const sessionId = "sess-1";
      const prior = { key, sessionId, lifecycleRevision: "prior", updatedAt: 1 };
      const next = { ...prior, lifecycleRevision: "next", updatedAt: 2 };
      const loadHistory = vi
        .fn<TuiBackend["loadHistory"]>()
        .mockResolvedValueOnce({
          sessionInfo: prior,
          messages: [{ role: "assistant", content: "prior history" }],
        })
        .mockResolvedValue({
          sessionInfo: next,
          messages: [{ role: "assistant", content: "new history" }],
        });
      const ctrl = createControlledBackend({
        loadHistory,
        describeSession: vi.fn(async () => ({ session: next })),
      });
      ctrl.sendChat.mockImplementation(async ({ runId }) => ({
        runId: runId ?? "accepted",
        status: "started",
      }));
      const ack = createDeferredCore<Awaited<ReturnType<TuiBackend["sendChat"]>>>();
      if (reason === "new") {
        ctrl.sendChat.mockReturnValueOnce(ack.promise);
      }
      const { term, close } = await startGatewayTui(ctrl, { session: key });
      try {
        ctrl.backend.onConnected?.();
        ctrl.resolveAgents();
        await vi.waitFor(() => expect(term.renderedText()).toContain("prior history"));
        term.emitInput("/usage full");
        term.emitInput("\r");
        await vi.waitFor(() => expect(term.renderedText()).toContain("new history"));
        expect(ctrl.backend.describeSession).toHaveBeenCalledOnce();
        term.emitInput("new chat");
        term.emitInput("\r");
        await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
        const signal = ctrl.sendChat.mock.calls[0]![0].signal;
        expect(loadHistory).toHaveBeenCalledTimes(2);
        ctrl.backend.onEvent?.({
          event: "sessions.changed",
          payload: { sessionKey: key, sessionId, reason, session: next },
        });
        if (reason === "reset") {
          await vi.waitFor(() => expect(term.renderedText()).toContain(`session ${key} reset`));
          expect(loadHistory).toHaveBeenCalledTimes(2);
        } else {
          await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(3));
        }
        expect(signal?.aborted).toBe(false);
        if (reason === "new") {
          ack.resolve({ runId: ctrl.sendChat.mock.calls[0]![0].runId!, status: "started" });
          await ack.promise;
          term.emitInput("follow-up");
          term.emitInput("\r");
          await vi.waitFor(() => expect(term.renderedText()).toContain("Queued (1)"));
          expect(ctrl.sendChat).toHaveBeenCalledOnce();
        }
      } finally {
        await close();
      }
    },
  );

  it("retires the old transcript when a description observes a reset before its reply", async () => {
    const key = "agent:main:main";
    const sessionId = "sess-1";
    const prior = { key, sessionId, lifecycleRevision: "prior", updatedAt: 1 };
    const entry = { ...prior, lifecycleRevision: "next", updatedAt: 2 };
    const description = createDeferredCore<Awaited<ReturnType<TuiBackend["describeSession"]>>>();
    const reply = createDeferredCore<Awaited<ReturnType<TuiBackend["resetSession"]>>>();
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockResolvedValueOnce({
        sessionInfo: prior,
        messages: [{ role: "assistant", content: "retired answer" }],
      })
      .mockRejectedValueOnce(historyTimeout())
      .mockResolvedValue({
        sessionInfo: entry,
        messages: [{ role: "assistant", content: "replacement ready" }],
      });
    const ctrl = createControlledBackend({
      loadHistory,
      describeSession: vi.fn(() => description.promise),
      resetSession: vi.fn(() => reply.promise),
    });
    const { term, close } = await startGatewayTui(ctrl, { session: key });
    try {
      ctrl.backend.onConnected?.();
      ctrl.resolveAgents();
      await vi.waitFor(() => expect(term.renderedText()).toContain("retired answer"));
      term.emitInput("/usage full");
      term.emitInput("\r");
      await vi.waitFor(() => expect(ctrl.backend.describeSession).toHaveBeenCalledOnce());
      term.emitInput("/reset");
      term.emitInput("\r");
      await vi.waitFor(() => expect(ctrl.backend.resetSession).toHaveBeenCalledOnce());
      const before = term.writes.length;
      description.resolve({ session: entry });
      await vi.waitFor(() => expect(term.renderedText()).toContain("retrying automatically"));
      reply.resolve({ ok: true, key, entry });
      await reply.promise;
      await delay(0);
      term.emitInput("withheld after reset");
      term.emitInput("\r");
      await vi.waitFor(() => expect(term.renderedText()).toContain("session history not ready"));
      expect(stripVTControlCharacters(term.writes.slice(before).join(""))).not.toContain(
        "retired answer",
      );
      await vi.waitFor(() => expect(term.renderedText()).toContain("replacement ready"), {
        timeout: 3_000,
      });
      expect(loadHistory).toHaveBeenCalledTimes(3);
      expect(loadHistory.mock.calls[2]?.[0].recovery).toBe(true);
      expect(ctrl.sendChat).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("retains a post-reset send until the same session ID gets a new revision", async () => {
    const key = "agent:main:main";
    const sessionId = "sess-1";
    const entry = { key, sessionId, lifecycleRevision: "after-reset", updatedAt: 2 };
    const ctrl = createControlledBackend();
    const { term, close } = await startGatewayTui(ctrl, { session: key });
    try {
      vi.mocked(ctrl.backend.resetSession).mockResolvedValueOnce({ ok: true, key, entry });
      ctrl.sendChat.mockImplementation(async ({ runId }) => ({
        runId: runId ?? "accepted",
        status: "started",
      }));
      ctrl.backend.onConnected?.();
      ctrl.resolveAgents();
      ctrl.resolveMainHistory();
      await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
      vi.mocked(ctrl.backend.describeSession).mockResolvedValue({ session: entry });
      term.emitInput("/reset");
      term.emitInput("\r");
      await vi.waitFor(() =>
        expect(term.renderedText()).toContain("session agent:main:main reset"),
      );
      term.emitInput("after reset");
      term.emitInput("\r");
      await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
      const signal = ctrl.sendChat.mock.calls[0]![0].signal;
      const changed = (reason: string, lifecycleRevision: string) =>
        ctrl.backend.onEvent?.({
          event: "sessions.changed",
          payload: { sessionKey: key, sessionId, reason, session: { ...entry, lifecycleRevision } },
        });
      changed("reset", entry.lifecycleRevision);
      expect(signal?.aborted).toBe(false);
      changed("new", entry.lifecycleRevision);
      expect(signal?.aborted).toBe(false);
      changed("new", "replaced");
      expect(signal?.aborted).toBe(true);
    } finally {
      await close();
    }
  });

  it("keeps a withheld launch visible when replacement history fails", async () => {
    const session = "agent:main:main";
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockRejectedValueOnce(historyTimeout())
      .mockRejectedValue(new Error("replacement history denied"));
    const ctrl = createControlledBackend({ loadHistory });
    const { term, close } = await startGatewayTui(ctrl, {
      session,
      message: "withheld across replacement",
    });
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => expect(term.renderedText()).toContain("initial message not sent"));
      const offset = term.writes.length;
      ctrl.backend.onEvent?.({
        event: "sessions.changed",
        payload: { sessionKey: session, reason: "reset", sessionId: "replacement" },
      });
      const current = () => stripVTControlCharacters(term.writes.slice(offset).join(""));
      await vi.waitFor(() => expect(current()).toContain("replacement history denied"), {
        timeout: 3000,
      });
      expect(current()).toContain("initial message not sent");
      loadHistory.mockResolvedValue({
        sessionId: "replacement",
        messages: [{ role: "assistant", content: "new chat recovered" }],
      });
      term.emitInput("/session " + session);
      term.emitInput("\r");
      await vi.waitFor(() => expect(term.renderedText()).toContain("new chat recovered"));
      const ready = term.writes.length;
      term.emitInput("\u001b[A");
      term.emitResize(118);
      await vi.waitFor(() => {
        const screen = stripVTControlCharacters(term.writes.slice(ready).join(""));
        expect(screen).toContain("new chat recovered");
        expect(screen).not.toContain("initial message not sent");
        expect(screen).not.toContain("withheld across replacement");
      });
      expect(ctrl.sendChat).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("retires a recovered launch on same-key reset without submitting it", async () => {
    const key = "agent:main:main";
    const entry = { key, sessionId: "reuse", lifecycleRevision: "next", updatedAt: 2 };
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockRejectedValueOnce(historyTimeout())
      .mockResolvedValueOnce({
        sessionId: entry.sessionId,
        sessionInfo: { ...entry, lifecycleRevision: "first", updatedAt: 1 },
        messages: [{ role: "assistant", content: "recovered transcript" }],
      })
      .mockResolvedValue({
        sessionId: entry.sessionId,
        sessionInfo: entry,
        messages: [{ role: "assistant", content: "fresh transcript" }],
      });
    const ctrl = createControlledBackend({ loadHistory });
    const { term, close } = await startGatewayTui(ctrl, {
      session: key,
      message: "previous launch prompt",
    });
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => expect(term.renderedText()).toContain("initial message not sent"));
      const before = term.writes.length;
      await vi.waitFor(
        () => {
          const text = stripVTControlCharacters(term.writes.slice(before).join(""));
          expect(text).toContain("recovered transcript");
          expect(text).toContain("initial message not sent");
        },
        { timeout: 5_000 },
      );
      vi.mocked(ctrl.backend.resetSession).mockResolvedValueOnce({ ok: true, key, entry });
      vi.mocked(ctrl.backend.describeSession).mockResolvedValue({ session: entry });
      term.emitInput("/reset");
      term.emitInput("\r");
      await vi.waitFor(() =>
        expect(term.renderedText()).toContain("session agent:main:main reset"),
      );
      ctrl.backend.onEvent?.({
        event: "sessions.changed",
        payload: { sessionKey: key, sessionId: entry.sessionId, reason: "reset", session: entry },
      });
      await vi.waitFor(() => expect(term.renderedText()).toContain("fresh transcript"));
      const offset = term.writes.length;
      term.emitInput("\u001b[A");
      term.emitResize(116);
      await vi.waitFor(() => {
        const text = stripVTControlCharacters(term.writes.slice(offset).join(""));
        expect(text).toContain("fresh transcript");
        expect(text).not.toContain("initial message not sent");
        expect(text.split(`session ${key} reset`)).toHaveLength(2);
        expect(text).not.toContain("previous launch prompt");
      });
      expect(ctrl.sendChat).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it.each(["idle", "describing", "refreshing", "failed refresh"])(
    "retires the previous chat error when a reset acknowledgement arrives first (%s)",
    async (phase) => {
      const key = "agent:main:main";
      const entry = { key, sessionId: "replacement", lifecycleRevision: "next", updatedAt: 2 };
      const ctrl = createControlledBackend();
      const { term, close } = await startGatewayTui(ctrl, { session: key });
      try {
        ctrl.resolveAgents();
        ctrl.backend.onConnected?.();
        ctrl.resolveMainHistory();
        await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
        ctrl.backend.onEvent?.({
          event: "chat",
          payload: {
            sessionKey: key,
            runId: "old-run",
            seq: 1,
            state: "error",
            errorMessage: "previous provider failed",
          },
        });
        await vi.waitFor(() => expect(term.renderedText()).toContain("previous provider failed"));
        vi.mocked(ctrl.backend.resetSession).mockResolvedValueOnce({ ok: true, key, entry });
        const description =
          createDeferredCore<Awaited<ReturnType<TuiBackend["describeSession"]>>>();
        const describeSession = vi.mocked(ctrl.backend.describeSession).mockClear();
        describeSession.mockResolvedValue({ session: entry });
        if (phase === "describing") {
          describeSession.mockReturnValueOnce(description.promise);
        }
        term.emitInput("/reset");
        term.emitInput("\r");
        if (phase === "describing") {
          await vi.waitFor(() => expect(describeSession).toHaveBeenCalled());
        } else {
          await vi.waitFor(() => expect(term.renderedText()).toContain(`session ${key} reset`));
        }
        const replacement = {
          sessionInfo: entry,
          messages: [{ role: "assistant", content: "replacement snapshot" }],
        };
        const read = vi.mocked(ctrl.backend.loadHistory);
        const refresh = createDeferredCore<unknown>();
        read.mockResolvedValue(replacement);
        const failed = phase === "failed refresh";
        if (phase === "refreshing" || failed) {
          read.mockReturnValueOnce(refresh.promise);
          term.emitInput("\x14");
          await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        }
        const offset = term.writes.length;
        ctrl.backend.onEvent?.({
          event: "sessions.changed",
          payload: { sessionKey: key, sessionId: entry.sessionId, reason: "reset", session: entry },
        });
        if (failed) {
          refresh.reject(new Error("refresh unavailable"));
        } else {
          refresh.resolve(replacement);
        }
        description.resolve({ session: entry });
        const current = () => stripVTControlCharacters(term.writes.slice(offset).join(""));
        const settled = failed ? "history failed: refresh unavailable" : "replacement snapshot";
        await vi.waitFor(() => expect(current()).toContain(settled));
        expect(current()).not.toContain("previous provider failed");
        ctrl.backend.onEvent?.({
          event: "sessions.changed",
          payload: { sessionKey: key, sessionId: entry.sessionId, reason: "reset", session: entry },
        });
        const after = term.writes.length;
        term.emitResize(term.columns - 1);
        await vi.waitFor(() => {
          const text = stripVTControlCharacters(term.writes.slice(after).join(""));
          expect(text).toContain(settled);
          expect(text.split(`session ${key} reset`)).toHaveLength(2);
          expect(text).not.toContain("previous provider failed");
        });
        expect(read).toHaveBeenCalledTimes(2);
        expect(read.mock.calls[1]![0].signal?.aborted).toBe(false);
      } finally {
        await close();
      }
    },
  );

  it.each(["ready", "retry", "unavailable"] as const)(
    "confirms an event-first reset with the settled replacement history (%s)",
    async (outcome) => {
      const key = "agent:main:main";
      const notice = `session ${key} reset`;
      const entry = { key, sessionId: "replacement", lifecycleRevision: "next", updatedAt: 2 };
      const replacement = {
        sessionInfo: entry,
        messages: [{ role: "assistant", content: "replacement transcript" }],
      };
      const ctrl = createControlledBackend();
      const read = vi.mocked(ctrl.backend.loadHistory).mockResolvedValueOnce({
        sessionInfo: { key, sessionId: "original", lifecycleRevision: "prior", updatedAt: 1 },
        messages: [{ role: "assistant", content: "previous transcript" }],
      });
      const { term, close } = await startGatewayTui(ctrl, { session: key });
      try {
        ctrl.backend.onConnected?.();
        ctrl.resolveAgents();
        await vi.waitFor(() => expect(term.renderedText()).toContain("previous transcript"));
        ctrl.backend.onEvent?.({
          event: "sessions.changed",
          payload: { sessionKey: key, sessionId: entry.sessionId, reason: "reset", session: entry },
        });
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        let beforeRecovery = "";
        if (outcome === "retry") {
          read.mockResolvedValueOnce(replacement);
          vi.useFakeTimers();
          ctrl.historyGate.reject(
            new GatewayClientRequestError({
              code: "UNAVAILABLE",
              message: "history unavailable",
              retryable: true,
              retryAfterMs: 6_000,
            }),
          );
          await vi.advanceTimersByTimeAsync(5_999);
          expect(read).toHaveBeenCalledTimes(2);
          beforeRecovery = term.renderedText();
          await vi.advanceTimersByTimeAsync(1);
          expect(read.mock.calls[2]?.[0]).toMatchObject({ sessionKey: key, recovery: true });
          await vi.advanceTimersByTimeAsync(500);
          vi.useRealTimers();
        } else if (outcome === "unavailable") {
          ctrl.historyGate.reject(new Error("replacement unavailable"));
        } else {
          ctrl.historyGate.resolve(replacement);
        }

        const marker =
          outcome === "unavailable"
            ? "history failed: replacement unavailable"
            : "replacement transcript";
        await vi.waitFor(() => expect(term.renderedText()).toContain(marker));
        const after = term.writes.length;
        term.emitResize(term.columns - 1);
        await vi.waitFor(() => {
          const frame = stripVTControlCharacters(term.writes.slice(after).join(""));
          expect(frame).toContain(marker);
          expect(frame.split(notice)).toHaveLength(2);
          expect(frame).not.toContain("previous transcript");
          expect(frame).not.toContain("retrying automatically");
        });
        if (outcome === "retry") {
          expect(beforeRecovery).toContain("retrying automatically");
          expect(beforeRecovery).not.toContain(notice);
        }
        expect(read).toHaveBeenCalledTimes(outcome === "retry" ? 3 : 2);
        expect(ctrl.sendChat).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        await close();
      }
    },
  );

  it.each([true, false])(
    "handles a late reset after Ctrl+T renders the replacement (revision included: %s)",
    async (versioned) => {
      const key = "agent:main:main";
      const entry = { key, sessionId: "replacement", lifecycleRevision: "next", updatedAt: 2 };
      const ctrl = createControlledBackend();
      const { term, close } = await startGatewayTui(ctrl, { session: key });
      try {
        ctrl.resolveAgents();
        ctrl.backend.onConnected?.();
        ctrl.resolveMainHistory();
        await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
        vi.mocked(ctrl.backend.resetSession).mockResolvedValueOnce({ ok: true, key, entry });
        vi.mocked(ctrl.backend.describeSession).mockResolvedValue({ session: entry });
        term.emitInput("/reset");
        term.emitInput("\r");
        const notice = `session ${key} reset`;
        await vi.waitFor(() => expect(term.renderedText()).toContain(notice));

        const read = vi.mocked(ctrl.backend.loadHistory);
        read
          .mockResolvedValueOnce({
            sessionInfo: versioned ? entry : { key, sessionId: entry.sessionId },
            messages: [{ role: "assistant", content: "refreshed transcript" }],
          })
          .mockResolvedValue({
            sessionInfo: entry,
            messages: [{ role: "assistant", content: "confirmed transcript" }],
          });
        const before = term.writes.length;
        term.emitInput("\x14");
        await vi.waitFor(() => {
          const frame = stripVTControlCharacters(term.writes.slice(before).join(""));
          expect(frame).toContain("refreshed transcript");
          expect(frame).not.toContain(notice);
        });
        expect(read).toHaveBeenCalledTimes(2);

        const notify = () =>
          ctrl.backend.onEvent?.({
            event: "sessions.changed",
            payload: {
              sessionKey: key,
              sessionId: entry.sessionId,
              reason: "reset",
              session: entry,
            },
          });
        notify();
        if (!versioned) {
          await vi.waitFor(() => expect(term.renderedText()).toContain("confirmed transcript"));
        }
        notify();
        const after = term.writes.length;
        term.emitResize(term.columns - 1);
        await vi.waitFor(() => {
          const frame = stripVTControlCharacters(term.writes.slice(after).join(""));
          expect(frame).toContain(versioned ? "refreshed transcript" : "confirmed transcript");
          expect(frame.split(notice)).toHaveLength(versioned ? 1 : 2);
        });
        expect(read).toHaveBeenCalledTimes(versioned ? 2 : 3);
        expect(ctrl.sendChat).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    },
  );

  const pendingImageSubmissionCases = [
    "enter",
    "send now",
    "another chat reset",
    "another chat command",
    "next submit",
    "next burst",
    "next draft",
    "late timeout",
    "late rejection",
    "late rejection during creation",
    "late rejection during rollback",
  ];
  it.each(pendingImageSubmissionCases)(
    "protects a pending image submission via %s",
    async (submit) => {
      const { content, image, pending, read } = await deferClipboardImage();
      const key = "agent:main:main";
      const sessionId = "sess-1";
      const entry = { key, sessionId, lifecycleRevision: "after-reset", updatedAt: 2 };
      const ctrl = createControlledBackend();
      const { term, close } = await startGatewayTui(ctrl, {
        session: key,
        ...(submit === "next burst" ? { submitBurstWindowMs: 50 } : {}),
      });
      try {
        ctrl.backend.onConnected?.();
        ctrl.resolveAgents();
        ctrl.resolveMainHistory();
        await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
        term.emitInput("check this chart");
        term.emitInput("\x16");
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        const lateFailure = submit.startsWith("late ");
        const inFlight = createDeferredCore<{ runId: string; status: string }>();
        if (lateFailure) {
          ctrl.sendChat.mockReturnValueOnce(inFlight.promise);
        }
        if (submit === "enter" || lateFailure) {
          term.emitInput("\r");
        } else {
          term.emitInput("\x18");
          term.emitInput("\x13");
        }
        if (lateFailure) {
          pending.resolve(image);
          await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
        }
        const select = async (
          next: { key: string; sessionId: string; updatedAt: number },
          marker: string,
        ) => {
          vi.mocked(ctrl.backend.describeSession).mockResolvedValue({ session: next });
          vi.mocked(ctrl.backend.loadHistory).mockResolvedValue({
            sessionInfo: next,
            messages: [{ role: "assistant", content: marker }],
          });
          term.emitInput("/session " + next.key);
          term.emitInput("\r");
          await vi.waitFor(() => expect(term.renderedText()).toContain(marker));
        };
        const switched = submit.startsWith("another chat");
        if (switched) {
          const other = "agent:main:other";
          const otherSession = { key: other, sessionId: "sess-other", updatedAt: 1 };
          await select(otherSession, "other chat ready");
          const replaced = { ...otherSession, lifecycleRevision: "newer", updatedAt: 2 };
          vi.mocked(ctrl.backend.describeSession).mockResolvedValue({ session: replaced });
          if (submit === "another chat command") {
            vi.mocked(ctrl.backend.resetSession).mockResolvedValueOnce({
              ok: true,
              key: other,
              entry: replaced,
            });
            term.emitInput("/reset");
            term.emitInput("\r");
            await vi.waitFor(() =>
              expect(term.renderedText()).toContain("session agent:main:other reset"),
            );
          } else {
            vi.mocked(ctrl.backend.loadHistory).mockResolvedValue({
              sessionInfo: replaced,
              messages: [{ role: "assistant", content: "other chat replaced" }],
            });
            ctrl.backend.onEvent?.({
              event: "sessions.changed",
              payload: {
                sessionKey: other,
                sessionId: replaced.sessionId,
                reason: "reset",
                session: replaced,
              },
            });
            await vi.waitFor(() => expect(term.renderedText()).toContain("other chat replaced"));
          }
          await select({ key, sessionId, updatedAt: 1 }, "original chat restored");
        } else {
          vi.mocked(ctrl.backend.describeSession).mockResolvedValue({ session: entry });
          vi.mocked(ctrl.backend.loadHistory).mockResolvedValue({
            sessionInfo: entry,
            messages: [{ role: "assistant", content: "replacement ready" }],
          });
          ctrl.backend.onEvent?.({
            event: "sessions.changed",
            payload: { sessionKey: key, sessionId, reason: "reset", session: entry },
          });
          await vi.waitFor(() => expect(term.renderedText()).toContain("replacement ready"));
        }
        const newer = submit.startsWith("next ");
        if (newer) {
          term.emitInput("text only");
          if (submit !== "next draft") {
            term.emitInput("\r");
          }
        }
        if (!lateFailure) {
          pending.resolve(image);
        }
        if (lateFailure) {
          expect(ctrl.sendChat.mock.calls[0]![0].signal?.aborted).toBe(true);
          const creating = submit.startsWith("late rejection during");
          const created = createDeferredCore<{ ok: true; key: string }>();
          if (creating) {
            vi.mocked(ctrl.backend.createSession).mockReturnValueOnce(created.promise);
            term.emitInput("/new");
            term.emitInput("\r");
            await vi.waitFor(() => expect(ctrl.backend.createSession).toHaveBeenCalledOnce());
          }
          if (submit === "late timeout") {
            inFlight.resolve({ runId: ctrl.sendChat.mock.calls[0]![0].runId!, status: "timeout" });
          } else {
            inFlight.reject(new Error("connection lost before acknowledgment"));
          }
          if (creating) {
            await expect(inFlight.promise).rejects.toThrow("connection lost");
            if (submit.endsWith("rollback")) {
              created.reject(new Error("creation failed"));
              await vi.waitFor(() => expect(term.renderedText()).toContain("new session failed"));
            } else {
              const child = { key: "agent:main:child", sessionId: "sess-child", updatedAt: 3 };
              vi.mocked(ctrl.backend.describeSession).mockResolvedValue({ session: child });
              vi.mocked(ctrl.backend.loadHistory).mockResolvedValue({
                sessionInfo: child,
                messages: [],
              });
              created.resolve({ ok: true, key: child.key });
              await vi.waitFor(() =>
                expect(term.renderedText()).toContain("new session: " + child.key),
              );
              expect(term.renderedText()).not.toContain("Delivery unconfirmed");
              await select(entry, "source restored");
            }
          }
          await vi.waitFor(() =>
            expect(term.renderedText()).toContain("Delivery unconfirmed. Press ↑"),
          );
          expect(ctrl.sendChat).toHaveBeenCalledOnce();
          term.emitInput("\u001b[A");
          term.emitInput("\r");
        } else if (switched) {
          await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
          expect(term.renderedText()).not.toContain("session changed — review the draft");
        } else if (newer) {
          if (submit === "next draft") {
            await vi.waitFor(() =>
              expect(term.renderedText()).toContain("Message not sent. Press ↑"),
            );
            expect(ctrl.sendChat).not.toHaveBeenCalled();
            term.emitInput("\r");
          }
          await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
          expect(ctrl.sendChat.mock.calls[0]![0].message).toBe("text only");
          expect(ctrl.sendChat.mock.calls[0]![0].attachments).toBeUndefined();
          await vi.waitFor(() =>
            expect(term.renderedText()).toContain("Message not sent. Press ↑"),
          );
          const before = term.writes.length;
          term.emitInput("\u001b[A");
          await vi.waitFor(() =>
            expect(stripVTControlCharacters(term.writes.slice(before).join(""))).toContain(
              "check this chart",
            ),
          );
          term.emitInput("\r");
        } else {
          await vi.waitFor(() =>
            expect(term.renderedText()).toContain("session changed — review the draft"),
          );
          expect(ctrl.sendChat).not.toHaveBeenCalled();
          term.emitInput("\r");
        }
        await vi.waitFor(() =>
          expect(ctrl.sendChat).toHaveBeenCalledTimes(newer || lateFailure ? 2 : 1),
        );
        expect(ctrl.sendChat.mock.calls.at(-1)?.[0]).toMatchObject({
          sessionKey: key,
          message: "check this chart",
          attachments: [{ type: "image", mimeType: "image/png", content }],
        });
      } finally {
        pending.resolve({ ok: false, reason: "no-image" });
        await close();
      }
    },
  );

  it("holds a buffered submit while a different chat still has an active reset", () => {
    expect(
      resolveTuiChatSubmitAdmission({
        isConnected: true,
        historyLoaded: true,
        activeChatRunId: null,
        pendingSubmit: null,
        message: "original draft",
        transition: { active: "reset", boundary: null, epoch: 0 },
        snapshot: { historyLoaded: true, sessionTransition: null, sessionTransitionEpoch: 0 },
        allowDuringPending: false,
      }),
    ).toEqual({ status: "blocked", reason: "session-transition", command: "reset" });
  });

  it.each(["plain", "multiline"])(
    "does not offer a delayed %s stop as a launch retry",
    async (kind) => {
      const session = "agent:main:main";
      const message = kind === "plain" ? "/stop" : "/stop\nplease stop";
      const abortSession = vi.fn(async () => ({ ok: true, aborted: true }));
      const loadHistory = vi
        .fn<TuiBackend["loadHistory"]>()
        .mockRejectedValueOnce(new Error("opening history unavailable"))
        .mockResolvedValue({
          sessionId: "active",
          sessionInfo: { key: session, sessionId: "active", hasActiveRun: true },
          messages: [{ role: "assistant", content: "later run" }],
        });
      const ctrl = createControlledBackend({ abortSession, loadHistory });
      const { term, close } = await startGatewayTui(ctrl, { session, message });
      try {
        ctrl.resolveAgents();
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(term.renderedText()).toContain("initial /stop not issued"));
        ctrl.backend.onDisconnected?.("transport lost");
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(term.renderedText()).toContain("later run"));
        expect(term.renderedText()).not.toContain("↑ to recall");
        term.emitInput("\u001b[A");
        term.emitInput("\r");
        expect(abortSession).not.toHaveBeenCalled();
        expect(ctrl.sendChat).not.toHaveBeenCalled();
        term.emitInput("/stop");
        term.emitInput("\r");
        await vi.waitFor(() => expect(abortSession).toHaveBeenCalledOnce());
        expect(abortSession).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: session }));
        expect(ctrl.sendChat).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    },
  );

  it.each(["stop", "abort", "other chat", "reconnect", "startup"])(
    "only stops a fresh foreground run while reset history is unavailable (%s)",
    async (mode) => {
      const session = "agent:main:main";
      const loadHistory = vi
        .fn<TuiBackend["loadHistory"]>()
        .mockRejectedValue(new Error("snapshot unavailable"));
      if (mode !== "startup") {
        loadHistory.mockResolvedValueOnce({
          sessionInfo: { key: session, sessionId: "first" },
          messages: [{ role: "assistant", content: "first snapshot" }],
        });
      }
      const abortSession = vi.fn(async () => ({ ok: true, aborted: true }));
      const abortChat = vi.fn(async () => ({ ok: true, aborted: true }));
      const ctrl = createControlledBackend({ abortChat, abortSession, loadHistory });
      const { term, close } = await startGatewayTui(ctrl, { session });
      const see = (message: string) =>
        vi.waitFor(() => expect(term.renderedText()).toContain(message));
      try {
        ctrl.resolveAgents();
        ctrl.backend.onConnected?.();
        if (mode !== "startup") {
          await see("first snapshot");
          ctrl.backend.onEvent?.({
            event: "sessions.changed",
            payload: { sessionKey: session, sessionId: "second", reason: "reset" },
          });
        }
        await see("snapshot unavailable");
        ctrl.backend.onEvent?.({
          event: "chat",
          payload: {
            sessionKey: mode === "other chat" ? "agent:main:other" : session,
            runId: "other-client",
            seq: 1,
            state: "delta",
            message: { role: "assistant", content: "live second client" },
          },
        });
        if (mode !== "other chat") {
          await see("live second client");
        }
        if (mode === "reconnect") {
          ctrl.backend.onDisconnected?.("lost connection");
          ctrl.backend.onConnected?.();
          await see("gateway reconnected after transport loss");
        }
        term.emitInput(mode === "abort" ? "/abort" : "/stop");
        term.emitInput("\r");
        if (mode === "stop" || mode === "abort") {
          const stop = mode === "abort" ? abortChat : abortSession;
          await vi.waitFor(() =>
            expect(stop).toHaveBeenCalledExactlyOnceWith({ sessionKey: session }),
          );
          expect(mode === "abort" ? abortSession : abortChat).not.toHaveBeenCalled();
          term.emitInput("hold this");
          term.emitInput("\r");
          await see("session history not ready");
        } else {
          await see("session history not ready");
          expect(abortSession).not.toHaveBeenCalled();
          expect(abortChat).not.toHaveBeenCalled();
        }
        expect(ctrl.sendChat).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    },
  );

  it.each(["queued", "launch", "unrelated", "later", "remembered"])(
    "binds startup input across reset before the agent list arrives (%s)",
    async (mode) => {
      const key = "agent:main:main";
      const message = "startup draft";
      const ctrl = createControlledBackend();
      const remembered = "agent:main:work";
      const launch = mode === "launch" || mode === "remembered";
      if (mode === "remembered") {
        vi.spyOn(tuiLastSession, "readTuiLastSessionKey").mockResolvedValue(remembered);
        vi.mocked(ctrl.backend.describeSession).mockResolvedValue({
          session: { key: remembered, sessionId: "work", updatedAt: 1 },
        });
        vi.mocked(ctrl.backend.loadHistory).mockImplementation(async ({ sessionKey }) => ({
          sessionId: sessionKey === remembered ? "work" : "sess-1",
          messages: [],
        }));
      }
      const { term, close } = await startGatewayTui(ctrl, {
        session: mode === "remembered" ? undefined : key,
        message: launch ? message : undefined,
      });
      const queue = async () => {
        term.emitInput(message);
        term.emitInput("\r");
        await vi.waitFor(() => expect(term.renderedText()).toContain("queued — will send"));
      };
      try {
        if (!launch && mode !== "later") {
          await queue();
        }
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(ctrl.backend.subscribeSessionEvents).toHaveBeenCalledOnce());
        ctrl.backend.onEvent?.({
          event: "sessions.changed",
          payload: {
            sessionKey: mode === "unrelated" ? "agent:main:other" : key,
            sessionId: "sess-1",
            reason: "reset",
          },
        });
        if (mode === "later") {
          await queue();
        }
        ctrl.resolveAgents();
        ctrl.resolveMainHistory();
        await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
        if (mode === "unrelated" || mode === "later" || mode === "remembered") {
          await vi.waitFor(() =>
            expect(ctrl.sendChat).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({
                message,
                sessionKey: mode === "remembered" ? remembered : key,
              }),
            ),
          );
        } else {
          expect(ctrl.sendChat).not.toHaveBeenCalled();
          if (mode === "launch") {
            expect(term.renderedText()).toContain("initial message not sent");
            term.emitInput("\u001b[A");
          } else {
            expect(term.renderedText()).toContain("queued message restored to editor");
          }
          await vi.waitFor(() => expect(term.renderedText()).toContain(message));
          expect(ctrl.sendChat).not.toHaveBeenCalled();
        }
      } finally {
        await close();
      }
    },
  );

  it("retires a visible final on the next external revision before history returns", async () => {
    const key = "agent:main:main";
    const sessionId = "sess-1";
    const prior = { key, sessionId, lifecycleRevision: "prior", updatedAt: 1 };
    const ctrl = createControlledBackend();
    vi.mocked(ctrl.backend.loadHistory).mockResolvedValueOnce({
      sessionInfo: prior,
      messages: [{ role: "assistant", content: "prior history" }],
    });
    const { term, close } = await startGatewayTui(ctrl, { session: key });
    const change = (reason: string, lifecycleRevision: string) =>
      ctrl.backend.onEvent?.({
        event: "sessions.changed",
        payload: {
          sessionKey: key,
          sessionId,
          reason,
          session: { ...prior, lifecycleRevision, updatedAt: 2 },
        },
      });
    try {
      ctrl.backend.onConnected?.();
      ctrl.resolveAgents();
      await vi.waitFor(() => expect(term.renderedText()).toContain("prior history"));
      change("reset", "replacement");
      await vi.waitFor(() => expect(ctrl.backend.loadHistory).toHaveBeenCalledTimes(2));
      ctrl.backend.onEvent?.({
        event: "chat",
        payload: {
          sessionKey: key,
          runId: "another-client",
          seq: 1,
          state: "final",
          message: { role: "assistant", content: "visible before recovery" },
        },
      });
      await vi.waitFor(() => expect(term.renderedText()).toContain("visible before recovery"));
      const clear = vi.spyOn(ChatLog.prototype, "clearAll");
      change("new", "replacement");
      expect(clear).not.toHaveBeenCalled();
      change("new", "subsequent");
      expect(clear).toHaveBeenCalledOnce();
    } finally {
      await close();
    }
  });

  const resetHistorySources = [
    "metadata",
    "metadata failure",
    "loaded metadata",
    "refresh after metadata",
    "refresh failure after metadata",
    "notification",
    "new with active run",
  ] as const;
  it.each(resetHistorySources)(
    "protects the replacement history read after a reset via %s",
    async (source) => {
      const key = "agent:main:main";
      const sessionId = "sess-1";
      const prior = { key, sessionId, lifecycleRevision: "prior", updatedAt: 1 };
      const next = { ...prior, lifecycleRevision: "next", updatedAt: 2 };
      const ctrl = createControlledBackend({
        describeSession: vi.fn(async () => ({ session: next })),
      });
      const loadHistory = vi.mocked(ctrl.backend.loadHistory).mockResolvedValueOnce({
        sessionInfo: prior,
        messages: [{ role: "assistant", content: "previous transcript" }],
      });
      const { term, close } = await startGatewayTui(ctrl, { session: key });
      try {
        ctrl.backend.onConnected?.();
        ctrl.resolveAgents();
        await vi.waitFor(() => expect(term.renderedText()).toContain("previous transcript"));
        const before = term.writes.length;
        const change = { sessionKey: key, sessionId, updatedAt: next.updatedAt, session: next };
        if (source.includes("metadata")) {
          ctrl.backend.onEvent?.({
            event: "session.message",
            payload: {
              ...change,
              messageId: "replacement-message",
              message: { role: "assistant", content: "fresh transcript" },
            },
          });
          await vi.waitFor(() => {
            const output = stripVTControlCharacters(term.writes.slice(before).join(""));
            expect(output).toContain("loading session history");
            expect(output).not.toContain("previous transcript");
          });
          await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2));
          const refresh = source.startsWith("refresh") ? createDeferredCore<unknown>() : undefined;
          if (source === "loaded metadata" || refresh) {
            ctrl.historyGate.resolve({
              sessionInfo: next,
              messages: [{ role: "assistant", content: "replacement already rendered" }],
            });
            await vi.waitFor(() =>
              expect(term.renderedText()).toContain("replacement already rendered"),
            );
            if (refresh) {
              loadHistory.mockReturnValueOnce(refresh.promise);
              term.emitInput("\x14");
              await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(3));
            } else {
              loadHistory.mockRejectedValueOnce(new Error("unexpected second refresh"));
            }
          }
          ctrl.backend.onEvent?.({
            event: "sessions.changed",
            payload: { ...change, reason: "reset" },
          });
          if (refresh) {
            expect(loadHistory.mock.calls[2]![0].signal?.aborted).toBe(false);
            const failed = source === "refresh failure after metadata";
            if (failed) {
              refresh.reject(new Error("refresh unavailable"));
            } else {
              refresh.resolve({
                sessionInfo: next,
                messages: [{ role: "assistant", content: "replacement refreshed" }],
              });
            }
            const settled = failed
              ? "history failed: refresh unavailable"
              : "replacement refreshed";
            await vi.waitFor(() => expect(term.renderedText()).toContain(settled));
            const offset = term.writes.length;
            term.emitResize(term.columns - 1);
            await vi.waitFor(() => {
              const redraw = stripVTControlCharacters(term.writes.slice(offset).join(""));
              expect(redraw).toContain(settled);
              expect(redraw.split(`session ${key} reset`)).toHaveLength(2);
            });
            expect(loadHistory).toHaveBeenCalledTimes(3);
            return;
          }
          if (source === "loaded metadata") {
            await vi.waitFor(() => expect(term.renderedText()).toContain(`session ${key} reset`));
            expect(loadHistory).toHaveBeenCalledTimes(2);
            expect(term.renderedText()).not.toContain("unexpected second refresh");
            return;
          }
          expect(loadHistory.mock.calls[1]![0].signal?.aborted).toBe(false);
        } else {
          term.emitInput("/usage full");
          term.emitInput("\r");
          await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2));
          const signal = loadHistory.mock.calls[1]![0].signal;
          const active = source === "new with active run";
          if (active) {
            ctrl.backend.onEvent?.({
              event: "agent",
              payload: {
                sessionKey: key,
                sessionId,
                runId: "foreground",
                stream: "lifecycle",
                data: { phase: "start" },
              },
            });
          }
          ctrl.backend.onEvent?.({
            event: "sessions.changed",
            payload: { ...change, reason: active ? "new" : "reset" },
          });
          expect(signal?.aborted).toBe(false);
        }
        if (source === "metadata failure") {
          ctrl.historyGate.reject(new Error("replacement unavailable"));
          await vi.waitFor(() =>
            expect(term.renderedText()).toContain("history failed: replacement unavailable"),
          );
          expect(term.renderedText()).toContain(`session ${key} reset`);
          expect(loadHistory).toHaveBeenCalledTimes(2);
          return;
        }
        ctrl.historyGate.resolve({
          sessionInfo: next,
          messages: [{ role: "assistant", content: "fresh transcript" }],
        });
        await vi.waitFor(() => expect(term.renderedText()).toContain("fresh transcript"));
        if (source === "metadata") {
          await vi.waitFor(() => expect(term.renderedText()).toContain(`session ${key} reset`));
        }
        expect(loadHistory).toHaveBeenCalledTimes(2);
      } finally {
        await close();
      }
    },
  );

  it.each(["help", "text", "rollback", "pending rollback", "help on rollback"])(
    "keeps the next draft image when a reset cancels buffered %s",
    async (scenario) => {
      const { content, image, pending: pasted, read } = await deferClipboardImage();
      const creating = createDeferredCore<{ ok: true; key: string }>();
      const cancelPaste = scenario === "help on rollback";
      const command = scenario === "help" || cancelPaste;
      const rollback = scenario.endsWith("rollback");
      const delayed = scenario === "pending rollback";
      const earlierImage = scenario === "rollback" || delayed;
      if (cancelPaste) {
        read.mockResolvedValueOnce(image);
      }
      const key = "agent:main:main";
      const sessionId = "sess-1";
      const entry = { key, sessionId, lifecycleRevision: "after-reset", updatedAt: 2 };
      const ctrl = createControlledBackend();
      const { term, close } = await startGatewayTui(ctrl, {
        session: key,
        submitBurstWindowMs: 50,
      });
      try {
        ctrl.backend.onConnected?.();
        ctrl.resolveAgents();
        ctrl.resolveMainHistory();
        await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
        if (rollback) {
          vi.mocked(ctrl.backend.createSession).mockReturnValueOnce(creating.promise);
          term.emitInput("/new");
          term.emitInput("\r");
          await vi.waitFor(() => expect(ctrl.backend.createSession).toHaveBeenCalledOnce());
        }
        if (command || earlierImage) {
          term.emitInput("\x16");
          await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
          if (!delayed) {
            if (!cancelPaste) {
              pasted.resolve(image);
            }
            await vi.waitFor(() => expect(term.renderedText()).toContain("attached "));
          }
        }
        vi.mocked(ctrl.backend.loadHistory).mockResolvedValue({
          sessionInfo: entry,
          messages: [{ role: "assistant", content: "replacement ready" }],
        });
        term.emitInput(command ? "/help" : "first draft");
        term.emitInput("\r");
        if (scenario !== "text") {
          term.emitInput("next draft");
        }
        ctrl.backend.onEvent?.({
          event: "sessions.changed",
          payload: { sessionKey: key, sessionId, reason: "reset", session: entry },
        });
        if (scenario === "text") {
          term.emitInput("next draft");
          term.emitInput("\x16");
          await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        }
        if (cancelPaste) {
          term.emitInput("\x16");
          await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        }
        if (rollback) {
          creating.reject(new Error("creation failed"));
          await expect(creating.promise).rejects.toThrow("creation failed");
        }
        await vi.waitFor(() => expect(term.renderedText()).toContain("replacement ready"));
        if (cancelPaste) {
          term.emitInput("\u001b");
          await vi.waitFor(() =>
            expect(term.renderedText()).toContain("canceled pending image attachment"),
          );
        }
        if (delayed || scenario === "text" || cancelPaste) {
          pasted.resolve(image);
        }
        await vi.waitFor(() => expect(term.renderedText()).toContain("Message not sent. Press ↑"));
        expect(ctrl.sendChat).not.toHaveBeenCalled();
        term.emitInput("\x18");
        term.emitInput("\x13");
        await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
        const attachment = { type: "image", mimeType: "image/png", content };
        expect(ctrl.sendChat.mock.calls[0]![0].message).toBe("next draft");
        if (earlierImage) {
          expect(ctrl.sendChat.mock.calls[0]![0].attachments).toBeUndefined();
        } else {
          expect(ctrl.sendChat.mock.calls[0]![0].attachments).toEqual([
            expect.objectContaining(attachment),
          ]);
        }
        term.emitInput("\u001b[A");
        term.emitInput("\r");
        if (command) {
          await vi.waitFor(() => expect(term.renderedText()).toContain("Keyboard shortcuts:"));
          expect(ctrl.sendChat).toHaveBeenCalledOnce();
        } else {
          await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledTimes(2));
          expect(ctrl.sendChat.mock.calls[1]![0].message).toBe("first draft");
          if (earlierImage) {
            expect(ctrl.sendChat.mock.calls[1]![0].attachments).toEqual([
              expect.objectContaining(attachment),
            ]);
          } else {
            expect(ctrl.sendChat.mock.calls[1]![0].attachments).toBeUndefined();
          }
        }
      } finally {
        pasted.resolve({ ok: false, reason: "no-image" });
        creating.resolve({ ok: true, key: "agent:main:child" });
        await close();
      }
    },
  );

  it("holds a pending image submit when a loaded global falls back to Home and Home resets", async () => {
    const { image, pending, read } = await deferClipboardImage();
    const session = "agent:research:global";
    const home = "agent:research:main";
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockResolvedValueOnce({ sessionId: "old", messages: [] })
      .mockResolvedValueOnce({ messages: [] })
      .mockResolvedValueOnce({
        sessionInfo: { key: home, sessionId: "home" },
        messages: [{ role: "assistant", content: "Home adopted" }],
      })
      .mockResolvedValue({
        sessionInfo: { key: home, sessionId: "replacement" },
        messages: [{ role: "assistant", content: "Home replaced" }],
      });
    const ctrl = createControlledBackend({ loadHistory });
    const { term, close } = await startGatewayTui(ctrl, { session });
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
      term.emitInput("\x16");
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      term.emitInput("from global");
      term.emitInput("\r");
      term.emitInput("\x14");
      await vi.waitFor(() => expect(term.renderedText()).toContain("Home adopted"));
      ctrl.backend.onEvent?.({
        event: "sessions.changed",
        payload: { sessionKey: home, sessionId: "replacement", reason: "reset" },
      });
      await vi.waitFor(() => expect(term.renderedText()).toContain("Home replaced"));
      pending.resolve(image);
      await vi.waitFor(() => expect(term.renderedText()).toContain("review the draft"));
      expect(ctrl.sendChat).not.toHaveBeenCalled();
      term.emitInput("\r");
      await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
      expect(ctrl.sendChat.mock.calls[0]![0]).toMatchObject({
        message: "from global",
        sessionKey: home,
        attachments: [{ type: "image" }],
      });
    } finally {
      pending.resolve({ ok: false, reason: "no-image" });
      await close();
    }
  });

  const secondImage =
    "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGMwSJiAFTEMLQkACmxIAasRElQAAAAASUVORK5CYII=";

  it.each([
    "Esc",
    "Ctrl+C",
    "Esc with an image",
    "Ctrl+C with an image",
    "Esc with both editors holding an image",
  ])("honors %s while a submitted paste is still pending after /new rolls back", async (key) => {
    const { image, content, pending, read } = await deferClipboardImage();
    const split = key.includes("both editors");
    const attached = key.endsWith("an image");
    const escape = key.startsWith("Esc");
    const creating = createDeferredCore<{ ok: true; key: string }>();
    const ctrl = createControlledBackend();
    vi.mocked(ctrl.backend.createSession).mockReturnValueOnce(creating.promise);
    const { term, close } = await startGatewayTui(ctrl, { session: "agent:main:main" });
    try {
      ctrl.backend.onConnected?.();
      ctrl.resolveAgents();
      ctrl.resolveMainHistory();
      await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
      if (split) {
        read.mockResolvedValueOnce({ ...image, bytes: Buffer.from(secondImage, "base64") });
        term.emitInput("\x16");
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      }
      term.emitInput("/new");
      term.emitInput("\r");
      await vi.waitFor(() => expect(ctrl.backend.createSession).toHaveBeenCalledOnce());
      if (attached) {
        read.mockResolvedValueOnce(image);
        term.emitInput("\x16");
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(split ? 2 : 1));
      }
      term.emitInput("\x16");
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(split ? 3 : attached ? 2 : 1));
      if (split) {
        term.emitInput("\u001b[200~/stop\nplease stop\u001b[201~");
        term.emitInput("\r");
      }
      term.emitInput("before rollback");
      term.emitInput("\r");
      creating.reject(new Error("creation failed"));
      await vi.waitFor(() => expect(term.renderedText()).toContain("new session failed"));
      term.emitInput("after rollback");
      term.emitInput("\r");
      term.emitInput(escape ? "\u001b" : "\u0003");
      const notice = escape ? "canceled pending image attachment" : "cleared input";
      await vi.waitFor(() => expect(term.renderedText()).toContain(notice));
      pending.resolve({ ...image, bytes: Buffer.from(secondImage, "base64") });
      if (!escape) {
        term.emitInput("after clear");
      }
      term.emitInput("\r");
      await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
      expect(ctrl.sendChat.mock.calls[0]![0].message).toBe(
        split ? "after rollback" : escape ? "before rollback\nafter rollback" : "after clear",
      );
      const images = ctrl.sendChat.mock.calls[0]![0].attachments;
      if (split) {
        expect(images).toMatchObject([{ content: secondImage }]);
        const offset = term.writes.length;
        term.emitInput("\u001b[A");
        await vi.waitFor(() =>
          expect(stripVTControlCharacters(term.writes.slice(offset).join(""))).toContain(
            "please stop",
          ),
        );
        term.emitInput("\u0003");
        term.emitInput("\u001b[A");
        term.emitInput("\r");
        await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledTimes(2));
        expect(ctrl.sendChat.mock.calls[1]![0]).toMatchObject({
          message: "before rollback",
          attachments: [{ content }],
        });
      } else if (escape && attached) {
        expect(images).toMatchObject([{ content }]);
      } else {
        expect(images).toBeUndefined();
      }
      if (!split) {
        expect(term.renderedText()).not.toContain("Message not sent. Press ↑");
      }
    } finally {
      creating.resolve({ ok: true, key: "agent:main:child" });
      pending.resolve({ ok: false, reason: "no-image" });
      await close();
    }
  });

  it.each(["a full queued image set", "a queued image during submission", "an image without text"])(
    "keeps %s separate from a newer image on startup reset",
    async (kind) => {
      const { content, image, pending, read } = await deferClipboardImage();
      pending.resolve(image);
      const submitted = kind === "a queued image during submission";
      const imageOnly = kind === "an image without text";
      const count = submitted || imageOnly ? 1 : TUI_MAX_PENDING_IMAGES;
      const later = createDeferredCore<Awaited<typeof pending.promise>>();
      const key = "agent:main:main";
      const ctrl = createControlledBackend();
      const { term, close } = await startGatewayTui(ctrl, { session: key });
      try {
        for (let i = 1; i <= count; i += 1) {
          term.emitInput("\x16");
          await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(i));
        }
        if (!imageOnly) {
          term.emitInput("queued images");
        }
        term.emitInput("\r");
        await vi.waitFor(() => expect(term.renderedText()).toContain("queued — will send"));
        const next = { ...image, bytes: Buffer.from(secondImage, "base64") };
        if (submitted) {
          read.mockReturnValueOnce(later.promise);
        } else {
          read.mockResolvedValueOnce(next);
        }
        term.emitInput("\x16");
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(count + 1));
        term.emitInput("new image");
        if (submitted) {
          term.emitInput("\r");
        }
        ctrl.backend.onConnected?.();
        await vi.waitFor(() => expect(ctrl.backend.subscribeSessionEvents).toHaveBeenCalledOnce());
        ctrl.backend.onEvent?.({
          event: "sessions.changed",
          payload: { sessionKey: key, sessionId: "sess-1", reason: "reset" },
        });
        ctrl.resolveAgents();
        ctrl.resolveMainHistory();
        await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
        if (submitted) {
          later.resolve(next);
          await vi.waitFor(() => expect(term.renderedText()).toContain("review the draft"));
        }
        expect(ctrl.sendChat).not.toHaveBeenCalled();
        term.emitInput("\r");
        await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
        expect(ctrl.sendChat.mock.calls[0]![0].message).toBe("new image");
        expect(ctrl.sendChat.mock.calls[0]![0].attachments).toMatchObject([
          { content: secondImage },
        ]);
        term.emitInput("\u001b[A");
        if (imageOnly) {
          term.emitInput("/help");
          term.emitInput("\r");
          await vi.waitFor(() => expect(term.renderedText()).toContain("Slash commands:"));
          expect(ctrl.sendChat).toHaveBeenCalledOnce();
        }
        term.emitInput("\r");
        await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledTimes(2));
        expect(ctrl.sendChat.mock.calls[1]![0].message).toBe(imageOnly ? "" : "queued images");
        expect(ctrl.sendChat.mock.calls[1]![0].attachments).toMatchObject(
          Array.from({ length: count }, () => ({ content })),
        );
      } finally {
        later.resolve({ ok: false, reason: "no-image" });
        await close();
      }
    },
  );

  it("rejects stale opening history after a live user message identifies a replacement", async () => {
    const key = "agent:main:main";
    const sessionId = "shared";
    const session = { key, sessionId, lifecycleRevision: "current", updatedAt: 2 };
    const ctrl = createControlledBackend();
    const loadHistory = vi
      .mocked(ctrl.backend.loadHistory)
      .mockReturnValueOnce(ctrl.historyGate.promise)
      .mockResolvedValue({
        sessionInfo: session,
        messages: [{ role: "assistant", content: "replacement transcript" }],
      });
    const { term, close } = await startGatewayTui(ctrl, { session: key });
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledOnce());
      const row = { sessionKey: key, sessionId, session, updatedAt: session.updatedAt };
      ctrl.backend.onEvent?.({
        event: "session.message",
        payload: { ...row, messageId: "live", message: { role: "user", content: "new question" } },
      });
      await vi.waitFor(() => expect(term.renderedText()).toContain("new question"));
      ctrl.backend.onEvent?.({ event: "sessions.changed", payload: { ...row, reason: "reset" } });
      ctrl.historyGate.resolve({
        sessionInfo: { ...session, lifecycleRevision: "old", updatedAt: 1 },
        messages: [{ role: "assistant", content: "retired transcript" }],
      });
      await vi.waitFor(
        () => {
          const screen = term.renderedText();
          expect(screen).not.toContain("retired transcript");
          expect(screen).toContain("replacement transcript");
        },
        { timeout: 5_000 },
      );
      expect(loadHistory).toHaveBeenCalledTimes(2);
      expect(ctrl.sendChat).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("waits for a paste announced before buffered Enter when the MIME list finishes later", async () => {
    const ctrl = createControlledBackend();
    const { term, close } = await startGatewayTui(ctrl, {
      session: "agent:main:main",
      submitBurstWindowMs: 50,
    });
    try {
      ctrl.resolveAgents();
      ctrl.resolveMainHistory();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => expect(term.renderedText()).toContain("gateway connected"));
      term.emitInput("describe the picture");
      const paste = startBufferedPaste(term, "image/png");
      term.emitInput("\r");
      paste.finishTypes();
      paste.deliver(secondImage);
      await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
      expect(ctrl.sendChat.mock.calls[0]![0]).toMatchObject({
        message: "describe the picture",
        attachments: [{ type: "image", content: secondImage }],
      });
    } finally {
      await close();
    }
  });

  it("keeps a recalled launch command literal when a global chat resolves to a parked Home editor", async () => {
    const session = "agent:main:global";
    const home = "agent:main:main";
    const reply = (key: string, content: string) => ({
      sessionInfo: { key, sessionId: key },
      messages: [{ role: "assistant", content }],
    });
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockRejectedValueOnce(new Error("history unavailable"))
      .mockResolvedValueOnce(reply(home, "first Home visit"))
      .mockResolvedValueOnce(reply(session, "global ready"))
      .mockResolvedValueOnce({ messages: [] })
      .mockResolvedValue(reply(home, "returned Home"));
    const ctrl = createControlledBackend({ loadHistory });
    const { term, close } = await startGatewayTui(ctrl, { session, message: "/new" });
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => expect(term.renderedText()).toContain("initial message not sent"));
      term.emitInput(`/session ${home}`);
      term.emitInput("\r");
      await vi.waitFor(() => expect(term.renderedText()).toContain("first Home visit"));
      term.emitInput(`/session ${session}`);
      term.emitInput("\r");
      await vi.waitFor(() => expect(term.renderedText()).toContain("global ready"));
      term.emitInput("\u001b[A");
      await vi.waitFor(() => expect(term.renderedText()).toContain("/new"));
      term.emitInput("\x14");
      await vi.waitFor(() => expect(term.renderedText()).toContain("returned Home"));
      expect(ctrl.sendChat).not.toHaveBeenCalled();
      term.emitInput("\r");
      await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
      expect(ctrl.sendChat.mock.calls[0]![0]).toMatchObject({ message: "/new", sessionKey: home });
      expect(ctrl.backend.createSession).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("carries a submitted image through /new rollback and a return to a parked Home", async () => {
    const { image, content, pending, read } = await deferClipboardImage();
    const home = "agent:main:main";
    const globalKey = "agent:main:global";
    const creating = createDeferredCore<{ ok: true; key: string }>();
    const reply = (key: string, text: string) => ({
      sessionInfo: { key, sessionId: key },
      messages: [{ role: "assistant", content: text }],
    });
    const loadHistory = vi
      .fn<TuiBackend["loadHistory"]>()
      .mockResolvedValueOnce(reply(home, "first Home visit"))
      .mockResolvedValueOnce(reply(globalKey, "global ready"))
      .mockResolvedValueOnce({ messages: [] })
      .mockResolvedValue(reply(home, "returned Home"));
    const ctrl = createControlledBackend({ loadHistory });
    vi.mocked(ctrl.backend.createSession).mockReturnValueOnce(creating.promise);
    const { term, close } = await startGatewayTui(ctrl, { session: home });
    try {
      ctrl.resolveAgents();
      ctrl.backend.onConnected?.();
      await vi.waitFor(() => expect(term.renderedText()).toContain("first Home visit"));
      term.emitInput(`/session ${globalKey}`);
      term.emitInput("\r");
      await vi.waitFor(() => expect(term.renderedText()).toContain("global ready"));
      term.emitInput("/new");
      term.emitInput("\r");
      await vi.waitFor(() => expect(ctrl.backend.createSession).toHaveBeenCalledOnce());
      term.emitInput("\x16");
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      term.emitInput("before rollback");
      term.emitInput("\r");
      creating.reject(new Error("creation failed"));
      await vi.waitFor(() => expect(term.renderedText()).toContain("new session failed"));
      term.emitInput("\x14");
      await vi.waitFor(() => expect(term.renderedText()).toContain("returned Home"));
      pending.resolve(image);
      await vi.waitFor(() => expect(term.renderedText()).toContain("Message not sent. Press ↑"));
      expect(ctrl.sendChat).not.toHaveBeenCalled();
      term.emitInput("\u001b[A");
      term.emitInput("\r");
      await vi.waitFor(() => expect(ctrl.sendChat).toHaveBeenCalledOnce());
      expect(ctrl.sendChat.mock.calls[0]![0]).toMatchObject({
        sessionKey: home,
        message: "before rollback",
        attachments: [{ content }],
      });
    } finally {
      creating.resolve({ ok: true, key: "agent:main:child" });
      pending.resolve({ ok: false, reason: "no-image" });
      await close();
    }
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

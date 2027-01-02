import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import * as globals from "../../globals.js";
import {
  enqueueSystemEventEntry,
  enqueueSystemEventWithReceipt,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import type { MsgContext } from "../templating.js";

const {
  cancelBackgroundExecSessionMock,
  createExecToolMock,
  getFinishedSessionMock,
  getSessionMock,
  prepareSessionPlacementSandboxMock,
  resolveSandboxContextMock,
} = vi.hoisted(() => ({
  prepareSessionPlacementSandboxMock: vi.fn(),
  cancelBackgroundExecSessionMock: vi.fn(),
  createExecToolMock: vi.fn(),
  getSessionMock: vi.fn(),
  getFinishedSessionMock: vi.fn(),
  resolveSandboxContextMock: vi.fn(),
}));

vi.mock("../../agents/bash-process-control.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/bash-process-control.js")>()),
  cancelBackgroundExecSession: cancelBackgroundExecSessionMock,
}));

vi.mock("../../agents/bash-process-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/bash-process-registry.js")>()),
  getSession: getSessionMock,
  getFinishedSession: getFinishedSessionMock,
}));

vi.mock("../../agents/bash-tools.js", () => ({
  createExecTool: createExecToolMock,
}));

vi.mock("../../agents/sandbox/context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/sandbox/context.js")>()),
  resolveSandboxContext: resolveSandboxContextMock,
}));

vi.mock("../../agents/session-placement-admission.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../agents/session-placement-admission.js")>();
  prepareSessionPlacementSandboxMock.mockImplementation(actual.prepareSessionPlacementSandbox);
  return { ...actual, prepareSessionPlacementSandbox: prepareSessionPlacementSandboxMock };
});

const { handleBashChatCommand } = await import("./bash-command.js");

function buildParams(commandBody: string) {
  const cfg = {
    commands: { bash: true },
  } as OpenClawConfig;

  const ctx = {
    CommandBody: commandBody,
    commandText: commandBody,
    SessionKey: "session-key",
  } as MsgContext;

  return {
    ctx,
    cfg,
    sessionKey: "session-key",
    runtimePolicySessionKey: "session-key",
    workspaceDir: "/tmp/openclaw-test-workspace",
    isGroup: false,
    elevated: {
      enabled: true,
      allowed: true,
      failures: [],
    },
  };
}

function buildElevatedDeniedParams(commandBody: string) {
  const base = buildParams(commandBody);
  return {
    ...base,
    ctx: {
      ...base.ctx,
      SessionKey: "agent:main:telegram:slash-session",
    } as MsgContext,
    agentId: "target",
    sessionKey: "agent:target:telegram:direct:target-session",
    runtimePolicySessionKey: "agent:target:telegram:direct:target-session",
    elevated: {
      enabled: true,
      allowed: false,
      failures: [],
    },
  };
}

function buildRunningSession(overrides?: Record<string, unknown>) {
  return {
    id: "session-1",
    scopeKey: "chat:bash",
    backgrounded: true,
    pid: 4242,
    exited: false,
    startedAt: Date.now(),
    tail: "",
    ...overrides,
  };
}

function backgroundExecResult(sessionId: string) {
  return {
    content: [],
    details: { status: "running", sessionId, startedAt: Date.now() },
  };
}

describe("handleBashChatCommand", () => {
  afterEach(() => resetSystemEventsForTest());

  beforeEach(() => {
    getSessionMock.mockReset();
    getFinishedSessionMock.mockReset();
    cancelBackgroundExecSessionMock.mockReset();
    cancelBackgroundExecSessionMock.mockReturnValue(true);
    createExecToolMock.mockReset();
    resolveSandboxContextMock.mockReset();
  });

  it.each([
    "[example] /bash stop session-1",
    "Ada: /bash stop session-1",
    "[example] !stop session-1",
  ])("does not promote wrapped text into a bash request: %j", async (body) => {
    getSessionMock.mockReturnValue(buildRunningSession());
    const result = await handleBashChatCommand(buildParams(body));
    expect(result.text).toContain("Unrecognized bash request");
    expect(cancelBackgroundExecSessionMock).not.toHaveBeenCalled();
    expect(createExecToolMock).not.toHaveBeenCalled();
  });

  it("logs the background session without logging its command", async () => {
    using log = vi.spyOn(globals, "logVerbose").mockImplementation(() => {});
    const execute = vi.fn().mockResolvedValue(backgroundExecResult("private-job"));
    createExecToolMock.mockReturnValue({ execute });

    const result = await handleBashChatCommand(buildParams("/bash echo PRIVATE_COMMAND_123"));

    expect(execute).toHaveBeenCalledWith(
      "chat-bash",
      expect.objectContaining({ command: "echo PRIVATE_COMMAND_123" }),
    );
    expect(result.text).toContain("session private-job");
    expect(result.text).toContain("!poll private-job");
    expect(result.text).toContain("!stop private-job");
    expect(log).toHaveBeenCalledWith("Started bash session private-job");
    expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_COMMAND_123");
  });

  it.each([
    { status: "completed", exitCode: 1, exitSignal: null, label: "code 1" },
    { status: "failed", exitCode: null, exitSignal: "SIGTERM", label: "signal SIGTERM" },
  ])("reports foreground $status as $label without losing diagnostics", async (outcome) => {
    createExecToolMock.mockReturnValue({
      execute: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "execution diagnostic" }],
        details: { ...outcome, aggregated: "execution diagnostic" },
      }),
    });

    const result = await handleBashChatCommand(buildParams("/bash command"));

    expect(result.text).toContain(`Exit: ${outcome.label}`);
    expect(result.text).toContain("execution diagnostic");
  });

  it.each([{ exitCode: null, exitSignal: null, label: "unknown exit code" }])(
    "reports a retained process's $label without acknowledging delivery",
    async (outcome) => {
      const eventOptions = {
        sessionKey: "agent:main:session-key",
        contextKey: "exec:finished-status",
      };
      const previous = enqueueSystemEventEntry("retained diagnostic", eventOptions);
      getFinishedSessionMock.mockReturnValue({
        id: "finished-status",
        scopeKey: "chat:bash",
        terminalStatus: "failed",
        aggregated: "retained diagnostic",
        notifyOnExitRemoval: enqueueSystemEventWithReceipt("retained diagnostic", eventOptions, {
          allowDuplicate: true,
        }),
        ...outcome,
      });
      expect(peekSystemEventEntries(eventOptions.sessionKey)).toHaveLength(2);

      const result = await handleBashChatCommand(buildParams("!poll finished-status"));

      expect(result.text).toContain(`Exit: ${outcome.label}`);
      expect(result.text).toContain("retained diagnostic");
      expect(result.text).not.toMatch(/timed out|stopped by request/);
      expect(peekSystemEventEntries(eventOptions.sessionKey)).toHaveLength(2);
      expect(peekSystemEventEntries(eventOptions.sessionKey)).toContainEqual(previous);

      await handleBashChatCommand(buildParams("!poll finished-status"));
      expect(peekSystemEventEntries(eventOptions.sessionKey)).toHaveLength(2);
    },
  );

  it.each([
    ["overall-timeout", false, "timed out"],
    ["no-output-timeout", false, "timed out"],
    ["manual-cancel", true, "stopped by request"],
  ])(
    "explains %s when polling a finished command",
    async (exitReason, cancellationRequested, expected) => {
      getFinishedSessionMock.mockReturnValue(
        buildRunningSession({
          exited: true,
          terminalStatus: "failed",
          exitReason,
          cancellationRequested,
          exitSignal: "SIGTERM",
          aggregated: "partial",
        }),
      );
      const result = await handleBashChatCommand(buildParams("!poll session-1"));
      expect(result.text).toContain(expected);
      expect(result.text).toContain("Exit: signal SIGTERM");
      expect(result.text).toContain("partial");
    },
  );

  it.each([true, false])("labels partial output on poll (running: %s)", async (running) => {
    const record = buildRunningSession({ tail: "end", aggregated: "end", totalOutputChars: 5000 });
    (running ? getSessionMock : getFinishedSessionMock).mockReturnValue(record);
    const result = await handleBashChatCommand(buildParams("!poll session-1"));
    expect(result.text).toContain("earlier output omitted");
    expect(result.text).toContain("end");
  });

  it("returns no-running-job when session is not found", async () => {
    getSessionMock.mockReturnValue(undefined);
    getFinishedSessionMock.mockReturnValue(undefined);

    const result = await handleBashChatCommand(buildParams("/bash stop session-1"));

    expect(result.text).toContain("No running bash job found");
    expect(cancelBackgroundExecSessionMock).not.toHaveBeenCalled();
  });

  it("does not split boundary emoji in missing session snippets", async () => {
    getSessionMock.mockReturnValue(undefined);
    getFinishedSessionMock.mockReturnValue(undefined);

    const result = await handleBashChatCommand(buildParams("/bash stop 1234567😀tail"));

    expect(result.text).toBe("⚙️ No running bash job found for 1234567….");
  });

  it("returns actionable guidance when canonical cancellation is not admitted", async () => {
    const session = buildRunningSession();
    getSessionMock.mockReturnValue(session);
    getFinishedSessionMock.mockReturnValue(undefined);
    cancelBackgroundExecSessionMock.mockReturnValue(false);

    const result = await handleBashChatCommand(buildParams("/bash stop session-1"));

    expect(result.text).toContain("Unable to stop bash session");
    expect(result.text).toContain("!poll session-1");
    expect(result.text).toContain("no active cancellation handle");
    expect(cancelBackgroundExecSessionMock).toHaveBeenCalledWith("session-1");
  });

  it("does not promise a session ID while a foreground command can still finish", async () => {
    const started = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    createExecToolMock.mockReturnValue({
      execute: async () => {
        started.resolve();
        await done.promise;
        return { details: { status: "completed", exitCode: 0, aggregated: "ready" } };
      },
    });
    const first = handleBashChatCommand(buildParams("/bash first"));
    await started.promise;
    const busy = await handleBashChatCommand(buildParams("/bash second"));
    done.resolve();
    expect((await first).text).toContain("ready");
    expect(busy.text).toContain("Try again when it finishes");
    expect(busy.text).not.toContain("session ID");
  });

  it("keeps pending command hints tied to their job after another starts", async () => {
    const id = "first-session:0123456789ab";
    const call = (input: string) => handleBashChatCommand(buildParams(input));
    const execute = vi
      .fn()
      .mockResolvedValueOnce(backgroundExecResult(id))
      .mockResolvedValueOnce(backgroundExecResult("second"));
    createExecToolMock.mockReturnValue({ execute });
    await call("/bash first");
    getSessionMock.mockReturnValue(buildRunningSession({ id }));
    const busy = await call("/bash busy");
    const poll = await call(`!poll ${id}`);
    getSessionMock.mockReturnValue(undefined);
    await call("/bash second");
    getSessionMock.mockImplementation((key: string) =>
      key === "second" ? buildRunningSession({ id: key }) : undefined,
    );
    const stop = poll.text?.match(/!stop [a-zA-Z0-9:_-]+/)?.[0] ?? "!stop";
    await call(stop);
    expect(cancelBackgroundExecSessionMock).not.toHaveBeenCalled();
    expect(stop).toBe(`!stop ${id}`);
    expect(busy.text).toContain(`!poll ${id}`);
    expect(busy.text).toContain(stop);
  });

  it("clears active job state from registry lifecycle without a child watcher", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce(backgroundExecResult("session-first"))
      .mockResolvedValueOnce(backgroundExecResult("session-second"));
    createExecToolMock.mockReturnValue({ execute });
    getSessionMock.mockReturnValue(undefined);
    getFinishedSessionMock.mockReturnValue(undefined);

    await handleBashChatCommand(buildParams("/bash first"));
    const firstSession = buildRunningSession({ id: "session-first" });
    getSessionMock.mockReturnValue(firstSession);
    const stop = await handleBashChatCommand(buildParams("/bash stop"));
    expect(stop.text).toContain("!poll session-first");
    expect(cancelBackgroundExecSessionMock).toHaveBeenCalledWith("session-first");
    expect(firstSession.exited).toBe(false);

    getSessionMock.mockReturnValue(undefined);
    getFinishedSessionMock.mockReturnValue({
      id: "session-first",
      scopeKey: "chat:bash",
      terminalStatus: "failed",
    });
    const restarted = await handleBashChatCommand(buildParams("/bash second"));
    expect(restarted.text).toContain("session-second");
    expect(execute).toHaveBeenCalledTimes(2);

    getFinishedSessionMock.mockReturnValue(undefined);
    await handleBashChatCommand(buildParams("/bash help"));
  });

  it("passes the global session's prepared owner to exec", async () => {
    createExecToolMock.mockReturnValue({
      execute: vi.fn().mockResolvedValue({
        content: [],
        details: {
          status: "completed",
          exitCode: 0,
          aggregated: "done",
          warningText: "pid 7 keeps running",
        },
      }),
    });
    const params = buildParams("/bash echo done");
    const result = await handleBashChatCommand({
      ...params,
      agentId: "target",
      sessionKey: "global",
      sessionEntry: { sessionId: "current", updatedAt: 1 },
      runtimePolicySessionKey: "agent:main:telegram:direct:policy-session",
    });

    expect(result.text).toContain("Exit: code 0");
    expect(result.text).toContain("pid 7 keeps running\n\ndone");
    expect(result.text).not.toContain("earlier output omitted");
    expect(createExecToolMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "target",
        sessionKey: "global",
        spillOwner: { agentId: "target", sessionId: "current" },
      }),
    );
  });

  it.each([
    { sessionKey: "global", policySessionKey: undefined, runtime: "sandboxed" },
    {
      sessionKey: "global",
      policySessionKey: "agent:main:telegram:direct:policy-session",
      runtime: "direct",
    },
  ])(
    "explains elevated denial for $sessionKey with policy $policySessionKey",
    async ({ sessionKey, policySessionKey, runtime }) => {
      await withStateDirEnv("bash-denied-owner-", async () => {
        const params = buildElevatedDeniedParams("/bash pwd");
        params.sessionKey = sessionKey;
        params.runtimePolicySessionKey = policySessionKey ?? sessionKey;
        params.cfg = {
          commands: { bash: true },
          agents: {
            ownership: "explicit",
            entries: {
              target: { sandbox: { mode: "all" } },
              main: { sandbox: { mode: "off" } },
            },
          },
        };
        const result = await handleBashChatCommand(params);

        expect(result.text).toContain(`elevated is not available right now (runtime=${runtime})`);
        expect(result.text).toContain(`openclaw sandbox explain --session ${sessionKey}`);
        expect(result.text).not.toContain("agent:main:telegram:slash-session");
        expect(createExecToolMock).not.toHaveBeenCalled();
      });
    },
  );

  it("runs bash in a placed session through the placement's executable sandbox", async () => {
    await withStateDirEnv("bash-placed-", async () => {
      const sessionKey = "agent:main:main";
      const cfg: OpenClawConfig = {
        commands: { bash: true },
        agents: { defaults: { sandbox: { mode: "all" } } },
      };
      setRuntimeConfigSnapshot(cfg);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { sessionId: "main-session", updatedAt: 1, sandbox: "required" },
      );
      const placed = {
        containerName: "placed",
        workspaceDir: "/tmp/placed",
        containerWorkdir: "/workspace",
        placement: true,
        placementNodeId: "node-1",
        docker: { env: {} },
        backend: { buildExecSpec: vi.fn() },
      };
      prepareSessionPlacementSandboxMock.mockResolvedValueOnce({
        sandbox: placed,
        assertCurrent: () => {},
        [Symbol.dispose]: () => {},
      });
      const execute = vi.fn().mockResolvedValue({
        content: [],
        details: { status: "completed", exitCode: 0, aggregated: "/workspace" },
      });
      createExecToolMock.mockReturnValue({ execute });
      const result = await handleBashChatCommand({
        ...buildParams("/bash pwd"),
        agentId: "main",
        sessionKey,
        sessionEntry: { sessionId: "main-session", updatedAt: 1, sandbox: "required" },
        cfg,
      });

      expect(result.text).toContain("/workspace");
      expect(prepareSessionPlacementSandboxMock).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "main-session", nativeTools: true }),
      );
      expect(resolveSandboxContextMock).not.toHaveBeenCalled();
      expect(createExecToolMock).toHaveBeenCalledWith(
        expect.objectContaining({
          sandboxRequired: true,
          sandbox: expect.objectContaining({ placement: true, placementNodeId: "node-1" }),
        }),
      );
    });
  });

  it.each([
    { sandbox: "required" as const, inSandbox: true },
    { sandbox: undefined, inSandbox: false },
  ])(
    "runs bash for a DM in a session stamped $sandbox in its own sandbox",
    async ({ sandbox, inSandbox }) => {
      await withStateDirEnv("bash-required-", async () => {
        const sessionKey = "agent:main:main";
        const cfg: OpenClawConfig = {
          commands: { bash: true },
          agents: { defaults: { sandbox: { mode: "all" } } },
        };
        setRuntimeConfigSnapshot(cfg);
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId: "main-session",
            updatedAt: 1,
            ...(sandbox ? { sandbox } : {}),
            createdActor: { type: "human", source: "profile", id: "guest" },
          },
        );
        const disposeSandbox = vi.fn();
        resolveSandboxContextMock.mockResolvedValue({
          containerName: "guest-sandbox",
          workspaceDir: "/tmp/guest-sandbox",
          containerWorkdir: "/workspace",
          docker: { env: {} },
          backend: { buildExecSpec: vi.fn() },
          [Symbol.dispose]: disposeSandbox,
        });
        getSessionMock.mockReturnValue(buildRunningSession());
        const execute = vi.fn().mockResolvedValue({
          content: [],
          details: { status: "completed", exitCode: 0, aggregated: "uid=501" },
        });
        createExecToolMock.mockReturnValue({ execute });
        const replies: Record<string, string | undefined> = {};
        for (const body of ["/bash id", "! id", "/bash poll session-1", "/bash stop session-1"]) {
          const params = buildParams(body);
          const result = await handleBashChatCommand({
            ...params,
            agentId: "main",
            sessionKey,
            cfg,
            runtimePolicySessionKey: "agent:main:telegram:direct:guest-peer",
          });
          replies[body] = result.text;
        }

        expect(replies["/bash id"]).toContain("uid=501");
        expect(replies["! id"]).toContain("uid=501");
        expect(createExecToolMock).toHaveBeenCalledTimes(2);
        if (inSandbox) {
          expect(createExecToolMock).toHaveBeenCalledWith(
            expect.objectContaining({
              config: cfg,
              scopeKey: `chat:bash:${sessionKey}`,
              sandboxRequired: true,
              sandbox: expect.objectContaining({
                containerName: "guest-sandbox",
                containerWorkdir: "/workspace",
              }),
            }),
          );
          expect(execute).toHaveBeenCalledWith(
            "chat-bash",
            expect.objectContaining({ command: "id", elevated: false }),
          );
          expect(disposeSandbox).toHaveBeenCalledTimes(2);
          expect(replies["/bash poll session-1"]).toContain("No bash session found");
          expect(replies["/bash stop session-1"]).toContain("No running bash job found");
          expect(cancelBackgroundExecSessionMock).not.toHaveBeenCalled();
        } else {
          expect(resolveSandboxContextMock).not.toHaveBeenCalled();
          expect(createExecToolMock).toHaveBeenCalledWith(
            expect.objectContaining({ scopeKey: "chat:bash", config: cfg }),
          );
          expect(createExecToolMock.mock.calls[0]?.[0]?.sandbox).toBeUndefined();
          expect(execute).toHaveBeenCalledWith(
            "chat-bash",
            expect.objectContaining({ command: "id", elevated: true }),
          );
          expect(replies["/bash poll session-1"]).toContain("bash still running");
          expect(cancelBackgroundExecSessionMock).toHaveBeenCalledWith("session-1");
        }
      });
    },
  );
});

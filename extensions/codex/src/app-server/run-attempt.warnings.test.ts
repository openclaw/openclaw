import path from "node:path";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { expect, it, vi } from "vitest";
import { createNativeCommandItem } from "./event-projector-command.test-support.js";
import { CodexEventProjection } from "./event-projector-events.js";
import { itemNotification, rawItemCompleted } from "./protocol.test-helpers.js";
import {
  createTestParams,
  createParams,
  tempDir,
  createStartedThreadHarness,
  createResumeHarness,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

it("keeps the automatic transport switch out of chat without hiding retry status or the reply", async () => {
  const harness = createStartedThreadHarness(undefined, { persistedThreads: [] });
  const onAgentEvent = vi.fn();
  const warn = vi.spyOn(embeddedAgentLog, "warn");
  const threadId = "thread-1";
  const turnId = "turn-1";
  const cause = "Synthetic connection closed.\nSynthetic transport trace.";
  const actionable = "Your configured model is unavailable. Select a different model.";
  const answer = "The staging checklist is complete. All three checks passed.";
  const run = runCodexAppServerAttempt({ ...createTestParams(), onAgentEvent });
  await run.waitForTurnAccepted();
  for (const progress of ["2/3", "3/3"]) {
    await harness.notify({
      method: "error",
      params: {
        threadId,
        turnId,
        willRetry: true,
        error: {
          message: "Reconnecting... " + progress,
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
          additionalDetails: cause,
        },
      },
    });
  }
  await harness.notify({
    method: "warning",
    params: { threadId, message: "Falling back from WebSockets to HTTPS transport. " + cause },
  });
  await harness.notify({ method: "warning", params: { threadId, message: actionable } });
  await harness.notify(
    itemNotification("item/completed", {
      type: "agentMessage",
      id: "answer",
      phase: "final_answer",
      text: answer,
    }),
  );
  await harness.completeTurn({ threadId, turnId });
  const attempt = await run;

  const events = onAgentEvent.mock.calls.map(([event]) => event);
  expect(
    events.filter((event) => event.stream === "run_status" && event.data.phase === "retrying"),
  ).toEqual(
    Array.from({ length: 2 }, () => ({
      stream: "run_status",
      data: {
        phase: "retrying",
        reason: "codex_retry",
        message: "Connection interrupted. The provider is retrying.",
      },
    })),
  );
  expect(attempt.terminal).toEqual({ kind: "ok" });
  expect(attempt.assistantTexts).toEqual([answer]);
  expect(events.filter((event) => event.stream === "notice")).toEqual([
    { stream: "notice", data: { phase: "warning", message: actionable } },
  ]);
  expect(JSON.stringify(events)).not.toContain("Synthetic transport trace.");
  expect(warn).toHaveBeenCalledWith("Codex switched from WebSockets to HTTPS transport.");
  expect(JSON.stringify(warn.mock.calls)).not.toContain("Synthetic transport trace.");
});

it("logs the native model metadata fallback without hiding other chat warnings", async () => {
  const harness = createStartedThreadHarness(undefined, { persistedThreads: [] });
  const onAgentEvent = vi.fn();
  const warn = vi.spyOn(embeddedAgentLog, "warn");
  const fallback = (slug: string) =>
    "Model metadata for `" +
    slug +
    "` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
  const diagnostic = fallback("example/custom-model-v1");
  const extended = `${diagnostic} Select a supported model.`;
  const withDetails = fallback("other-model");
  const details = "Contact your administrator to fix the catalog.";
  const actionable = "Your configured model is unavailable. Select a different model.";
  const run = runCodexAppServerAttempt({ ...createTestParams(), onAgentEvent });
  await run.waitForTurnAccepted();
  for (const message of [
    diagnostic,
    extended,
    fallback(""),
    fallback("one` or `two"),
    actionable,
  ]) {
    await harness.notify({ method: "warning", params: { threadId: "thread-1", message } });
  }
  await harness.notify({
    method: "warning",
    params: { threadId: "thread-1", message: withDetails, details },
  });
  await harness.notify({
    method: "configWarning",
    params: { summary: fallback("configured-model") },
  });
  await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  await run;

  const notices = onAgentEvent.mock.calls
    .map(([event]) => event)
    .filter((event) => event.stream === "notice");
  expect(notices).toEqual(
    [
      extended,
      fallback(""),
      fallback("one` or `two"),
      actionable,
      [withDetails, details].join("\n"),
      fallback("configured-model"),
    ].map((message) => ({ stream: "notice", data: { phase: "warning", message } })),
  );
  expect(warn.mock.calls.filter(([message]) => message === diagnostic)).toEqual([[diagnostic]]);
});

it.skipIf(process.platform !== "linux").each(["workspace", "read-only"] as const)(
  "checks namespace setup separately for a proxy workspace failure (base=%s)",
  async (baseProfile) => {
    const denial = "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";
    const harness = createStartedThreadHarness(async (method) =>
      method === "command/exec" ? { exitCode: 1, stdout: "", stderr: denial } : undefined,
    );
    const onAgentEvent = vi.fn();
    const run = runCodexAppServerAttempt(
      { ...createTestParams(), onAgentEvent },
      {
        pluginConfig: {
          appServer: {
            mode: "guardian",
            networkProxy: {
              enabled: true,
              profileName: "restricted-egress",
              baseProfile,
              domains: { "blocked.example": "deny" },
            },
          },
        },
      },
    );
    await run.waitForTurnAccepted();
    expect(
      harness.requests.find(({ method }) => method === "turn/start")?.params,
    ).not.toHaveProperty("sandboxPolicy");
    expect(harness.requests.find(({ method }) => method === "thread/start")?.params).toMatchObject({
      config: {
        default_permissions: "restricted-egress",
        permissions: {
          "restricted-egress": {
            network: { enabled: true, domains: { "blocked.example": "deny" } },
          },
        },
      },
    });
    await harness.notify(
      itemNotification(
        "item/completed",
        createNativeCommandItem({
          id: "cmd",
          status: "failed",
          exitCode: 1,
          aggregatedOutput: denial,
        }),
      ),
    );
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    expect(
      harness.requests
        .filter(({ method }) => method === "command/exec")
        .map(({ params }) => params),
    ).toEqual(
      baseProfile === "workspace"
        ? [
            {
              command: ["/bin/true"],
              cwd: "/",
              sandboxPolicy: { type: "readOnly", networkAccess: false },
              timeoutMs: 2000,
              outputBytesCap: 4096,
            },
          ]
        : [],
    );
    const warnings = onAgentEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.stream === "notice" && event.data.message?.includes("Bubblewrap"));
    expect(warnings).toHaveLength(baseProfile === "workspace" ? 1 : 0);
    if (baseProfile === "workspace") {
      expect(warnings[0].data.message).toContain(
        "did not test or change this turn’s network proxy",
      );
    }
  },
);

it.skipIf(process.platform !== "linux").each([
  { mode: "guardian", tool: "apply_patch", denied: true, warn: true },
  { mode: "guardian", tool: "exec_command", denied: true, warn: true },
  { mode: "guardian", tool: "apply_patch", denied: false, warn: false },
  { mode: "yolo", tool: "apply_patch", denied: true, warn: false },
] as const)(
  "reports a verified local sandbox failure (mode=$mode tool=$tool denied=$denied)",
  async ({ mode, tool, denied, warn }) => {
    const denial = "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";
    const harness = createStartedThreadHarness(async (method) =>
      method === "command/exec"
        ? { exitCode: denied ? 1 : 0, stdout: "", stderr: denied ? denial : "" }
        : undefined,
    );
    const params = createTestParams();
    const onAgentEvent = vi.fn();
    const run = runCodexAppServerAttempt(
      { ...params, onAgentEvent },
      {
        pluginConfig: { appServer: { mode } },
      },
    );
    await run.waitForTurnAccepted();
    for (const id of ["first", "second"]) {
      if (tool === "apply_patch") {
        await harness.notify(
          rawItemCompleted({
            type: "custom_tool_call",
            name: tool,
            call_id: id,
            input: "*** Begin Patch\n*** End Patch",
          }),
        );
        await harness.notify(
          rawItemCompleted({
            type: "custom_tool_call_output",
            call_id: id,
            output: "patch rejected by user",
          }),
        );
      } else {
        await harness.notify(
          rawItemCompleted({
            type: "function_call",
            name: tool,
            call_id: id,
            arguments: JSON.stringify({ cmd: "pwd" }),
          }),
        );
        await harness.notify(
          rawItemCompleted({
            type: "function_call_output",
            call_id: id,
            output: [
              "Chunk ID: 061b26",
              "Wall time: 0.0000 seconds",
              "Process exited with code 1",
              "Original token count: 16",
              "Output:",
              denial,
            ].join("\n"),
          }),
        );
      }
    }
    await harness.notify(
      itemNotification("item/completed", {
        type: "agentMessage",
        id: "answer",
        phase: "final_answer",
        text: "Probe finished.",
      }),
    );
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    const attempt = await run;
    const probes = harness.requests.filter(({ method }) => method === "command/exec");
    expect(probes).toHaveLength(mode === "guardian" ? 1 : 0);
    if (probes.length) {
      expect(probes[0]?.params).toMatchObject({
        command: ["/bin/true"],
        sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
      });
    }
    const warnings = onAgentEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.stream === "notice" && event.data.message?.includes("Bubblewrap"));
    expect(warnings).toHaveLength(warn ? 1 : 0);
    if (warn) {
      expect(warnings[0].data.message).toContain("openclaw doctor");
    }
    expect(attempt.assistantTexts).toContain("Probe finished.");
  },
);

it("retries an unprojected policy warning on the next attempt, then stops replaying it", async () => {
  const harness = createStartedThreadHarness();
  const onAgentEvent = vi.fn();
  const params = { ...createTestParams(), onAgentEvent };
  const warning = {
    method: "configWarning",
    params: {
      summary:
        "Ignoring unknown `features` requirement `ultrafast_mode` from enterprise-managed requirements Example policy (example-policy)",
    },
  };
  const projectWarning = vi.spyOn(CodexEventProjection.prototype, "handleWarning");
  projectWarning.mockImplementationOnce(() => {
    throw new Error("synthetic warning projection failure");
  });

  for (let attempt = 0; attempt < 3; attempt++) {
    const run = runCodexAppServerAttempt({ ...params, runId: "warning-run-" + attempt });
    await run.waitForTurnAccepted();
    if (attempt === 0) {
      await harness.notify(warning);
    }
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    expect(projectWarning).toHaveBeenNthCalledWith(1, warning.params);
    const notices = onAgentEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.stream === "notice");
    expect(notices).toEqual(
      attempt === 0
        ? []
        : [
            {
              stream: "notice",
              data: { phase: "warning", message: warning.params.summary },
            },
          ],
    );
  }
});

it("shows one warning for a native burst and later client replacement in the same chat", async () => {
  const harness = createStartedThreadHarness(undefined, { persistedThreads: [] });
  const onAgentEvent = vi.fn();
  const params = createParams(
    path.join(tempDir, "warning-chat.jsonl"),
    path.join(tempDir, "workspace"),
    { provider: "openai" },
  );
  params.onAgentEvent = onAgentEvent;
  const message =
    "Ignoring unknown `features` requirement `ultrafast_mode` from enterprise-managed requirements Example policy (example-policy)";
  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();
  for (let index = 0; index < 4; index++) {
    await harness.notify({ method: "configWarning", params: { summary: message } });
  }
  await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  await run;
  expect(
    onAgentEvent.mock.calls.map(([event]) => event).filter((event) => event.stream === "notice"),
  ).toEqual([{ stream: "notice", data: { phase: "warning", message } }]);

  harness.close();
  const replacement = createResumeHarness("thread-1");
  const next = runCodexAppServerAttempt({ ...params, runId: "after-reconnect" });
  await next.waitForTurnAccepted();
  await Promise.all(
    Array.from({ length: 4 }, () =>
      replacement.notify({
        method: "warning",
        params: { threadId: "thread-1", message },
      }),
    ),
  );
  await replacement.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  await next;
  expect(replacement.requests.some(({ method }) => method === "thread/resume")).toBe(true);
  expect(onAgentEvent.mock.calls.filter(([event]) => event.stream === "notice")).toHaveLength(1);
});

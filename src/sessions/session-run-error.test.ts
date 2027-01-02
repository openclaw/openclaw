import { expect, it, vi } from "vitest";
import { appendSessionTranscriptReport } from "../config/sessions/session-accessor.js";
import { SessionTranscriptWriterClaimReboundError } from "../config/sessions/session-transcript-writer-claim-error.js";
import {
  HISTORY_SUMMARY_FAILED_MESSAGE,
  HISTORY_SUMMARY_FAILED_PRESENTATION,
} from "../shared/run-failure-notice.js";
import {
  SKILL_READ_CHANGED_MESSAGE,
  SKILL_READ_UNAVAILABLE_MESSAGE,
} from "../skills/skill-read-error.js";
import { resolveSessionRunError } from "./session-run-error-format.js";
import { recordGatewaySessionRunFailure } from "./session-run-error.js";

// mock-isolation: Capture run-failure notices without opening a real session store.
vi.mock("../config/sessions/session-accessor.js", () => ({
  appendSessionTranscriptReport: vi.fn(),
}));

const storageFailures = [
  [
    new SessionTranscriptWriterClaimReboundError(),
    "session writer claim changed before transcript persistence",
    "This conversation changed while OpenClaw was working. Check its latest messages before continuing.",
  ],
  [
    Object.assign(new Error("Synthetic storage contention"), { code: "SQLITE_BUSY" }),
    "database is locked",
    "OpenClaw is busy saving your conversation. Wait a moment, then check the conversation before trying again.",
  ],
] as const;

const selectedLoginTitle = "This saved login isn't available.";
const selectedLoginDescription =
  "Choose another login under Models in the OpenClaw app or run `openclaw configure`.";
const selectedLoginSummary = `${selectedLoginTitle} ${selectedLoginDescription}`;

it.each([
  {
    error: "Opaque private provider diagnostic",
    notice: selectedLoginSummary,
    summary: selectedLoginSummary,
    presentation: { title: selectedLoginTitle, description: selectedLoginDescription },
  },
  {
    error: "Private device diagnostic",
    notice:
      "⚠️ The device runner is offline. Reconnect it, retry later, or bring the session back to this gateway.",
    summary:
      "⚠️ The device runner is offline. Reconnect it, retry later, or bring the session back to this gateway.",
    presentation: {
      title: "The device runner is offline.",
      description: "Reconnect it, retry later, or bring the session back to this gateway.",
      recoveries: ["retry"],
    },
  },
  {
    error: selectedLoginSummary,
    summary: "Your request couldn't be completed.",
  },
  {
    error: "Opaque private provider diagnostic",
    notice: `${selectedLoginSummary} Private provider detail.`,
    summary: `${selectedLoginSummary} Private provider detail.`,
  },
])("only structures the exact saved-login notice ($summary)", async (test) => {
  expect.hasAssertions();
  vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
    if (report.kind !== "custom") {
      throw new Error("Expected a custom run-failure notice");
    }
    const saved = report.selectReport(undefined);
    expect(saved).toMatchObject({ content: test.summary });
    expect(saved?.details).not.toHaveProperty("cause");
    expect(saved?.details).not.toHaveProperty("summaryAsTitle");
    if (test.presentation) {
      expect(saved?.details).toHaveProperty("presentation", test.presentation);
    } else {
      expect(saved?.details).not.toHaveProperty("presentation");
    }
    return { ok: true, value: undefined };
  });

  await recordGatewaySessionRunFailure({
    target: {
      agentId: "main",
      storePath: "/synthetic/sessions.json",
      sessionKey: "agent:main:selected-login",
      sessionId: "selected-login",
    },
    runId: "failed-run",
    error: test.error,
    notice: test.notice,
  });
});

it.each([
  [
    `⚠️ ${SKILL_READ_CHANGED_MESSAGE}`,
    "This skill's folder changed while it was in use.",
    "Wait for any update to finish, open Skills, choose Refresh, and try again.",
  ],
  [
    `⚠️ ${SKILL_READ_UNAVAILABLE_MESSAGE}`,
    "This skill's folder is unavailable.",
    "Make sure it is still installed and any update has finished, open Skills, choose Refresh, and try again.",
  ],
  [
    "Error: OpenClaw timed out checking the worktree source after 30 seconds. Wait for disk activity to settle, then retry.",
    "OpenClaw timed out checking the worktree source after 30 seconds.",
    "Wait for disk activity to settle, then retry in this session.",
    ["retry"],
  ],
  [
    "Managed worktree source Git storage cannot be inspected safely. Repair its Git metadata before retrying.",
    "Managed worktree source Git storage cannot be inspected safely.",
    "Repair its Git metadata before retrying.",
    ["retry"],
  ],
  [
    "managed worktree was removed: /synthetic/workspace-main",
    "The managed worktree was removed before this run could start.",
    "Select an available worktree or create a new one.",
  ],
  [
    "managed worktree is unusable because its Git removal guard could not be acquired: /synthetic/workspace-main",
    "OpenClaw could not lock the managed worktree.",
    "Repair its Git metadata or create a new worktree before retrying.",
  ],
] as const)(
  "keeps exact sibling recovery for %s",
  async (...[error, title, description, recoveries]) => {
    expect.hasAssertions();
    vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
      if (report.kind !== "custom") {
        throw new Error("Expected a custom run-failure notice");
      }
      expect(report.selectReport(undefined)?.details).toHaveProperty("presentation", {
        title,
        description,
        ...(recoveries ? { recoveries } : {}),
      });
      return { ok: true, value: undefined };
    });

    await recordGatewaySessionRunFailure({
      target: {
        agentId: "main",
        storePath: "/synthetic/sessions.json",
        sessionKey: "agent:main:host-guidance",
        sessionId: "host-guidance",
      },
      runId: "failed-run",
      error,
    });
  },
);

it.each([{}, { notice: `⚠️ ${HISTORY_SUMMARY_FAILED_MESSAGE}`, summaryAsTitle: true as const }])(
  "shows why a missing history summary stopped a model's reply: %j",
  async (finished) => {
    expect.hasAssertions();
    vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
      if (report.kind !== "custom") {
        throw new Error("Expected a custom run-failure notice");
      }
      expect(report.selectReport(undefined)).toMatchObject({
        content: `⚠️ ${HISTORY_SUMMARY_FAILED_MESSAGE}`,
        details: { presentation: HISTORY_SUMMARY_FAILED_PRESENTATION },
      });
      return { ok: true, value: undefined };
    });

    await recordGatewaySessionRunFailure({
      target: {
        agentId: "main",
        storePath: "/synthetic/sessions.json",
        sessionKey: "agent:main:history-summary",
        sessionId: "history-summary",
      },
      runId: "failed-run",
      error: `⚠️ ${HISTORY_SUMMARY_FAILED_MESSAGE}`,
      errorObservation: { provider: "demo", model: "demo-model" },
      ...finished,
    });
  },
);

it.each([
  ...[
    "No answer was returned. Ask again if you still need one.",
    "No answer was returned. Ask again if you still need one. Note: some tool actions may have already been executed — please verify before retrying.",
  ].map((notice) => [notice, notice, notice] as const),
  ...[SKILL_READ_CHANGED_MESSAGE, SKILL_READ_UNAVAILABLE_MESSAGE].map(
    (notice) => [`⚠️ ${notice}`, `⚠️ ${notice}`, `⚠️ ${notice}`] as const,
  ),
  [
    new Error("Sandbox container mount inspection timed out.", { cause: new Error("Aborted") }),
    "Sandbox container mount inspection timed out. | Aborted",
    "Sandbox setup timed out while checking the container mounts. Try again. If it happens again, ask an operator to check the container engine.",
  ],
  ...storageFailures.map(([error, , summary]) => {
    const content = `⚠️ ${summary} For details, open Settings → Logs in the OpenClaw app or run \`openclaw logs --follow\` in your terminal.`;
    return [error, expect.any(String), content] as const;
  }),
  [
    "Managed worktree binding changed.",
    "Managed worktree binding changed.",
    "OpenClaw could not start this run because the managed worktree binding changed. Check the session's worktree before retrying.",
  ],
  [
    "The model didn't answer before this request's time limit. Nothing was lost. Send your message again to retry.",
    "The model didn't answer before this request's time limit. Nothing was lost. Send your message again to retry.",
    "The model didn't answer before this request's time limit. Nothing was lost. Send your message again to retry.",
  ],
  [
    "request timed out",
    expect.any(String),
    "The model didn't answer before this request's time limit. Nothing was lost. Send your message again to retry.",
  ],
  [
    "request timed out",
    expect.any(String),
    "The model didn't answer before this request's time limit. The steps it had already finished are saved in this chat. Ask it to continue.",
  ],
  [
    "managed worktree was removed: /synthetic/workspace-main",
    expect.any(String),
    "The managed worktree was removed before this run could start. Select an available worktree or create a new one.",
  ],
  [
    Object.assign(new Error("EACCES: permission denied, scandir '/synthetic/workspace-main'"), {
      code: "EACCES",
    }),
    "EACCES: permission denied, scandir '/synthetic/workspace-main'",
    "Your request couldn't be completed.",
  ],
] as const)(
  "appends failure copy and retains its diagnostic: %s",
  async (error, diagnostic, content) => {
    expect.hasAssertions();
    vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
      if (report.kind !== "custom") {
        throw new Error("Expected a custom run-failure notice");
      }
      expect(report.selectReport(undefined)).toMatchObject({
        customType: "run-failed-before-reply",
        content,
        display: true,
        excludeFromContext: true,
        details: { runId: "failed-run", error: diagnostic },
      });
      expect(report.selectReport(undefined)).toMatchObject({
        details: /^(No answer was returned|The model didn't answer)/.test(content)
          ? { summaryAsTitle: true }
          : expect.not.objectContaining({ summaryAsTitle: true }),
      });
      return { ok: true, value: undefined };
    });

    await recordGatewaySessionRunFailure({
      target: {
        agentId: "main",
        storePath: "/synthetic/sessions.json",
        sessionKey: "agent:main:run-failure-copy",
        sessionId: "run-failure-copy",
      },
      runId: "failed-run",
      error,
      ...(error === "request timed out" ? { notice: content } : {}),
    });
  },
);

it.each([
  [
    'Session "Garden notes": its worktree was removed and could not be restored.',
    "Worktree snapshot is missing or invalid; restore the source repository snapshot before retrying. Send another message to retry, or start a new session.",
  ],
  [
    "This session's worktree storage is temporarily unavailable.",
    "Reconnect or mount the original storage, then retry. The registered checkout is retained.",
  ],
])("shows why a session worktree is unavailable: %s", async (title, description) => {
  expect.hasAssertions();
  vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
    if (report.kind !== "custom") {
      throw new Error("Expected a custom run-failure notice");
    }
    expect(report.selectReport(undefined)).toMatchObject({
      content: `${title} ${description}`,
      details: { presentation: { title, description } },
    });
    return { ok: true, value: undefined };
  });

  await recordGatewaySessionRunFailure({
    target: {
      agentId: "main",
      storePath: "/synthetic/sessions.json",
      sessionKey: "agent:main:worktree-failure",
      sessionId: "worktree-failure",
    },
    runId: "failed-run",
    error: new Error(`${title} ${description}`),
  });
});

it.each([
  [
    "degenerate_output",
    undefined,
    "⚠️ The model returned only blank output in a tool call, so OpenClaw stopped this reply. Earlier actions in this turn may have completed; ask it to continue, or choose another model.",
  ],
  [
    "incomplete_tool_call",
    undefined,
    "⚠️ The task couldn't finish. Some actions may have completed; check their results before continuing.",
  ],
  [
    "MCP_AUTHORIZATION_UNAVAILABLE",
    undefined,
    "OpenClaw couldn't check your sign-in. Wait a moment, then try again.",
    "auth_unavailable",
  ],
  [
    "refresh_contention",
    undefined,
    "Another sign-in is still in progress. Wait a moment, then try again.",
    "refresh_contention",
    "auth",
  ],
  ["unrecognized_provider_code", undefined, "Your request couldn't be completed."],
  ["ECONNREFUSED not a structured code", undefined, "Your request couldn't be completed."],
  [{ code: "degenerate_output" }, undefined, "Your request couldn't be completed."],
  [
    "degenerate_output",
    "Host-authored recovery instructions.",
    "Host-authored recovery instructions.",
  ],
])("keeps approved failure guidance (%j)", async (code, notice, content, kind?, reason?) => {
  expect.hasAssertions();
  vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
    if (report.kind !== "custom") {
      throw new Error("Expected a custom run-failure notice");
    }
    const saved = report.selectReport(undefined);
    expect(saved).toMatchObject({
      content,
      details: { cause: { provider: "fixture" }, ...(kind ? { summaryAsTitle: true } : {}) },
    });
    expect(saved?.details).not.toHaveProperty("cause.code");
    expect(saved?.details).not.toHaveProperty("cause.failoverReason");
    if (kind) {
      const description = "Wait a moment, then try again.";
      expect(saved?.details).toHaveProperty("presentation", {
        title: content.slice(0, -description.length).trimEnd(),
        description,
        recoveries: ["retry"],
      });
    }
    return { ok: true, value: undefined };
  });

  await recordGatewaySessionRunFailure({
    target: {
      agentId: "main",
      storePath: "/synthetic/sessions.json",
      sessionKey: "agent:main:provider-code",
      sessionId: "provider-code",
    },
    runId: "failed-run",
    error: "Opaque upstream diagnostic /fixture/private",
    errorObservation: {
      provider: "fixture",
      providerErrorCode: code,
      providerRuntimeFailureKind: kind,
      failoverReason: reason,
    },
    notice,
  });
});

it.each([
  [
    "billing",
    "⚠️ The AI service reported a billing problem. Check your account's credit balance and usage limits before trying again.",
  ],
  ["constructor", "Your request couldn't be completed."],
])(
  "renders a recognized provider reason without an error code (%s)",
  async (failoverReason, content) => {
    expect.hasAssertions();
    vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
      if (report.kind !== "custom") {
        throw new Error("Expected a custom run-failure notice");
      }
      expect(report.selectReport(undefined)).toMatchObject({ content });
      return { ok: true, value: undefined };
    });

    await recordGatewaySessionRunFailure({
      target: {
        agentId: "main",
        storePath: "/synthetic/sessions.json",
        sessionKey: "agent:main:provider-reason",
        sessionId: "provider-reason",
      },
      runId: "failed-run",
      error: "Opaque upstream diagnostic /fixture/private",
      errorObservation: { provider: "fixture", failoverReason },
    });
  },
);

it("keeps the Persistent chain failure and continuation action without provider data", async () => {
  expect.hasAssertions();
  vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
    if (report.kind !== "custom") {
      throw new Error("Expected a custom run-failure notice");
    }
    const saved = report.selectReport(undefined);
    expect(saved?.content).toContain("Persistent lost the response chain");
    expect(saved?.content).not.toContain("private");
    expect(saved?.details).toMatchObject({
      cause: { provider: "openai", code: "persistent_chain_lost" },
      presentation: { title: "Persistent lost the response chain", recoveries: ["retry"] },
    });
    return { ok: true, value: undefined };
  });
  await recordGatewaySessionRunFailure({
    target: {
      agentId: "main",
      storePath: "/synthetic/sessions.json",
      sessionKey: "agent:main:interrupted",
      sessionId: "interrupted",
    },
    runId: "failed-run",
    error: "Opaque private diagnostic",
    errorObservation: { provider: "openai", providerErrorCode: "persistent_chain_lost" },
  });
});

it("saves a credential gateway's missing key with vault guidance and no Models action", async () => {
  expect.hasAssertions();
  const guidance =
    "The credential gateway couldn't find credentials for this model provider. Add or reconnect the provider in your gateway or credential vault, then try again.";
  vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
    if (report.kind !== "custom") {
      throw new Error("Expected a custom run-failure notice");
    }
    const saved = report.selectReport(undefined);
    expect(saved?.content).toContain(guidance);
    expect(saved?.details).toMatchObject({
      cause: { provider: "anthropic", failoverReason: "auth", code: "gateway_credential_missing" },
      presentation: {
        title: "Credentials not found",
        description: guidance,
        recoveries: ["retry"],
      },
    });
    return { ok: true, value: undefined };
  });
  for (const error of ["Opaque private diagnostic", guidance]) {
    await recordGatewaySessionRunFailure({
      target: {
        agentId: "main",
        storePath: "/synthetic/sessions.json",
        sessionKey: "agent:main:missing-key",
        sessionId: "missing-key",
      },
      runId: "failed-run",
      error,
      errorObservation: {
        provider: "anthropic",
        failoverReason: "auth",
        providerErrorCode: "gateway_credential_missing",
        httpStatus: 401,
      },
    });
  }
});

it("keeps the update-required code and its instructions in the failure notice", async () => {
  expect.hasAssertions();
  const message =
    'gpt-6.2-sol needs a newer Codex than 0.164.0. Update your global Codex with "npm i -g @openai/codex", then restart the Gateway. Or choose another model.';
  vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
    if (report.kind !== "custom") {
      throw new Error("Expected a custom run-failure notice");
    }
    const appended = report.selectReport(undefined);
    expect(appended?.content).toContain("npm i -g @openai/codex");
    expect(appended?.details).toMatchObject({
      cause: { provider: "openai", code: "harness_update_required" },
      presentation: {
        title: "Harness update required",
        description:
          "This model needs a newer version of the harness. Start a new session for help updating it.",
        recoveries: ["start_new_session"],
      },
    });
    return { ok: true, value: undefined };
  });

  await recordGatewaySessionRunFailure({
    target: {
      agentId: "cx",
      storePath: "/synthetic/sessions.json",
      sessionKey: "agent:cx:update-required",
      sessionId: "update-required",
    },
    runId: "failed-run",
    error: message,
    errorObservation: { provider: "openai", providerErrorCode: "harness_update_required" },
  });
});

it.each([
  ...storageFailures.map(([, legacyError, summary]) => [legacyError, summary] as const),
  ...[
    "Synthetic run failure",
    "EACCES: permission denied, scandir '/synthetic/workspace-main'",
  ].map((error) => [error, error] as const),
])("resolves session-row error: %s", (error, expected) => {
  expect(resolveSessionRunError({ error }, "failed")).toBe(expected);
});

it("stores the live notice by default and a generic notice when history details are off", async () => {
  const { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot } =
    await import("../config/runtime-snapshot.js");
  const notice =
    "The AI service is having trouble.\n\nError details: Upstream refused this request";
  try {
    for (const labelled of [true, false]) {
      for (const enabled of [undefined, false]) {
        const error = labelled ? notice : "Upstream refused this request";
        setRuntimeConfigSnapshot({ messages: { providerErrorDetails: { history: enabled } } });
        vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
          if (report.kind !== "custom") {
            throw new Error("Expected a custom run-failure notice");
          }
          const saved = report.selectReport(undefined);
          const expected = labelled
            ? enabled === false
              ? "The AI service is having trouble."
              : notice
            : "Your request couldn't be completed.";
          expect(saved?.content).toBe(expected);
          if (labelled) {
            expect(saved?.details).toHaveProperty("desktopNotice", expected);
          }
          expect(saved?.details).toHaveProperty(
            "error",
            enabled === false ? expected : error.replace(/\s+/gu, " "),
          );
          return { ok: true, value: undefined };
        });
        await recordGatewaySessionRunFailure({
          target: {
            agentId: "main",
            storePath: "/synthetic/sessions.json",
            sessionKey: "agent:main:details",
            sessionId: "details",
          },
          runId: "failed-run",
          error,
          errorObservation: { provider: "fixture" },
          ...(labelled ? { notice, desktopNotice: notice } : {}),
        });
      }
    }
  } finally {
    clearRuntimeConfigSnapshot();
  }
});

it("records a text-tool-call warning only via explicit notice and summaryAsTitle metadata", async () => {
  const warning =
    "⚠️ The model wrote a tool call as text instead of calling the tool. No tool ran for that call. Please try again or use a model with native tool calling.";
  for (const explicit of [true, false]) {
    vi.mocked(appendSessionTranscriptReport).mockImplementation(async (_target, report) => {
      if (report.kind !== "custom") {
        throw new Error("Expected a custom run-failure notice");
      }
      const saved = report.selectReport(undefined);
      if (explicit) {
        expect(saved?.content).toBe(warning);
        expect(saved?.details).toMatchObject({
          summaryAsTitle: true,
          presentation: { title: warning },
        });
      } else {
        expect(saved?.content).toBe("Your request couldn't be completed.");
        expect(saved?.details).not.toHaveProperty("summaryAsTitle");
      }
      return { ok: true, value: undefined };
    });
    await recordGatewaySessionRunFailure({
      target: {
        agentId: "main",
        storePath: "/synthetic/sessions.json",
        sessionKey: "agent:main:text-tool-call",
        sessionId: "text-tool-call",
      },
      runId: "failed-run",
      error: warning,
      ...(explicit ? { notice: warning, summaryAsTitle: true as const } : {}),
    });
  }
});

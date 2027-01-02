import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { FailoverError } from "../../agents/failover-error.js";
import { AgentHarnessModelRequestPolicyError } from "../../agents/harness/errors.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import {
  createDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../../infra/diagnostic-trace-propagation.js";
import { createDiagnosticLogRecordCapture } from "../../logging/test-helpers/diagnostic-log-capture.js";
import { createWarnLogCapture } from "../../logging/test-helpers/warn-log-capture.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";

const runIsolatedCompletion = vi.hoisted(() => vi.fn());
const resolveSimpleCompletionSelectionForAgent = vi.hoisted(() => vi.fn());

vi.mock("../../agents/isolated-completion.js", () => ({ runIsolatedCompletion }));
// mock-isolation: Keep label fallback tests independent of real provider and catalog state.
vi.mock("../../agents/simple-completion-selection.js", () => ({
  resolveSimpleCompletionSelectionForAgent,
}));

import {
  generateConversationLabel,
  generateConversationLabelWithFallback,
  type ConversationLabelParams,
} from "./conversation-label-generator.js";

const baseParams = { userMessage: "Message", prompt: "Prompt", cfg: {} };
const params = {
  ...baseParams,
  userMessage: "Need help with invoices",
  prompt: "Generate a label",
  agentId: "billing",
  utilityModelRef: "openai/gpt-mini@work",
  regularModelRef: "openai/gpt-main@work",
  preferredProfile: "work",
  timeoutMs: 15_000,
};
const generate = (overrides: Partial<ConversationLabelParams>) =>
  generateConversationLabel({ ...baseParams, ...overrides });
const fallback = (
  overrides: Partial<Parameters<typeof generateConversationLabelWithFallback>[0]>,
) => generateConversationLabelWithFallback({ ...params, ...overrides });
const attemptedModels = () => runIsolatedCompletion.mock.calls.map(([request]) => request.model);
const attemptedRoutes = (...fields: string[]) =>
  runIsolatedCompletion.mock.calls.map(([request]) => fields.map((field) => request[field]));
const unavailable = () =>
  new FailoverError("Fixture server unavailable", { reason: "server_error" });
function expectCompletion(request: Record<string, unknown>) {
  expect(runIsolatedCompletion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(request));
}
function modelConfig(
  model: string | { primary: string; fallbacks: string[] } | undefined,
  primary: string,
  fallbacks: string[],
) {
  return {
    agents: { defaults: { ...(model ? { model } : {}), utilityModel: { primary, fallbacks } } },
    plugins: { enabled: false },
  };
}

function resolveSelection({ modelRef, useUtilityModel, agentDir }: Record<string, unknown>) {
  const ref =
    typeof modelRef === "string"
      ? modelRef
      : useUtilityModel
        ? "openai/gpt-mini@work"
        : "openai/gpt-main@work";
  const [rawModel, profileId] = ref.split("@");
  const model = rawModel ?? "";
  const slash = model.indexOf("/");
  return {
    provider: model.slice(0, slash),
    modelId: model.slice(slash + 1),
    profileId,
    agentDir: typeof agentDir === "string" ? agentDir : "/tmp/openclaw-agent",
  };
}

beforeEach(() => {
  runIsolatedCompletion.mockReset();
  resolveSimpleCompletionSelectionForAgent.mockReset();
  resolveSimpleCompletionSelectionForAgent.mockImplementation(resolveSelection);
  runIsolatedCompletion.mockResolvedValue({ text: "Topic label" });
});

describe("generateConversationLabel", () => {
  it("uses utility backups for implicit thread and topic labels", async ({ onTestFinished }) => {
    const exported: (string | undefined)[] = [];
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        resolveTraceContext: () => undefined,
        startBackgroundCompletion(trace) {
          exported.push(trace.spanId);
          return () => {};
        },
      }),
    );
    const parents = new Set<string | undefined>();
    runIsolatedCompletion.mockImplementation(async ({ model }) => {
      parents.add(getActiveDiagnosticTraceContext()?.spanId);
      if (model === "gpt-mini") {
        throw unavailable();
      }
      return { text: "Garden planning" };
    });

    await expect(
      generate({
        cfg: modelConfig("openai/gpt-main", "openai/gpt-mini", ["openai/utility-backup"]),
        agentId: "main",
      }),
    ).resolves.toBe("Garden planning");
    expect([...parents]).toEqual([expect.any(String)]);
    expect(exported).toEqual([...parents]);
    expect(attemptedRoutes("model", "streamParamsMode")).toEqual([
      ["gpt-mini", undefined],
      ["utility-backup", undefined],
    ]);
  });

  it("forwards preferred stream params across utility backups and primary fallback", async () => {
    runIsolatedCompletion.mockImplementation(async ({ model }) => {
      if (model !== "gpt-main") {
        throw unavailable();
      }
      return { text: "Garden planning" };
    });

    await expect(
      generate({
        cfg: modelConfig("openai/gpt-main", "openai/gpt-mini", ["openai/utility-backup"]),
        agentId: "main",
        streamParamsMode: "preferred",
      }),
    ).resolves.toBe("Garden planning");
    expect(attemptedRoutes("model", "streamParamsMode")).toEqual([
      ["gpt-mini", "preferred"],
      ["utility-backup", "preferred"],
      ["gpt-main", "preferred"],
    ]);
  });

  it("marks an empty label attempt as failed without changing its result", async ({
    onTestFinished,
  }) => {
    const end = vi.fn();
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        resolveTraceContext: () => undefined,
        startBackgroundCompletion: () => end,
      }),
    );
    runIsolatedCompletion.mockResolvedValue({ text: "  " });
    await expect(generate({ modelRef: "openai/gpt-main" })).resolves.toBeNull();
    expect(runIsolatedCompletion).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("does not try another model after a policy blocks the text", async () => {
    runIsolatedCompletion.mockRejectedValue(new AgentHarnessModelRequestPolicyError());
    await expect(
      generate({
        cfg: modelConfig("openai/gpt-main", "openai/gpt-mini", ["openai/utility-backup"]),
        agentId: "main",
      }),
    ).rejects.toThrow(AgentHarnessModelRequestPolicyError);
    expect(attemptedRoutes("model")).toEqual([["gpt-mini"]]);
  });

  it("warns once per model per minute without exposing provider errors or title source", async () => {
    const warningLog = createWarnLogCapture("conversation-label");
    const logs = createDiagnosticLogRecordCapture();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    runIsolatedCompletion.mockRejectedValue(new Error("secret-bearing provider failure"));
    const warningParams = {
      modelRef: "warning-provider/always-thinking@private-profile",
      prompt: "Generate a title",
      userMessage: "Private title source",
    };
    const request = createDiagnosticTraceContext();
    const expectFailure = () =>
      expect(runWithDiagnosticTraceContext(request, () => generate(warningParams))).rejects.toThrow(
        "conversation label generation failed",
      );
    try {
      await expectFailure();
      now += 30_000;
      await expectFailure();
      now += 30_001;
      await expectFailure();
      await logs.flush();
      const warnings = logs.records.filter((record) =>
        record.message.includes("Conversation label generation failed"),
      );
      expect(warnings).toHaveLength(2);
      for (const warning of warnings) {
        expect(warning.trace).toEqual(request);
        expect(warning.message).toContain("warning-provider/always-thinking");
        expect(warning.message).toContain("utilityModel");
        expect(JSON.stringify(warning)).not.toMatch(
          /secret-bearing|private-profile|Private title source/,
        );
      }
    } finally {
      clock.mockRestore();
      logs.cleanup();
      warningLog.cleanup();
    }
  });

  it("makes no utility attempt or warning when the role refuses every utility model", async () => {
    const warningLog = createWarnLogCapture("conversation-label");
    const logs = createDiagnosticLogRecordCapture();
    const cfg = {
      agents: {
        entries: { main: {} },
        defaults: modelConfig("openai/gpt-main", "openai/gpt-mini", []).agents.defaults,
      },
    };
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "label-guest",
      scopes: ["operator.write"],
      modelPolicy: prepareOperatorModelPolicy({
        cfg,
        policy: { sourceAgent: "main", allow: ["openai/gpt-main"] },
        manifestPlugins: [],
      }),
    });
    try {
      await expect(generate({ cfg, agentId: "main", operatorAuthority })).resolves.toBe(
        "Topic label",
      );
      await logs.flush();
      expect(
        logs.records.filter((record) => record.message.includes("Conversation label generation")),
      ).toEqual([]);
      expectCompletion({ model: "gpt-main", operatorAuthority });
    } finally {
      logs.cleanup();
      warningLog.cleanup();
    }
  });

  it.each<{ primary: string; sessionRuntime?: string }>([
    { primary: "claude-sonnet" },
    { primary: "claude-opus", sessionRuntime: "openclaw" },
  ])(
    "keeps the utility label on its selected runtime ($primary, session=$sessionRuntime)",
    async ({ primary, sessionRuntime }) => {
      const cfg = {
        agents: {
          defaults: {
            model: `anthropic/${primary}`,
            models: { [`anthropic/${primary}`]: { agentRuntime: { id: "claude-cli" } } },
          },
        },
      };
      const metadataSnapshot = createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "anthropic",
            providers: ["anthropic"],
            modelCatalog: {
              providers: { anthropic: { defaultUtilityModel: "claude-haiku", models: [] } },
            },
          },
        ],
      });
      await withPluginRuntimeGenerationScope({ metadataSnapshot }, () =>
        generateConversationLabelWithFallback({
          ...baseParams,
          cfg,
          agentId: "main",
          timeoutMs: 15_000,
          utilityModelRef: "anthropic/claude-haiku",
          regularModelRef: `anthropic/${primary}`,
          agentHarnessRuntimeOverride: sessionRuntime,
        }),
      );
      expectCompletion({
        model: "claude-haiku",
        agentHarnessRuntimeOverride: sessionRuntime ?? "claude-cli",
      });
    },
  );

  it.each([
    [undefined, undefined, 15_000],
    [0, undefined, 15_000],
    [500, undefined, 500],
    [45_000, undefined, 45_000],
    [45_000, 900, 900],
    [500, 0, 500],
  ] as const)(
    "dispatches conversation-label %s or explicit %s milliseconds independently of session-title",
    async (configured, timeoutMs, expected) => {
      vi.useFakeTimers();
      try {
        await generate({
          cfg: {
            timeouts: {
              "session-title": 1_000,
              ...(configured === undefined ? {} : { "conversation-label": configured }),
            },
          },
          modelRef: "anthropic/claude-haiku@team",
          timeoutMs,
        });
        expectCompletion({
          provider: "anthropic",
          model: "claude-haiku",
          authProfileId: "team",
          timeoutMs: expected,
          streamParams: { temperature: 0.2 },
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    [undefined, undefined, 15_000],
    [4_000, undefined, 4_000],
    [4_000, 60_000, 60_000],
  ] as const)(
    "gives each utility fallback the full budget (conversation-label: %s, caller: %s)",
    async (configured, timeoutMs, expected) => {
      vi.useFakeTimers();
      try {
        runIsolatedCompletion
          .mockImplementationOnce(async () => {
            vi.advanceTimersByTime(expected - 1_000);
            throw unavailable();
          })
          .mockImplementationOnce(async () => {
            vi.advanceTimersByTime(2_000);
            return { text: "Recovered thread title" };
          });
        await expect(
          generate({
            cfg: {
              ...modelConfig(undefined, "openai/gpt-mini", ["openai/gpt-backup"]),
              timeouts: {
                "session-title": 1_000,
                ...(configured === undefined ? {} : { "conversation-label": configured }),
              },
            },
            timeoutMs,
          }),
        ).resolves.toBe("Recovered thread title");
        expect(attemptedRoutes("model", "timeoutMs")).toEqual([
          ["gpt-mini", expected],
          ["gpt-backup", expected],
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps the full default for the main model after a slow utility failure", async () => {
    vi.useFakeTimers();
    try {
      runIsolatedCompletion
        .mockImplementationOnce(async () => {
          vi.advanceTimersByTime(14_000);
          throw unavailable();
        })
        .mockResolvedValueOnce({ text: "Primary title" });
      await expect(fallback({})).resolves.toBe("Primary title");
      expect(attemptedRoutes("model", "timeoutMs")).toEqual([
        ["gpt-mini", 15_000],
        ["gpt-main", 15_000],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("spends only the remaining budget on the main model and aborts it at the original deadline", async () => {
    vi.useFakeTimers();
    const started = createDeferredCore();
    try {
      runIsolatedCompletion
        .mockImplementationOnce(async () => {
          vi.advanceTimersByTime(600);
          throw unavailable();
        })
        .mockImplementationOnce(({ abortSignal }: { abortSignal: AbortSignal }) => {
          started.resolve();
          return new Promise((_, reject) => {
            abortSignal.addEventListener(
              "abort",
              () =>
                reject(
                  abortSignal.reason instanceof Error ? abortSignal.reason : new Error("Aborted"),
                ),
              { once: true },
            );
          });
        });
      const label = fallback({
        deadline: performance.now() + 1_000,
        cfg: { timeouts: { "conversation-label": 200 } },
      });
      const rejected = expect(label).rejects.toThrow();
      await started.promise;
      expect(attemptedRoutes("model", "timeoutMs")).toEqual([
        ["gpt-mini", 1_000],
        ["gpt-main", 400],
      ]);
      await vi.advanceTimersByTimeAsync(400);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["retired", "aborted"] as const)(
    "allows utility fallback only while its caller is active (%s)",
    async (state) => {
      const abort = new AbortController();
      const expired = new Error("The label owner retired.");
      let current = true;
      runIsolatedCompletion
        .mockImplementationOnce(async () => {
          current = state !== "retired";
          if (state === "aborted") {
            abort.abort(expired);
          }
          throw new Error("utility unavailable");
        })
        .mockResolvedValueOnce({ text: "Primary title" });

      const label = generate({
        abortSignal: abort.signal,
        assertCurrent() {
          if (!current) {
            throw expired;
          }
        },
      });
      await expect(label).rejects.toBe(expired);
      expect(runIsolatedCompletion).toHaveBeenCalledOnce();
    },
  );

  it("stops the utility chain when its owner retires during an attempt", async () => {
    const retired = new Error("The title owner retired.");
    let current = true;
    runIsolatedCompletion.mockImplementation(async (request: { assertCurrent?: () => void }) => {
      request.assertCurrent?.();
      current = false;
      request.assertCurrent?.();
      return { text: "Stale title" };
    });
    const label = generate({
      cfg: modelConfig("openai/gpt-main", "openai/gpt-mini", ["openai/utility-backup"]),
      agentId: "main",
      abortSignal: new AbortController().signal,
      assertCurrent() {
        if (!current) {
          throw retired;
        }
      },
    });
    await expect(label).rejects.toBe(retired);
    expect(attemptedModels()).toEqual(["gpt-mini"]);
  });

  it("bounds without splitting surrogate pairs", async () => {
    runIsolatedCompletion.mockResolvedValue({ text: `${"a".repeat(11)}😀tail` });

    await expect(generate({ maxLength: 12 })).resolves.toBe("a".repeat(11));
  });
});

describe("generateConversationLabelWithFallback", () => {
  it("does not repeat a regular model already attempted by the utility chain", async () => {
    runIsolatedCompletion.mockRejectedValue(unavailable());
    await expect(
      fallback({ cfg: modelConfig(undefined, "openai/gpt-mini", ["openai/gpt-main"]) }),
    ).rejects.toThrow("conversation label generation failed");
    expect(attemptedModels()).toEqual(["gpt-mini", "gpt-main"]);
  });

  it("re-runs the regular model with the session runtime override after a utility attempt without it", async () => {
    runIsolatedCompletion.mockImplementation(
      async (request: { model?: string; agentHarnessRuntimeOverride?: string }) => {
        if (request.model === "gpt-main" && request.agentHarnessRuntimeOverride === "codex") {
          return { text: "Runtime recovery label" };
        }
        throw unavailable();
      },
    );
    await expect(
      fallback({
        cfg: modelConfig(undefined, "openai/gpt-mini", ["openai/gpt-main"]),
        agentHarnessRuntimeOverride: "codex",
      }),
    ).resolves.toBe("Runtime recovery label");
    expect(attemptedRoutes("model", "agentHarnessRuntimeOverride")).toEqual([
      ["gpt-mini", "codex"],
      ["gpt-main", undefined],
      ["gpt-main", "codex"],
    ]);
  });

  it.each(["regular model", "exhausted"] as const)(
    "uses the utility chain before the existing label recovery: %s",
    async (outcome) => {
      const cfg = modelConfig(
        { primary: "label-test/main", fallbacks: ["label-test/main-backup"] },
        "label-test/utility",
        ["label-test/utility-backup"],
      );
      const parents = new Set<string | undefined>();
      runIsolatedCompletion.mockImplementation(async ({ model }) => {
        parents.add(getActiveDiagnosticTraceContext()?.spanId);
        if (model === "main" && outcome === "regular model") {
          return { text: "Garden planning" };
        }
        throw unavailable();
      });

      const dashboard = createDiagnosticTraceContext();
      const label = runWithDiagnosticTraceContext(dashboard, () =>
        fallback({
          cfg,
          utilityModelRef: "label-test/utility",
          regularModelRef: "label-test/main",
        }),
      );

      if (outcome === "exhausted") {
        await expect(label).rejects.toThrow("conversation label generation failed");
      } else {
        await expect(label).resolves.toBe("Garden planning");
      }
      expect(attemptedModels()).toEqual(["utility", "utility-backup", "main"]);
      expect([...parents]).toEqual([dashboard.spanId]);
    },
  );

  it.each([false, true])("skips denied utility primary (fallback=%s)", async (hasFallback) => {
    const cfg = {
      agents: {
        entries: { main: {} },
        defaults: modelConfig(
          "label-test/regular",
          "label-test/utility",
          hasFallback ? ["label-test/backup"] : [],
        ).agents.defaults,
      },
    };
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "label-reader",
      scopes: ["operator.write"],
      modelPolicy: prepareOperatorModelPolicy({
        cfg,
        policy: {
          sourceAgent: "main",
          allow: ["label-test/*"],
          deny: ["label-test/utility"],
        },
        manifestPlugins: [],
      }),
    });
    await expect(
      fallback({
        cfg,
        agentId: "main",
        utilityModelRef: "label-test/utility",
        regularModelRef: "label-test/regular",
        operatorAuthority,
      }),
    ).resolves.toBe("Topic label");
    expectCompletion({
      provider: "label-test",
      model: hasFallback ? "backup" : "regular",
      operatorAuthority,
    });
  });

  it("records an exhausted failure after fallback normalization rejects the result", async () => {
    runIsolatedCompletion
      .mockRejectedValueOnce(new Error("secret-bearing provider failure"))
      .mockResolvedValueOnce({ text: "Title:" });

    await expect(
      fallback({ normalizeLabel: (label) => (label === "Title:" ? null : label) }),
    ).rejects.toThrow("conversation label generation failed (utility)");
    expect(runIsolatedCompletion).toHaveBeenCalledTimes(2);
  });

  it.each([
    { utilityModelRef: "openai/gpt-mini", provider: "openai", runtime: "codex", profile: "work" },
    { utilityModelRef: "anthropic/claude-haiku", provider: "anthropic" },
  ])("preserves compatible runtime and profile for $utilityModelRef fallback", async (row) => {
    if (row.provider === "openai") {
      runIsolatedCompletion.mockResolvedValueOnce({ text: "<think>private" });
    } else {
      runIsolatedCompletion.mockRejectedValueOnce(new Error("utility unavailable"));
    }
    runIsolatedCompletion.mockResolvedValueOnce({ text: "Primary title" });
    await expect(
      fallback({ utilityModelRef: row.utilityModelRef, agentHarnessRuntimeOverride: "codex" }),
    ).resolves.toBe("Primary title");
    expect(attemptedRoutes("provider", "agentHarnessRuntimeOverride", "authProfileId")).toEqual([
      [row.provider, row.runtime, row.profile],
      ["openai", "codex", "work"],
    ]);
  });

  it("utilityOnly returns null without inference when the utility model resolves onto the primary", async () => {
    await expect(
      fallback({ utilityModelRef: params.regularModelRef, utilityOnly: true }),
    ).resolves.toBeNull();
    expect(runIsolatedCompletion).not.toHaveBeenCalled();
  });

  it("uses the regular candidate directly when no utility model exists", async () => {
    const { utilityModelRef: _utilityModelRef, ...regularOnlyParams } = params;
    await generateConversationLabelWithFallback({
      ...regularOnlyParams,
      streamParamsMode: "preferred",
    });
    expectCompletion({ model: "gpt-main", streamParamsMode: "preferred" });
  });
});

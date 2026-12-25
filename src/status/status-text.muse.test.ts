import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import type { AgentRunAttemptTerminal } from "../agents/agent-run-terminal-outcome.js";
import type { AgentHarnessAttemptParamsV2 } from "../agents/harness/types.js";
import { prepareCandidateModelProfile } from "../agents/model-profile-selection.js";
import { createModelRuntimeChoiceOwnerFixture } from "../agents/model-runtime-choice.test-support.js";
import { resolveThinkingSelection } from "../agents/model-thinking-default.js";
import * as preparedCatalog from "../agents/prepared-model-catalog.js";
import { AuthStorage, ModelRegistry } from "../agents/sessions/index.js";
import type { ThinkLevel } from "../auto-reply/thinking.shared.js";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.js";
import {
  normalizeSupportDiagnosticErrorCode,
  redactSupportDiagnosticLine,
  type SupportRedactionContext,
} from "../logging/diagnostic-support-redaction.js";
import { loadPluginRegistryHandle } from "../plugins/loader.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { disposePluginRegistryInstances } from "../plugins/runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { buildStatusText } from "./status-text.js";

const requireHost = createRequire(import.meta.url);
const { createOperationalRunInstanceRef, prepareAgentRunAdmission } = requireHost(
  "../agents/admitted-run-context.ts",
) as typeof import("../agents/admitted-run-context.js"); // SAFETY: Both specifiers name the run admission owner.
const { createAgentHarnessHostCapabilities } = requireHost(
  "../agents/harness/host-capability.ts",
) as typeof import("../agents/harness/host-capability.js"); // SAFETY: Both specifiers name the host capability factory.
const { resolveAgentHarnessOwnerPluginId, resolveAgentHarnessQueueInputAdapter } = requireHost(
  "../agents/harness/registry.ts",
) as typeof import("../agents/harness/registry.js"); // SAFETY: Both specifiers name the harness registry.
const { withPreparedEmbeddedRunToolAuthority } = requireHost(
  "../agents/harness/tool-authority.runtime.ts",
) as typeof import("../agents/harness/tool-authority.runtime.js"); // SAFETY: Both specifiers name the turn authority owner.

vi.mock("../agents/model-profiles/plugin-bindings.generated.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../agents/model-profiles/plugin-bindings.generated.js")>();
  const profile = expectDefined(
    actual.PLUGIN_MODEL_PROFILE_BINDINGS.find(
      ([resource]) => resource.metadata.name === "meta-muse-spark-1-3",
    )?.[0],
    "shipped Muse Spark profile",
  );
  const { common } = profile.spec;
  const behavior = common?.behavior;
  const chat = behavior?.chat;
  const defaults = chat?.defaults;
  const reasoning = defaults?.reasoning;
  if (reasoning?.level !== "high") {
    throw new Error("Expected the shipped Muse Spark profile to declare High");
  }
  const alternateProfile: typeof profile = {
    ...profile,
    spec: {
      ...profile.spec,
      common: {
        ...common,
        behavior: {
          ...behavior,
          chat: {
            ...chat,
            defaults: { ...defaults, reasoning: { ...reasoning, level: "medium" } },
          },
        },
      },
    },
  };
  return {
    ...actual,
    PLUGIN_MODEL_PROFILE_BINDINGS: actual.PLUGIN_MODEL_PROFILE_BINDINGS.map(
      ([resource, selector]) =>
        [resource === profile ? alternateProfile : resource, selector] as const,
    ),
  };
});

function describeMuseFixtureError(error: unknown, redaction: SupportRedactionContext) {
  if (typeof error === "string") {
    return { message: redactSupportDiagnosticLine(error, redaction, 200) };
  }
  if (!isRecord(error)) {
    return typeof error;
  }
  const { name, code, message } = error;
  const knownName = ["Error", "AbortError", "TimeoutError", "MspError", "ProtocolError"].find(
    (known) => known === name,
  );
  return {
    name: knownName ?? "unknown",
    code:
      knownName === "MspError" && typeof code === "number" && Number.isSafeInteger(code)
        ? code
        : normalizeSupportDiagnosticErrorCode(typeof code === "string" ? code : undefined),
    message:
      typeof message === "string"
        ? redactSupportDiagnosticLine(message, redaction, 200)
        : undefined,
  };
}

function describeMusePeerFrame(line: string): string {
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch {
    return "invalid frame";
  }
  if (!isRecord(frame)) {
    return "invalid frame";
  }
  if (frame.event === "spawn") {
    return "spawn";
  }
  if (frame.event === "terminal") {
    const outcome = ["completed", "cancelled", "failed"].find((known) => known === frame.terminal);
    return `terminal:${outcome ?? "unknown"}`;
  }
  const method = [
    "initialize",
    "initialized",
    "model/list",
    "session/start",
    "session/resume",
    "turn/start",
    "turn/interrupt",
  ].find((known) => known === frame.method);
  return method ?? "other frame";
}

async function describeMuseAttemptFailure(
  terminal: Exclude<AgentRunAttemptTerminal, { kind: "ok" }> | undefined,
  requestLog: string,
  redaction: SupportRedactionContext,
): Promise<string> {
  const contents = await readFile(requestLog, "utf8").catch(() => undefined);
  const peer =
    contents === undefined
      ? "log unavailable"
      : contents.trimEnd().split("\n").filter(Boolean).slice(-16).map(describeMusePeerFrame);
  const failure = terminal?.kind === "failed" ? terminal : terminal?.failure;
  const error = failure?.error;
  const cause = isRecord(error) ? error.cause : undefined;
  return JSON.stringify({
    worker: { node: process.versions.node, bun: process.versions.bun ?? null },
    kind: terminal?.kind ?? "missing",
    source: terminal?.source,
    phase: terminal?.kind === "timeout" ? terminal.phase : undefined,
    aborted: terminal && "aborted" in terminal ? terminal.aborted : undefined,
    failureSource: failure?.source,
    error: failure ? describeMuseFixtureError(error, redaction) : undefined,
    cause: cause === undefined ? undefined : describeMuseFixtureError(cause, redaction),
    peer,
  });
}

it("uses the same accepted Muse profile default for status and the bound MSP session", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const binaryPath = fileURLToPath(
      new URL("../../extensions/muse/src/test-support/fake-muse.mjs", import.meta.url),
    );
    const cfg: OpenClawConfig = {
      plugins: {
        enabled: true,
        allow: ["meta", "muse"],
        entries: { meta: { enabled: true }, muse: { enabled: true, config: { binaryPath } } },
        slots: { memory: "none" },
      },
    };
    await state.writeConfig(cfg);
    const registry = loadPluginRegistryHandle({
      config: cfg,
      workspaceDir: state.workspaceDir,
      env: state.env,
      onlyPluginIds: ["meta", "muse"],
      cache: false,
      throwOnLoadError: true,
    });
    const requestLog = state.path("msp-requests.jsonl");
    vi.stubEnv("MUSE_REQUEST_LOG", requestLog);
    try {
      const provider = "meta";
      const modelId = "muse-spark-1.3";
      const runtime = "muse";
      const registration = expectDefined(
        registry.providers.find(
          ({ pluginId, provider: plugin }) => pluginId === provider && plugin.id === provider,
        ),
        "registered Meta provider",
      );
      expect(registration.provider.resolveThinkingProfile).toBeTypeOf("function");
      const { harness } = expectDefined(
        registry.agentHarnesses.find(
          (entry) => entry.pluginId === runtime && entry.harness.id === runtime,
        ),
        "registered Muse harness",
      );
      const record = expectDefined(
        registry.plugins.find(({ id }) => id === runtime),
        "Muse record",
      );
      const instance = expectDefined(getPluginInstance(record), "Muse owner instance");
      const row = { provider, id: modelId, name: "Muse Spark 1.3", nativeRuntime: runtime };
      const preparedModelProfile = prepareCandidateModelProfile({
        provider,
        modelId,
        wireModelId: row.id,
        runtime,
        policy: registration.provider,
      });
      expect(preparedModelProfile.modelProfile.resolved).toMatchObject({
        profileId: "openclaw/meta-muse-spark-1-3",
        selection: { source: "model" },
      });
      const input = {
        cfg,
        provider,
        model: modelId,
        catalog: [row],
        agentRuntime: runtime,
        providerPolicySource: registry,
      };
      expect(resolveThinkingSelection(input)).toMatchObject({
        requestedLevel: "high",
        level: "high",
      });
      const implicit = resolveThinkingSelection({ ...input, preparedModelProfile });
      expect(implicit).toEqual({
        requestedLevel: "medium",
        level: "medium",
        supported: true,
        requestedProfileDefault: true,
      });
      const explicit = resolveThinkingSelection({ ...input, level: "off", preparedModelProfile });
      expect(explicit).toEqual({ requestedLevel: "off", level: "off", supported: true });

      const scope = {
        agentId: "main",
        sessionId: randomUUID(),
        sessionKey: "agent:main:muse-profile",
        storePath: state.statePath("sessions.sqlite"),
      };
      await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: Date.now() });
      const authStorage = AuthStorage.inMemory();
      const modelRegistry = ModelRegistry.inMemory(authStorage);
      const run = (thinkLevel: ThinkLevel, prompt: string) =>
        instance.runInRegistry(registry, async () => {
          const attempt: Omit<AgentHarnessAttemptParamsV2, "hostCapabilities"> = {
            ...scope,
            runId: randomUUID(),
            workspaceDir: state.workspaceDir,
            agentDir: state.agentDir("main"),
            config: cfg,
            provider,
            modelId,
            model: {
              ...row,
              api: "openai-responses",
              baseUrl: "https://api.meta.ai/v1",
              reasoning: true,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 8192,
            },
            sessionTarget: scope,
            sessionFile: formatSqliteSessionFileMarker(scope),
            authStorage,
            authProfileStore: { version: 1, profiles: {} },
            modelRegistry,
            thinkLevel,
            prompt,
            timeoutMs: MAX_TIMER_TIMEOUT_MS,
            abortSignal: signal,
          };
          expect(resolveAgentHarnessOwnerPluginId(harness)).toBe(runtime);
          const queueInputAdapter = resolveAgentHarnessQueueInputAdapter(harness);
          const admission = prepareAgentRunAdmission({
            cfg,
            facts: {
              runId: attempt.runId,
              agentId: scope.agentId,
              ingress: { kind: "system", boundary: "plugin-test-runtime", state: "present" },
            },
            operationalRunInstance: createOperationalRunInstanceRef(attempt.runId),
          });
          try {
            const admittedRunContext = await admission.admit("plugin-harness", runtime);
            const host = createAgentHarnessHostCapabilities({
              attempt: { ...attempt, admittedRunContext },
              pluginId: runtime,
            });
            try {
              return await withPreparedEmbeddedRunToolAuthority(
                { admittedRunContext, queueInputAdapter },
                { ...attempt, hostCapabilities: host.capabilities },
                undefined,
                (admitted) => harness.runAttempt(admitted),
              );
            } finally {
              host.close();
            }
          } finally {
            admission.close();
          }
        });
      for (const [level, prompt] of [
        [explicit.level, "hello"],
        [implicit.level, "next"],
      ] as const) {
        const result = await run(level, prompt);
        const terminal = "terminal" in result ? result.terminal : undefined;
        let diagnostic: string | undefined;
        if (terminal?.kind !== "ok") {
          const detail = await describeMuseAttemptFailure(terminal, requestLog, {
            env: state.env,
            stateDir: state.stateDir,
          });
          diagnostic = `think=${level}: ${detail}`;
        }
        expect(terminal?.kind, diagnostic).toBe("ok");
      }
      const requests: Array<{
        method?: string;
        params?: { sessionId?: string; reasoningEffort?: string };
      }> = (await readFile(requestLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const starts = requests.filter(({ method }) => method === "session/start");
      expect(starts).toHaveLength(1);
      expect(starts[0]?.params).toMatchObject({ providerId: provider, modelId });
      const turns = requests.filter(({ method }) => method === "turn/start");
      const sessionId = turns[0]?.params?.sessionId;
      expect(sessionId).toEqual(expect.any(String));
      expect(turns.map(({ params }) => params)).toMatchObject([
        { sessionId, reasoningEffort: "minimal" },
        { sessionId, reasoningEffort: "medium" },
      ]);

      const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
        workspaceDir: state.workspaceDir,
        pluginRegistry: registry,
        modelCatalog: { entries: [row], routeVariants: [row] },
      });
      using preparedOwner = vi
        .spyOn(preparedCatalog, "getPreparedModelCatalogOwnerSnapshot")
        .mockReturnValue(owner);
      const status = await buildStatusText({
        cfg,
        provider,
        model: modelId,
        sessionKey: scope.sessionKey,
        storePath: scope.storePath,
        statusChannel: "mobilechat",
        workspaceDir: state.workspaceDir,
        resolvedHarness: runtime,
        resolvedThinkLevel: "high",
        resolvedVerboseLevel: "off",
        resolvedReasoningLevel: "off",
        thinkingExplicit: false,
        resolveDefaultThinkingLevel: async () => "high",
        isGroup: false,
        defaultGroupActivation: () => "mention",
        modelAuthOverride: "api-key",
        includeTranscriptUsage: false,
        pluginHealthLineOverride: "Plugins: test",
      });
      expect(status).toContain("think medium");
      expect(preparedOwner).toHaveBeenCalledTimes(1);
    } finally {
      try {
        await disposePluginRegistryInstances(registry);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });
});

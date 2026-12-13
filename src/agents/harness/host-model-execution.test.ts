import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, onTestFinished, vi } from "vitest";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import {
  bindOperatorModelExecution,
  prepareSystemAgentRunAdmission,
  type AdmittedRunOperatorAuthority,
} from "../admitted-run-context.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import type { PreparedNativeSessionRuntime } from "../embedded-agent-runner/run/model-setup.js";
import { prepareOperatorModelPolicy } from "../operator-model-policy.js";
import { makeEmbeddedRunnerAttempt } from "../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createAgentHarnessHostCapabilities } from "./host-capability.js";
import { getRegisteredAgentHarness, registerAgentHarness } from "./registry.js";
import { runAgentHarnessAttempt, runAgentHarnessSettledTurnFinalization } from "./selection.js";
import { createHarnessAttemptParams } from "./selection.test-support.js";
import type { AgentHarness } from "./types.js";
type ModelPolicy = ReturnType<typeof prepareOperatorModelPolicy>;
type HarnessMode = "fresh" | "host" | "native";
type AccessGrants = Array<"daybreak_blue" | "daybreak_red">;
type RolePolicy = NonNullable<AdmittedRunOperatorAuthority["rolePolicy"]>;

const cfg = { agents: { defaults: { model: "fixture/a" } } };
const permittedModel = { provider: "fixture", model: "a" };
const exactModelPolicy = { nativeModelPolicySupport: "exact" } as const;
const deniedModel = "operator role cannot use this model";
const inactive = "no longer active";
const policy = prepareOperatorModelPolicy({ cfg, policy: {}, manifestPlugins: [] });
const result = makeEmbeddedRunnerAttempt({
  sessionIdUsed: "session-1",
  assistantTexts: ["done"],
});

function accessRole(cyber?: AccessGrants): RolePolicy {
  return {
    sessionAccessCap: "none",
    sandboxRequired: false,
    agents: "*",
    ...(cyber ? { accessPrograms: { cyber } } : {}),
  };
}

function createAuthority(
  modelPolicy: ModelPolicy | undefined,
  signal?: AbortSignal,
  rolePolicy?: RolePolicy,
  scopes = ["operator.write"],
) {
  const state = { holds: 0 };
  const source = createTestOperatorAuthority({
    profileId: "model-policy-fixture",
    scopes,
    rolePolicy,
    signal,
    modelPolicy,
    retain() {
      state.holds++;
      return () => {
        state.holds--;
      };
    },
  });
  return {
    source,
    state,
  };
}

async function createHarness(
  mode: HarnessMode,
  restricted: boolean,
  capabilities: Pick<AgentHarness, "nativeModelPolicySupport" | "conversationToolPolicySupport">,
  rolePolicy?: RolePolicy,
  scopes?: string[],
) {
  const authority = createAuthority(restricted ? policy : undefined, undefined, rolePolicy, scopes);
  const { source, state } = authority;
  const admission = prepareSystemAgentRunAdmission(
    cfg,
    "model-policy",
    "main",
    "test",
    undefined,
    source,
  );
  const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () => result);
  const finalizeSettledTurn = vi.fn<NonNullable<AgentHarness["finalizeSettledTurn"]>>(async () => {
    throw new Error("fixture finalization reached");
  });
  const registrySnapshot = captureActivePluginRegistrySnapshot();
  onTestFinished(() => {
    admission.close();
    restoreActivePluginRegistrySnapshot(registrySnapshot);
    expect(state.holds).toBe(0);
  });
  setActivePluginRegistry(createEmptyPluginRegistry());
  registerAgentHarness(
    {
      id: "fixture",
      label: "Fixture",
      supports: () => ({ supported: true }),
      ...capabilities,
      runAttempt,
      finalizeSettledTurn,
    },
    { ownerPluginId: "fixture" },
  );
  const registration = expectDefined(getRegisteredAgentHarness("fixture"), "fixture harness");
  const attempt = {
    ...createHarnessAttemptParams(await admission.admit("plugin-harness", "fixture"), cfg),
    provider: permittedModel.provider,
    modelId: permittedModel.model,
    model: { id: permittedModel.model, provider: permittedModel.provider } as ReturnType<
      typeof createHarnessAttemptParams
    >["model"],
    agentHarnessRuntimeOverride: "fixture",
  };
  const native: PreparedNativeSessionRuntime | undefined =
    mode === "fresh"
      ? undefined
      : {
          auth: mode,
          modelRef: permittedModel,
          assertCurrent: async () => {},
          harness: registration.harness,
        };
  return {
    execute: () => runAgentHarnessAttempt(attempt, native),
    attempt,
    native,
    finalize: () => runAgentHarnessSettledTurnFinalization(attempt, result, registration.harness),
    finalizeSettledTurn,
    runAttempt,
    state,
  };
}

it.each(["fresh", "native"] as const)(
  "rejects forbidden Access at the %s execution owner",
  async (mode) => {
    const { execute, attempt, runAttempt } = await createHarness(
      mode,
      false,
      exactModelPolicy,
      accessRole([]),
    );
    attempt.cyberAccessProgram = "daybreak_blue";
    let submitted = false;
    runAttempt.mockImplementation(async (prepared) => {
      const bind = expectDefined(
        prepared.hostCapabilities?.bindModelExecution,
        "native model binding",
      );
      const execution = bind({ ...permittedModel, cyberAccessProgram: "daybreak_blue" });
      try {
        execution?.assertCurrent();
        submitted = true;
        return result;
      } finally {
        execution?.release();
      }
    });
    await expect(execute()).rejects.toThrow("operator role cannot use this Access level");
    expect(submitted).toBe(false);
    expect(runAttempt).toHaveBeenCalledTimes(mode === "native" ? 1 : 0);
  },
);

it("admits the final native Standard choice without granting the saved Daybreak choice", async () => {
  const { execute, attempt, runAttempt } = await createHarness(
    "native",
    false,
    exactModelPolicy,
    accessRole([]),
  );
  attempt.cyberAccessProgram = "daybreak_blue";
  runAttempt.mockImplementation(async (prepared) => {
    const bind = expectDefined(
      prepared.hostCapabilities?.bindModelExecution,
      "native model binding",
    );
    expect(() => bind({ ...permittedModel, cyberAccessProgram: "daybreak_blue" })).toThrow(
      "operator role cannot use this Access level",
    );
    const execution = expectDefined(
      bind({ ...permittedModel, cyberAccessProgram: "standard" }),
      "Standard binding",
    );
    try {
      execution.assertCurrent();
      return result;
    } finally {
      execution.release();
    }
  });
  expect((await execute()).assistantTexts).toEqual(["done"]);
});

it.each<{ exact: boolean; scope: string; grants: AccessGrants | undefined; required: boolean }>([
  { exact: false, scope: "operator.write", grants: [], required: true },
  { exact: true, scope: "operator.write", grants: [], required: true },
  { exact: false, scope: "operator.admin", grants: undefined, required: false },
])(
  "checks native enforcement for $scope with ceiling $grants (exact=$exact)",
  async ({ exact, scope, grants, required }) => {
    const { execute, finalize, runAttempt, finalizeSettledTurn, attempt } = await createHarness(
      "native",
      false,
      exact ? exactModelPolicy : {},
      accessRole(grants),
      [scope],
    );
    if (!required) {
      attempt.cyberAccessProgram = "daybreak_blue";
    }
    if (exact || !required) {
      expect((await execute()).assistantTexts).toEqual(["done"]);
      expect(runAttempt).toHaveBeenCalledOnce();
    } else {
      await expect(execute()).rejects.toThrow("cannot enforce");
      await expect(finalize()).rejects.toThrow("cannot enforce");
      expect(runAttempt).not.toHaveBeenCalled();
      expect(finalizeSettledTurn).not.toHaveBeenCalled();
    }
  },
);

it.each<{ grants: AccessGrants; required: boolean }>([
  { grants: [], required: true },
  { grants: ["daybreak_blue"], required: true },
  { grants: ["daybreak_red"], required: true },
  { grants: ["daybreak_blue", "daybreak_red"], required: false },
])("retains Access-only dispatch enforcement for $grants", async ({ grants, required }) => {
  const { source, state } = createAuthority(undefined, undefined, accessRole(grants));
  const admission = prepareSystemAgentRunAdmission(
    cfg,
    "access-only",
    "main",
    "test",
    undefined,
    source,
  );
  const host = createAgentHarnessHostCapabilities({
    attempt: {
      admittedRunContext: await admission.admit("plugin-harness", "fixture"),
      runId: "access-only",
      agentId: "main",
    },
    pluginId: "fixture",
    nativeModelPolicySupport: "exact",
  });
  const retained = expectDefined(host.capabilities.retainSourceAuthority?.(), "retained source");
  onTestFinished(() => {
    retained.release();
    host.close();
    admission.close();
    expect(state.holds).toBe(0);
  });
  host.close();
  admission.close();
  expect(retained.modelPolicyRequired).toBe(required);
  const bind = expectDefined(retained.bindModelExecution, "native dispatch binder");
  for (const cyberAccessProgram of ["standard", "daybreak_blue", "daybreak_red"] as const) {
    const execute = () => bind({ ...permittedModel, cyberAccessProgram });
    if (cyberAccessProgram === "standard" || grants.includes(cyberAccessProgram)) {
      const binding = expectDefined(execute(), "allowed execution");
      expect(binding.assertCurrent).not.toThrow();
      binding.release();
    } else {
      expect(execute).toThrow("operator role cannot use this Access level");
    }
  }
});

it("stops explicit Access bindings with the source", () => {
  const initial = prepareOperatorModelPolicy({
    cfg,
    policy: { allow: ["fixture/a", "openai/gpt-daybreak-blue-latest"] },
  });
  const controller = new AbortController();
  const authority = createAuthority(initial, controller.signal, accessRole(["daybreak_blue"]));
  const blue = bindOperatorModelExecution(authority.source, {
    ...permittedModel,
    cyberAccessProgram: "daybreak_blue",
  })!;
  const standard = bindOperatorModelExecution(authority.source, {
    ...permittedModel,
    cyberAccessProgram: "standard",
  })!;
  try {
    expect(blue.signal.aborted).toBe(false);
    expect(blue.assertCurrent).not.toThrow();
    expect(standard.signal.aborted).toBe(false);
    expect(standard.assertCurrent).not.toThrow();
    controller.abort(new Error("source stopped"));
    expect(blue.signal.aborted).toBe(true);
    expect(blue.assertCurrent).toThrow("source stopped");
  } finally {
    blue.release();
    standard.release();
  }
});

type HarnessOperation = "execution" | "finalization";
it.each([
  { known: true, toolPolicy: "exact" },
  { known: true, toolPolicy: undefined },
  { known: false, toolPolicy: undefined },
] as const)(
  "enforces native web search denial (bound model=$known, tool policy=$toolPolicy)",
  async ({ known, toolPolicy }) => {
    const { execute, runAttempt, attempt, native } = await createHarness("native", false, {
      ...exactModelPolicy,
      conversationToolPolicySupport: toolPolicy,
    });
    if (!native || native.auth !== "native") {
      throw new Error("Expected native model ownership");
    }
    const modelRef = { provider: "native", model: "bound" };
    native.modelRef = known ? modelRef : undefined;
    attempt.config = { tools: { byProvider: { native: { deny: ["web_search"] } } } };
    if (known && !toolPolicy) {
      await expect(execute()).rejects.toThrow("cannot block `web_search`");
      expect(runAttempt).not.toHaveBeenCalled();
      return;
    }
    await execute();
    expect(runAttempt).toHaveBeenCalledOnce();
    const [handoff] = runAttempt.mock.calls[0]!;
    if (known) {
      expect(handoff.pluginHarnessToolPolicyRestricted).toBe(true);
    }
    expect(handoff.preparedWebSearchPolicy).toEqual({
      allowed: false,
      persistentAllowed: false,
      ...(known ? { modelRef, requesterFacts: [] } : {}),
    });
  },
);

const admissionCases: Array<[HarnessOperation, HarnessMode, boolean, boolean]> = [
  ["execution", "fresh", true, false],
  ["execution", "fresh", false, false],
  ["execution", "native", false, false],
  ["execution", "fresh", true, true],
  ["execution", "host", true, true],
  ["execution", "native", true, true],
  ["finalization", "native", false, false],
  ["finalization", "native", true, false],
];

it.each(admissionCases)(
  "checks %s admission for %s with model policy=%s and exact support=%s",
  async (operation, mode, restricted, exact) => {
    const { execute, finalize, runAttempt, finalizeSettledTurn, state } = await createHarness(
      mode,
      restricted,
      exact ? exactModelPolicy : {},
    );
    const unsupported = "cannot enforce your operator role's model policy";
    if (operation === "finalization") {
      await expect(finalize()).rejects.toThrow(
        restricted ? unsupported : "fixture finalization reached",
      );
      expect(finalizeSettledTurn).toHaveBeenCalledTimes(restricted ? 0 : 1);
    } else if (restricted && !exact) {
      await expect(execute()).rejects.toThrow(unsupported);
      expect(runAttempt).not.toHaveBeenCalled();
    } else {
      expect((await execute()).assistantTexts).toEqual(["done"]);
      expect(runAttempt).toHaveBeenCalledTimes(1);
      if (!restricted) {
        expect(state.holds).toBe(1);
      }
    }
  },
);

it.each([
  ["foreground", false],
  ["foreground", true],
  ["retained", false],
  ["retained", true],
] as const)(
  "retains native model bindings across foreground closure (%s owner, initial policy: %s)",
  async (owner, initialPolicy) => {
    const nativeConfig = {
      agents: { defaults: { model: { primary: "fixture/a", fallbacks: ["fixture/b"] } } },
    };
    const sourceAbort = new AbortController();
    const { source, state } = createAuthority(
      initialPolicy
        ? prepareOperatorModelPolicy({
            cfg: nativeConfig,
            policy: {},
            manifestPlugins: [],
          })
        : undefined,
      sourceAbort.signal,
    );
    const admission = prepareSystemAgentRunAdmission(
      nativeConfig,
      "native-model-execution",
      "main",
      "test",
      undefined,
      source,
    );
    const host = createAgentHarnessHostCapabilities({
      attempt: {
        admittedRunContext: await admission.admit("plugin-harness", "fixture"),
        runId: "native-model-execution",
        agentId: "main",
      },
      pluginId: "fixture",
      nativeModelPolicySupport: "exact",
    });
    const bindings: Array<
      NonNullable<ReturnType<NonNullable<typeof host.capabilities.bindModelExecution>>>
    > = [];
    const retained = owner === "retained" ? host.capabilities.retainSourceAuthority?.() : undefined;
    const siblingSource =
      owner === "retained" ? host.capabilities.retainSourceAuthority?.() : undefined;
    onTestFinished(() => {
      for (const binding of bindings) {
        binding.release();
      }
      retained?.release();
      siblingSource?.release();
      host.close();
      admission.close();
    });
    const bindFromHost = expectDefined(host.capabilities.bindModelExecution, "host model binding");
    const bind = expectDefined(
      owner === "retained" ? retained?.bindModelExecution : bindFromHost,
      "model binding",
    );
    if (owner === "retained") {
      expectDefined(siblingSource?.bindModelExecution, "independently retained model binding");
      expect(retained?.modelPolicyRequired).toBe(initialPolicy);
      host.close();
      admission.close();
    }
    if (initialPolicy) {
      expect(() => bind({ provider: "fixture", model: "denied" })).toThrow(deniedModel);
    }
    const acquire = (model: string, bindModel = bind) => {
      const binding = expectDefined(bindModel({ provider: "fixture", model }), "model execution");
      bindings.push(binding);
      return binding;
    };
    const a = acquire("a");
    const b = acquire("b");
    const current = acquire("b");
    const outsideDefaults = initialPolicy ? undefined : acquire("denied");
    const sibling = siblingSource?.bindModelExecution
      ? acquire("b", siblingSource.bindModelExecution)
      : undefined;

    host.close();
    admission.close();
    expect(state.holds).toBe(bindings.length + (retained ? 2 : 0));
    for (const binding of bindings) {
      expect(binding.signal.aborted).toBe(false);
      expect(binding.assertCurrent).not.toThrow();
    }
    expect(() => bindFromHost({ provider: "fixture", model: "b" })).toThrow(inactive);

    a.release();
    b.release();
    outsideDefaults?.release();
    expect(b.signal.aborted).toBe(false);
    expect(b.assertCurrent).toThrow(inactive);
    expect(current.assertCurrent).not.toThrow();

    if (retained && sibling) {
      expect(retained.modelPolicyRequired).toBe(initialPolicy);
      retained.release();
      expect(current.signal.aborted).toBe(true);
      expect(current.assertCurrent).toThrow(inactive);
      expect(() => retained.modelPolicyRequired).toThrow(inactive);
      expect(() => bind({ provider: "fixture", model: "b" })).toThrow(inactive);
      expect(sibling.signal.aborted).toBe(false);
      expect(sibling.assertCurrent).not.toThrow();
      expect(sourceAbort.signal.aborted).toBe(false);
      current.release();
    }
    const active = sibling ?? current;
    sourceAbort.abort(new Error("source stopped"));
    expect(active.signal.aborted).toBe(true);
    expect(active.assertCurrent).toThrow("source stopped");
    active.release();
    expect(active.assertCurrent).toThrow(inactive);
    retained?.release();
    siblingSource?.release();
    expect(state.holds).toBe(0);
  },
);

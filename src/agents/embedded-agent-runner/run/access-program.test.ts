import { beforeAll, expect, it, vi } from "vitest";
import { streamOpenAICodexResponses } from "../../../../packages/ai/src/providers/openai-chatgpt-responses.js";
import { streamOpenAIResponses } from "../../../../packages/ai/src/providers/openai-responses.js";
import type { CyberAccessProgram } from "../../../../packages/gateway-protocol/src/schema/sessions-row.js";
import "../../../llm/ai-transport-host.js";
import { fetchWithSsrFGuard } from "../../../infra/net/fetch-guard.js";
import { withGuardedFetchBeforeRequest } from "../../../infra/net/fetch-request-authority.js";
import { isRetryableAssistantError } from "../../../llm/utils/retry.js";
import type { ProviderPlugin } from "../../../plugins/types.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import { readAccessProgramFallback } from "../../access-program-fallback.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { createTestOperatorAuthority } from "../../admitted-run-context.test-support.js";
import type { OAuthCredential } from "../../auth-profiles/types.js";
import { buildApiErrorObservationFields } from "../../embedded-agent-error-observation.js";
import { buildAssistantFailoverSignal } from "../../embedded-agent-helpers/assistant-message-failures.js";
import { formatUserFacingAssistantErrorText } from "../../embedded-agent-helpers/error-text.js";
import { classifyFailoverSignal } from "../../failover/classify.js";
import type { ModelCatalogSnapshot } from "../../model-catalog.types.js";
import { setPreparedModelFullCatalogAuth } from "../../prepared-model-runtime-auth.js";
import { createPreparedAccountCatalogAccess } from "../../prepared-model-runtime.catalog-auth.js";
import { PreparedModelRuntimeSupersededBeforeRequestError } from "../../prepared-model-runtime.errors.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { prepareEmbeddedAccessProgramGuard, readDispatchAccessPrograms } from "./access-program.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const accountDiscovery = vi.hoisted(() => ({ during: undefined as (() => void) | undefined }));
vi.mock("../../models-config.providers.catalog-context.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../models-config.providers.catalog-context.js")>();
  return {
    ...actual,
    loadSelectedProviderAccountCatalog: async (
      ...args: Parameters<typeof actual.loadSelectedProviderAccountCatalog>
    ) => {
      const during = accountDiscovery.during;
      if (!during) {
        return await actual.loadSelectedProviderAccountCatalog(...args);
      }
      during();
      return [];
    },
  };
});

let provider: ProviderPlugin;
beforeAll(async () => {
  const { buildOpenAIProvider } = await loadBundledPluginFacade<{
    buildOpenAIProvider: () => ProviderPlugin;
  }>({ pluginId: "openai", artifactBasename: "api.js" });
  provider = buildOpenAIProvider();
});

const profileId = "openai:default";
const route = {
  api: "openai-chatgpt-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authRequirement: "subscription",
  requestTransportOverrides: "none",
} as const;
function accessFor(userId = "user-a", accountId = "account-a", nonce = "first") {
  const payload = {
    "https://api.openai.com/auth": {
      chatgpt_account_id: accountId,
      chatgpt_user_id: userId,
    },
    nonce,
  };
  return ["fixture", Buffer.from(JSON.stringify(payload)).toString("base64url"), "fixture"].join(
    ".",
  );
}

const discovered: OAuthCredential = {
  type: "oauth",
  provider: "openai",
  access: accessFor(),
  refresh: "refresh-1",
  expires: 1_000,
  accountId: "account-a",
  email: "user@example.test",
};

function attemptWith(
  credential: OAuthCredential,
  cyber: CyberAccessProgram[] = ["standard", "daybreak_blue"],
) {
  const snapshot: ModelCatalogSnapshot = {
    entries: [],
    routeVariants: [],
    providerOutcomes: [
      {
        provider: "openai",
        profileId,
        status: "ready",
        modelAccessPrograms: [
          {
            modelId: "synthetic-model",
            runtimeId: "openclaw",
            ...route,
            cyber,
          },
        ],
      },
    ],
  };
  setPreparedModelFullCatalogAuth(snapshot, {
    authStore: { version: 1, profiles: { [profileId]: discovered } },
    authModes: { openai: "oauth" },
    providerAuthLabels: new Map(),
  });
  return {
    provider: "openai",
    modelId: "synthetic-model",
    cyberAccessProgram: "daybreak_blue",
    authProfileId: profileId,
    authProfileStore: { version: 1, profiles: { [profileId]: credential } },
    runtimePlan: { auth: { modelRoute: route, selectedAuthMode: "oauth" } },
    preparedModelRuntime: {
      pluginRegistry: { providers: [{ provider }] },
      accountCatalog: createPreparedAccountCatalogAccess(() => true),
      readFullModelCatalog: () => snapshot,
      isCurrent: () => true,
    },
  } as unknown as EmbeddedRunAttemptParams;
}

it.each([
  { provider: "litellm", api: "openai-completions", baseUrl: "https://proxy.example/v1" },
  { provider: "proxy-fixture", api: "openai-completions", baseUrl: "https://proxy.example/v1" },
  { provider: "openai", api: "openai-responses", baseUrl: "https://proxy.example/v1" },
] as const)(
  "does not read Access metadata for $provider on $api at $baseUrl",
  async (modelRoute) => {
    const attempt = {
      ...attemptWith(discovered),
      provider: modelRoute.provider,
      cyberAccessProgram: undefined,
    };
    const readFullModelCatalog = vi.fn(() => {
      throw new Error("unrelated catalog publication was superseded");
    });
    attempt.authProfileId = undefined;
    attempt.runtimePlan!.auth.modelRoute = {
      ...modelRoute,
      modelId: attempt.modelId,
      authRequirement: "api-key",
      requestTransportOverrides: "none",
    };
    attempt.runtimePlan!.auth.selectedAuthMode = "api-key";
    attempt.preparedModelRuntime = { ...attempt.preparedModelRuntime!, readFullModelCatalog };
    const guard = await prepareEmbeddedAccessProgramGuard(attempt, {});
    expect(() => guard?.()).not.toThrow();
    expect(readFullModelCatalog).not.toHaveBeenCalled();
  },
);

it("leaves Access unknown instead of failing when the prepared runtime was superseded", async () => {
  const attempt = { ...attemptWith(discovered), cyberAccessProgram: undefined };
  attempt.preparedModelRuntime = {
    ...attempt.preparedModelRuntime!,
    isCurrent: () => false,
    readFullModelCatalog: () => {
      throw new Error("prepared model runtime publication was superseded");
    },
  };
  const extraParams: Record<string, unknown> = {};
  const guard = await prepareEmbeddedAccessProgramGuard(attempt, extraParams);
  expect(() => guard?.()).not.toThrow();
  expect(extraParams.accessPrograms).toBeUndefined();
});

it("keeps the discovered program across an OAuth refresh of the same account", async () => {
  await expect(prepareEmbeddedAccessProgramGuard(attemptWith(discovered))).resolves.toBeTypeOf(
    "function",
  );
  const refreshed = {
    ...discovered,
    access: accessFor("user-a", "account-a", "refreshed"),
    refresh: "refresh-2",
    expires: 2_000,
  };
  await expect(prepareEmbeddedAccessProgramGuard(attemptWith(refreshed))).resolves.toBeTypeOf(
    "function",
  );
});

it("never reuses discovered programs for a different account under the same profile", async () => {
  for (const credential of [
    { ...discovered, access: accessFor("user-b"), email: undefined },
    { ...discovered, access: accessFor(""), email: undefined },
    { ...discovered, access: accessFor("user-a", "account-b") },
    { ...discovered, access: "opaque-token" },
    { ...discovered, access: accessFor(), issuer: "https://other.example.test" },
    { ...discovered, access: accessFor(), authFlow: "other-flow" },
  ]) {
    await expect(prepareEmbeddedAccessProgramGuard(attemptWith(credential))).rejects.toMatchObject({
      code: "OPENAI_ACCESS_PROGRAM_UNAVAILABLE",
      message:
        "This Daybreak program is not advertised for the current account, model, and runtime. Turn Daybreak off for this chat or refresh account capabilities.",
    });
  }
});

it.each([
  [["standard"], "daybreak_blue", "standard"],
  [["standard", "daybreak_blue"], "daybreak_red", "daybreak_blue"],
  [["standard", "daybreak_red"], "daybreak_blue", "standard"],
] as const)("downgrades %s for a saved %s choice to %s", async (programs, selected, expected) => {
  const attempt = { ...attemptWith(discovered, [...programs]), cyberAccessProgram: selected };
  const extraParams = { accessPrograms: { cyber: selected as CyberAccessProgram } };
  const check = await prepareEmbeddedAccessProgramGuard(attempt, extraParams);
  expect(extraParams.accessPrograms.cyber).toBe(expected);
  expect(readAccessProgramFallback(extraParams)).toEqual({ previous: selected, program: expected });
  expect(check).toBeTypeOf(expected === "standard" ? "undefined" : "function");
  expect(() => check?.()).not.toThrow();
});

it.each(["standard", "daybreak_blue"] as const)(
  "refuses to escalate %s to daybreak_red on a Red-only model",
  async (selected) => {
    const attempt = {
      ...attemptWith(discovered, ["daybreak_red"]),
      cyberAccessProgram: selected,
    };
    const extraParams = { accessPrograms: { cyber: selected as CyberAccessProgram } };
    await expect(prepareEmbeddedAccessProgramGuard(attempt, extraParams)).rejects.toMatchObject({
      code: "OPENAI_ACCESS_PROGRAM_UNAVAILABLE",
    });
    expect(extraParams.accessPrograms.cyber).toBe(selected);
    expect(readAccessProgramFallback(extraParams)).toBeUndefined();
  },
);

it("preserves explicit empty Access at the Responses request boundary", async () => {
  const attempt = { ...attemptWith(discovered, ["daybreak_red"]), cyberAccessProgram: undefined };
  const extraParams = { accessPrograms: {} };
  const check = await prepareEmbeddedAccessProgramGuard(attempt, extraParams);
  const model = makeProviderModelFixture<"openai-chatgpt-responses">({
    id: attempt.modelId,
    provider: "openai",
    ...route,
  });
  let captured: unknown;
  const stream = provider.wrapStreamFn?.({
    provider: "openai",
    modelId: model.id,
    model,
    extraParams,
    streamFn: (_model, context, options) =>
      streamOpenAICodexResponses(model, context, {
        ...options,
        onPayload: async (payload, payloadModel) => {
          captured = (await options?.onPayload?.(payload, payloadModel)) ?? payload;
          throw new Error("synthetic request captured");
        },
      }),
  });
  if (!stream) {
    throw new Error("Expected the OpenAI Responses wrapper");
  }
  const output = await withGuardedFetchBeforeRequest(check, () =>
    stream(
      model,
      { messages: [{ role: "user", content: "Synthetic inheritance check", timestamp: 1 }] },
      {
        apiKey: discovered.access,
        transport: "sse",
      },
    ),
  );
  expect((await output.result()).errorMessage).toContain("synthetic request captured");
  expect(captured).toHaveProperty("access_programs", {});
  expect(extraParams.accessPrograms).toEqual({});
});

it("preserves an unavailable access program through the Responses transport", async () => {
  const attempt = attemptWith(discovered);
  const apiRoute = {
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    authRequirement: "api-key",
    requestTransportOverrides: "none",
  } as const;
  const programs: CyberAccessProgram[] = ["standard", "daybreak_blue"];
  const snapshot: ModelCatalogSnapshot = {
    entries: [],
    routeVariants: [],
    providerOutcomes: [
      {
        provider: "openai",
        status: "ready",
        modelAccessPrograms: [
          {
            modelId: attempt.modelId,
            runtimeId: "openclaw",
            ...apiRoute,
            cyber: programs,
          },
        ],
      },
    ],
  };
  attempt.authProfileId = undefined;
  attempt.runtimePlan!.auth.modelRoute = {
    ...apiRoute,
    provider: attempt.provider,
    modelId: attempt.modelId,
  };
  attempt.runtimePlan!.auth.selectedAuthMode = "api-key";
  attempt.preparedModelRuntime = {
    ...attempt.preparedModelRuntime!,
    readFullModelCatalog: () => snapshot,
  };
  const check = await prepareEmbeddedAccessProgramGuard(attempt);
  const model = makeProviderModelFixture<"openai-responses">({
    id: attempt.modelId,
    provider: "openai",
    ...apiRoute,
  });
  const result = await withGuardedFetchBeforeRequest(check, () =>
    streamOpenAIResponses(
      model,
      { messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
      {
        apiKey: "synthetic-key",
        onPayload: () => {
          programs.splice(1);
        },
      },
    ).result(),
  );
  expect({
    code: result.errorCode,
    classification: classifyFailoverSignal(buildAssistantFailoverSignal(result)),
    kind: buildApiErrorObservationFields(result.errorMessage, { code: result.errorCode })
      .providerRuntimeFailureKind,
    retryable: isRetryableAssistantError(result),
    text: formatUserFacingAssistantErrorText(result),
  }).toEqual({
    code: "OPENAI_ACCESS_PROGRAM_UNAVAILABLE",
    classification: { kind: "reason", reason: "format" },
    kind: "schema",
    retryable: false,
    text: expect.stringMatching(/Turn Daybreak off for this chat.*choose another model/),
  });
});

it.each(["current", "revoked", "reassigned"])(
  "checks %s authority at provider dispatch",
  async (state) => {
    const credential = { ...discovered, access: accessFor("user-a", "account-a", "refreshed") };
    const attempt = attemptWith(credential);
    let current = true;
    attempt.preparedModelRuntime = { ...attempt.preparedModelRuntime!, isCurrent: () => current };
    const check = await prepareEmbeddedAccessProgramGuard(attempt);
    const fetchImpl = vi.fn(async () => new Response("ok"));
    const request = withGuardedFetchBeforeRequest(check, () =>
      fetchWithSsrFGuard({
        url: "https://public.example/response",
        lookupFn: async () => {
          if (state === "revoked") {
            current = false;
          }
          if (state === "reassigned") {
            await attempt.preparedModelRuntime!.accountCatalog!.acquire({
              profileId,
              credential: { ...credential, access: accessFor("user-b") },
              allowDiscovery: true,
              load: async () => [],
            });
          }
          return [{ address: "93.184.216.34", family: 4 }];
        },
        fetchImpl,
      }),
    );
    if (state === "current") {
      const result = await request;
      await result.release();
      expect(fetchImpl).toHaveBeenCalledOnce();
    } else {
      await expect(request).rejects.toMatchObject({ code: "OPENAI_ACCESS_PROGRAM_UNAVAILABLE" });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  },
);

it("enforces restricted-role grants for defaults without overriding explicit Standard", async () => {
  const authority = createTestOperatorAuthority({
    profileId: "access-default-fixture",
    scopes: ["operator.write"],
    rolePolicy: { sessionAccessCap: "none", sandboxRequired: false, agents: "*" },
  });
  const admission = prepareSystemAgentRunAdmission(
    {},
    "access-default",
    "main",
    "test",
    undefined,
    authority,
  );
  try {
    const attempt = {
      ...attemptWith(discovered),
      cyberAccessProgram: undefined,
      admittedRunContext: await admission.admit("embedded"),
    };
    const configured = { accessPrograms: { cyber: "daybreak_blue" } };
    await expect(prepareEmbeddedAccessProgramGuard(attempt, configured)).rejects.toThrow(
      "operator role cannot use this Access level",
    );
    await expect(
      prepareEmbeddedAccessProgramGuard({ ...attempt, cyberAccessProgram: "standard" }, configured),
    ).resolves.toBeUndefined();
    await expect(
      prepareEmbeddedAccessProgramGuard(attempt, { accessPrograms: {} }),
    ).resolves.toBeUndefined();
  } finally {
    admission.close();
  }
});

it("checks account authority for a configured default before final provider I/O", async () => {
  const attempt = { ...attemptWith(discovered), cyberAccessProgram: undefined };
  let current = true;
  attempt.preparedModelRuntime = { ...attempt.preparedModelRuntime!, isCurrent: () => current };
  const check = await prepareEmbeddedAccessProgramGuard(attempt, {
    accessPrograms: { cyber: "daybreak_blue" },
  });
  const fetchImpl = vi.fn(async () => new Response("ok"));
  await expect(
    withGuardedFetchBeforeRequest(check, () =>
      fetchWithSsrFGuard({
        url: "https://public.example/response",
        lookupFn: async () => {
          current = false;
          return [{ address: "93.184.216.34", family: 4 }];
        },
        fetchImpl,
      }),
    ),
  ).rejects.toMatchObject({ code: "OPENAI_ACCESS_PROGRAM_UNAVAILABLE" });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("reads a native runtime's own programs only when that runtime owns auth", async () => {
  const snapshot: ModelCatalogSnapshot = {
    entries: [],
    routeVariants: [],
    providerOutcomes: [],
    nativeProviderOutcomes: {
      codex: [
        {
          provider: "openai",
          status: "ready",
          modelAccessPrograms: [
            { modelId: "synthetic-cyber", runtimeId: "codex", cyber: ["daybreak_red"] },
          ],
        },
      ],
    },
  };
  const read = (selectedAuthMode: string) =>
    readDispatchAccessPrograms(
      {
        runInput: {
          preparedModelRuntime: {
            readFullModelCatalog: () => snapshot,
            isCurrent: () => true,
          } as unknown as EmbeddedRunAttemptParams["preparedModelRuntime"],
        },
        preparedRuntime: {
          provider: "openai",
          modelId: "synthetic-cyber",
          resolveRunAttemptAuthProfileStore: () => ({ version: 1, profiles: {} }),
        },
      },
      {
        agentHarness: { id: "codex" },
        lastProfileId: undefined,
        activePreparedAuthPlan: {
          providerForAuth: "openai",
          authProfileProviderForAuth: "openai",
          selectedAuthMode,
        },
      },
      undefined,
    );
  expect(await read("native-command")).toEqual(["daybreak_red"]);
  expect(await read("api-key")).toBeUndefined();
});

it("repairs Blue to permitted Standard instead of a role-denied Red replacement", async () => {
  const authority = createTestOperatorAuthority({
    profileId: "access-repair-role",
    scopes: ["operator.write"],
    rolePolicy: {
      sessionAccessCap: "none",
      sandboxRequired: false,
      agents: "*",
      accessPrograms: { cyber: ["daybreak_blue"] },
    },
  });
  const admission = prepareSystemAgentRunAdmission(
    {},
    "access-repair-role",
    "main",
    "test",
    undefined,
    authority,
  );
  try {
    const attempt = {
      ...attemptWith(discovered, ["standard", "daybreak_red"]),
      admittedRunContext: await admission.admit("embedded"),
    };
    const extraParams = { accessPrograms: { cyber: "daybreak_blue" } };
    const guard = await prepareEmbeddedAccessProgramGuard(attempt, extraParams);
    expect(extraParams.accessPrograms.cyber).toBe("standard");
    expect(() => guard?.()).not.toThrow();
    await expect(
      prepareEmbeddedAccessProgramGuard(
        {
          ...attemptWith(discovered, ["daybreak_red"]),
          admittedRunContext: attempt.admittedRunContext,
        },
        { accessPrograms: { cyber: "daybreak_blue" } },
      ),
    ).rejects.toMatchObject({ code: "OPENAI_ACCESS_PROGRAM_UNAVAILABLE" });
  } finally {
    admission.close();
  }
});

it("reports a publication during dispatch account discovery as superseded before any request", async () => {
  let current = true;
  const attempt = attemptWith(discovered, ["standard"]);
  const preparedModelRuntime = {
    ...attempt.preparedModelRuntime!,
    workspaceDir: "/tmp/openclaw-dispatch-account-discovery",
    accountCatalog: createPreparedAccountCatalogAccess(() => current),
    isCurrent: () => current,
  } as EmbeddedRunAttemptParams["preparedModelRuntime"];
  accountDiscovery.during = () => {
    current = false;
  };
  try {
    await expect(
      readDispatchAccessPrograms(
        {
          runInput: { preparedModelRuntime },
          preparedRuntime: {
            provider: "openai",
            modelId: attempt.modelId,
            resolveRunAttemptAuthProfileStore: () => attempt.authProfileStore!,
          },
        },
        {
          agentHarness: { id: "openclaw" },
          lastProfileId: profileId,
          activePreparedAuthPlan: {
            providerForAuth: "openai",
            authProfileProviderForAuth: "openai",
            modelRoute: attempt.runtimePlan!.auth.modelRoute,
            selectedAuthMode: "oauth",
          },
        },
        "daybreak_blue",
      ),
    ).rejects.toBeInstanceOf(PreparedModelRuntimeSupersededBeforeRequestError);
  } finally {
    accountDiscovery.during = undefined;
  }
});

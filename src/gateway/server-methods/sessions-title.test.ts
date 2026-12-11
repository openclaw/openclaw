import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import type { AgentDefaultsConfig } from "../../config/types.agent-defaults.js";
import type { AgentEntryConfig } from "../../config/types.agents.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { connectUserModelAccount } from "../../state/user-model-accounts.js";
import * as profileReader from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";
import { sessionTitleHandlers } from "./sessions-title.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./types.js";

const mocks = vi.hoisted(() => ({
  runIsolatedCompletion: vi.fn(),
  resolveRegisteredCatalogCreateTarget: vi.fn(),
}));

vi.mock("../../agents/isolated-completion.js", () => ({
  runIsolatedCompletion: mocks.runIsolatedCompletion,
}));
vi.mock("./session-catalog.js", () => ({
  resolveRegisteredCatalogCreateTarget: mocks.resolveRegisteredCatalogCreateTarget,
}));

const cfg: OpenClawConfig = {
  agents: {
    entries: { main: {} },
    defaults: {
      model: { primary: "title-test/primary" },
      utilityModel: "title-test/utility",
    },
  },
};
function modelConfig(defaults: AgentDefaultsConfig, main: AgentEntryConfig = {}): OpenClawConfig {
  return {
    ...cfg,
    agents: { entries: { main }, defaults: { ...cfg.agents?.defaults, ...defaults } },
  };
}
function roleConfig(role: GatewayOperatorRoleDefinition, config = cfg): OpenClawConfig {
  return { ...config, gateway: { roles: { default: "limited", definitions: { limited: role } } } };
}

function operatorModelConfig(allow: string[]): OpenClawConfig {
  return roleConfig(
    {
      agents: "*",
      scopes: ["operator.write"],
      sessions: { others: "none" },
      modelPolicy: { sourceAgent: "main", allow },
    },
    modelConfig({
      models: {
        "title-test/primary": {},
        "title-test/utility": {},
        "title-test/blocked": { alias: "hidden-title-model" },
      },
    }),
  );
}

let testState: OpenClawTestState;
let ownerId: string;
let otherId: string;
let personalAccountId: string;
let releaseProfileCatalog: (() => void) | undefined;

type TitleCase = {
  params?: Record<string, unknown>;
  config?: OpenClawConfig;
  profile?: "owner" | "foreign" | "delegated" | "unidentified";
  personal?: boolean;
  error?: "INVALID_REQUEST" | "FORBIDDEN";
  model?: string;
  connected?: boolean;
  catalog?: boolean;
  provider?: string;
  utility?: string;
  authProfileId?: string;
  runtime?: "codex";
  operator?: boolean;
  fails?: boolean;
  infer?: boolean;
};
const titleCase = (name: string, options: TitleCase = {}) => ({ name, ...options });
const refusal = (code: string) => [false, undefined, expect.objectContaining({ code })];

function connectedClient(profileId?: string): GatewayClient {
  return {
    connId: "title-preparation-connection",
    connect: gatewayConnect(["operator.write"]),
    authenticatedUserProfile: profileId
      ? gatewayProfile(profileId, "Title Test Person")
      : undefined,
  };
}

async function prepare(
  params: Record<string, unknown>,
  config: OpenClawConfig = cfg,
  client: GatewayClient | null = null,
  controls: { connections?: ReadonlySet<GatewayClient>; signal?: AbortSignal } = {},
) {
  const respond = vi.fn<RespondFn>();
  const method = "sessions.title.prepare";
  const connections = controls.connections ?? new Set(client ? [client] : []);
  const context: Pick<GatewayRequestContext, "getRuntimeConfig" | "getClientConnIds"> = {
    getRuntimeConfig: () => config,
    getClientConnIds: (filter?: (candidate: GatewayClient) => boolean) => {
      return new Set(
        [...connections].flatMap((candidate) =>
          candidate.connId && (!filter || filter(candidate)) ? [candidate.connId] : [],
        ),
      );
    },
  };
  await sessionTitleHandlers[method]!({
    req: { type: "req", id: "draft-title", method, params },
    params,
    respond,
    context: context as GatewayRequestContext,
    client,
    signal: controls.signal,
    isWebchatConnect: () => false,
  });
  return respond.mock.calls;
}

describe("sessions.title.prepare", () => {
  beforeAll(async () => {
    testState = await createOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true });
    ownerId = ensureProfileForEmail("title-owner@example.test").id;
    otherId = ensureProfileForEmail("title-other@example.test").id;
    releaseProfileCatalog = (await profileReader.prepareUserProfileCatalog()).release;
    personalAccountId = connectUserModelAccount({
      ownerProfileId: ownerId,
      credential: { type: "token", provider: "title-test", token: "synthetic-title-token" },
      assertCurrent() {},
    }).authProfileId;
  });

  afterAll(async () => {
    releaseProfileCatalog?.();
    await testState.cleanup();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.runIsolatedCompletion.mockResolvedValue({ text: 'Title: "Draft session title"' });
    mocks.resolveRegisteredCatalogCreateTarget.mockReturnValue({
      ok: false,
      unknownCatalog: true,
      message: "unknown catalog",
    });
  });

  it("retains the original title request across profile preparation when params change", async () => {
    const entered = createDeferredCore();
    const resume = createDeferredCore();
    const originalPrepare = profileReader.prepareUserProfileIdentity;
    const releases: ReturnType<typeof vi.fn>[] = [];
    const spy = vi
      .spyOn(profileReader, "prepareUserProfileIdentity")
      .mockImplementation(async (...args) => {
        const prepared = await originalPrepare(...args);
        const release = vi.fn(prepared.release);
        prepared.release = release;
        releases.push(release);
        entered.resolve();
        await resume.promise;
        return prepared;
      });
    const params = {
      agentId: "main",
      message: "Original title request",
      model: "title-test/primary",
    };
    const client = connectedClient(ownerId);
    const running = prepare(params, cfg, client).then(
      (respond) => ({ respond }),
      (error: unknown) => ({ error }),
    );
    try {
      await entered.promise;
      params.message = "Replacement title request";
      params.model = "title-test/blocked";
      resume.resolve();
      const result = await running;
      expect(result).toHaveProperty("respond");
      expect(mocks.runIsolatedCompletion).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          prompt: expect.stringContaining("Original title request"),
        }),
      );
      expect(releases).toHaveLength(1);
      expect(releases[0]).toHaveBeenCalledOnce();
    } finally {
      resume.resolve();
      await running;
      spy.mockRestore();
    }
  });

  const withoutInference = [
    ...["", "invalid/"].map((utilityModel) =>
      titleCase(`disabled or malformed utility ${JSON.stringify(utilityModel)}`, {
        config: modelConfig({ utilityModel }),
      }),
    ),
    titleCase("blank input", { params: { message: "   " } }),
    titleCase("slash command", { params: { message: "/new" } }),
    titleCase("incognito input", { params: { incognito: true } }),
    titleCase("unknown catalog", { params: { catalogId: "missing" } }),
    ...(
      [
        ["unknown agent", { agentId: "missing" }],
        ["oversized input", { message: "x".repeat(1_001) }],
        ["existing session target", { sessionKey: "existing-session" }],
        ["model and catalog conflict", { model: "title-test/primary", catalogId: "catalog" }],
      ] as const
    ).map(([name, params]) => titleCase(name, { params, error: "INVALID_REQUEST" })),
    titleCase("denied creation agent", {
      config: roleConfig({ agents: [], scopes: ["operator.write"], sessions: { others: "none" } }),
      profile: "owner",
      error: "FORBIDDEN",
    }),
    ...["title-test/blocked", "hidden-title-model"].map((model) =>
      titleCase(`denied operator model ${model}`, {
        params: { model },
        config: operatorModelConfig(["title-test/primary", "title-test/utility"]),
        profile: "owner",
        error: "FORBIDDEN",
      }),
    ),
    titleCase("denied operator utility without primary fallback", {
      params: { model: "title-test/primary" },
      config: operatorModelConfig(["title-test/primary"]),
      profile: "owner",
    }),
    titleCase("denied creation-agent model", {
      params: { model: "other-model/denied" },
      config: modelConfig({}, { modelPolicy: { allow: ["title-test/primary"] } }),
    }),
    ...(["foreign", "delegated", "unidentified"] as const).map((profile) =>
      titleCase(`${profile} personal account`, { profile, personal: true, error: "FORBIDDEN" }),
    ),
  ];

  const withInference = [
    titleCase("default utility"),
    titleCase("explicit unprofiled utility with a same-provider chat pin", {
      model: "title-test/primary@work",
    }),
    titleCase("explicit unprofiled utility with a connected personal account", {
      connected: true,
      personal: true,
    }),
    titleCase("utility with its own configured profile on a personal chat", {
      connected: true,
      personal: true,
      config: modelConfig({ utilityModel: "title-test/utility@utility-work" }),
      authProfileId: "utility-work",
    }),
    titleCase("cross-provider utility without primary credentials", {
      model: "title-test/primary@work",
      config: modelConfig({ utilityModel: "other-title/utility" }),
      provider: "other-title",
    }),
    ...(
      [
        ["openai", "codex"],
        ["other-title", undefined],
      ] as const
    ).map(([provider, runtime]) =>
      titleCase(`${provider} catalog runtime`, {
        config: modelConfig({ utilityModel: `${provider}/synthetic-utility` }),
        catalog: true,
        provider,
        utility: "synthetic-utility",
        runtime,
      }),
    ),
    titleCase("operator-allowed utility", {
      model: "title-test/primary",
      config: operatorModelConfig(["title-test/primary", "title-test/utility"]),
      connected: true,
      operator: true,
    }),
    titleCase("failed automatic inference", { connected: true, fails: true }),
    titleCase("failed personal inference", { connected: true, personal: true, fails: true }),
  ];
  it.each([
    ...withoutInference,
    ...withInference.map((selection) => Object.assign(selection, { infer: true })),
  ])("selects utility inference for $name", async (selection) => {
    if (selection.fails) {
      mocks.runIsolatedCompletion.mockRejectedValue(new Error("private provider diagnostic"));
    }
    if (selection.catalog) {
      mocks.resolveRegisteredCatalogCreateTarget.mockReturnValue({
        ok: true,
        target: {
          model: "openai/synthetic-primary",
          agentRuntime: "codex",
          pluginOwnerId: "codex",
        },
      });
    }
    const profile = selection.profile ?? (selection.connected ? "owner" : undefined);
    const client = profile
      ? connectedClient(
          profile === "foreign" ? otherId : profile === "unidentified" ? undefined : ownerId,
        )
      : null;
    if (client && profile === "delegated") {
      client.internal = {
        syntheticClient: true,
        agentToolCaller: { agentId: "main", sessionKey: "agent:main:dashboard:delegated-title" },
      };
    }
    const respond = await prepare(
      {
        agentId: "main",
        message: "Draft",
        ...selection.params,
        ...(selection.model ? { model: selection.model } : {}),
        ...(selection.personal ? { model: `title-test/primary@${personalAccountId}` } : {}),
        ...(selection.catalog ? { catalogId: "native-catalog" } : {}),
      },
      selection.config,
      client,
    );
    if (selection.error) {
      expect(respond).toContainEqual(refusal(selection.error));
    } else {
      expect(respond).toContainEqual([
        true,
        {
          title: selection.infer && !selection.fails ? "Draft session title" : null,
        },
      ]);
    }
    expect(mocks.runIsolatedCompletion).toHaveBeenCalledTimes(selection.infer ? 1 : 0);
    if (selection.infer) {
      expect(respond).toHaveLength(1);
    }
    if (selection.infer && !selection.fails) {
      expect(mocks.runIsolatedCompletion).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          provider: selection.provider ?? "title-test",
          model: selection.utility ?? "utility",
          outputTextPolicy: "strict-visible",
          authProfileId: selection.authProfileId,
          ...(selection.operator
            ? { operatorAuthority: expect.objectContaining({ profileId: ownerId }) }
            : {}),
        }),
      );
      if (selection.catalog) {
        expect(mocks.runIsolatedCompletion.mock.calls[0]?.[0].agentHarnessRuntimeOverride).toBe(
          selection.runtime,
        );
      }
    }
  });

  it("uses the connected personal account for an Auto-derived utility model", async () => {
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "title-test",
          providers: ["title-test"],
          modelCatalog: {
            providers: {
              "title-test": { defaultUtilityModel: "small", models: [{ id: "small" }] },
            },
          },
        },
      ],
    });
    const respond = await withPluginRuntimeGenerationScope({ metadataSnapshot }, () =>
      prepare(
        { agentId: "main", message: "Draft", model: `title-test/primary@${personalAccountId}` },
        modelConfig({ utilityModel: undefined }),
        connectedClient(ownerId),
      ),
    );
    expect(respond).toContainEqual([true, { title: "Draft session title" }]);
    expect(mocks.runIsolatedCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider: "title-test",
        model: "small",
        authProfileId: personalAccountId,
      }),
    );
  });

  it.for([
    { loss: "disconnected", completion: "succeeds" },
    { loss: "replaced", completion: "succeeds" },
    { loss: "request aborted", completion: "succeeds" },
    { loss: "disconnected", completion: "fails" },
  ] as const)(
    "rejects a $loss personal selection when pending inference $completion",
    async ({ loss, completion }, { signal }) => {
      const writer: GatewayOperatorRoleDefinition = {
        agents: "*",
        scopes: ["operator.write"],
        sessions: { others: "none" },
      };
      const config = roleConfig(writer);
      const client = connectedClient(ownerId);
      const connections = new Set([client]);
      const abort = new AbortController();
      const inference = createDeferredCore<{ text: string }>();
      const entered = createDeferredCore();
      mocks.runIsolatedCompletion.mockImplementationOnce(() => {
        entered.resolve();
        return inference.promise;
      });
      const pending = prepare(
        {
          agentId: "main",
          message: "Personal draft",
          model: `title-test/primary@${personalAccountId}`,
        },
        config,
        client,
        { connections, signal: abort.signal },
      );
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            entered.promise,
            pending,
            "Title preparation settled before entering the held inference",
          ),
          signal,
        );
        expect(mocks.runIsolatedCompletion).toHaveBeenCalledOnce();
        if (loss === "disconnected" || loss === "replaced") {
          connections.delete(client);
          if (loss === "replaced") {
            connections.add(connectedClient(ownerId));
          }
        } else {
          abort.abort();
        }
      } finally {
        if (completion === "fails") {
          inference.reject(new Error("private provider diagnostic"));
        } else {
          inference.resolve({ text: "Title after authority ended" });
        }
        // Drain both promises without masking an earlier setup failure.
        await Promise.allSettled([pending, inference.promise]);
      }
      expect(await pending).toEqual([refusal("FORBIDDEN")]);
      expect(mocks.runIsolatedCompletion).toHaveBeenCalledTimes(1);
    },
  );
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConfigWriteOptions } from "../../config/io.types.js";
import { ConfigMutationConflictError } from "../../config/mutation-conflict.js";
import { invalidateGatewayRuntimeConfigSchema } from "../../config/runtime-schema.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { writeRestartSentinel } from "../../infra/restart-sentinel.js";
import { scheduleGatewayRestart } from "../../infra/restart.js";
import type { SuggestedWorkerProfile } from "../../plugins/worker-profile-suggestion.types.js";
import { resolveSuggestedWorkerProfiles } from "../../plugins/worker-profile-suggestions.js";
import { invalidateConfigGetResponseCache } from "../config-get-response.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { resolveWorkerPlacementDestination } from "../worker-environments/placement-destination.js";
import { replyWithBillingRouteWarnings } from "./config-write-reply.js";
import { createConfigHandlerHarness, createConfigWriteSnapshot } from "./config.test-helpers.js";
import { environmentsHandlers } from "./environments.js";
import { workerService } from "./environments.test-support.js";
import { expectRpcResult } from "./rpc-response.test-support.js";
import type { RespondFn } from "./types.js";

const configWriteMocks = vi.hoisted(() => ({
  commitGatewayConfigWrite: vi.fn(),
  readConfigFileSnapshotForWrite: vi.fn(),
}));
vi.mock("../../plugins/worker-profile-suggestions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/worker-profile-suggestions.js")>()),
  resolveSuggestedWorkerProfiles: vi.fn(),
}));
vi.mock("../../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/io.js")>()),
  readConfigFileSnapshotForWrite: configWriteMocks.readConfigFileSnapshotForWrite,
}));
vi.mock("../../config/validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/validation.js")>()),
  validateConfigObjectRawWithPlugins: (config: OpenClawConfig) => ({
    ok: true,
    config,
    warnings: [],
  }),
  validateConfigObjectWithPlugins: (config: OpenClawConfig) => ({ ok: true, config, warnings: [] }),
}));
vi.mock("../../config/runtime-schema.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/runtime-schema.js")>()),
  loadGatewayConfigRedactionHints: () => undefined,
  loadGatewayRuntimeConfigSchema: () => ({
    schema: { type: "object" },
    uiHints: {},
    version: "test",
  }),
}));
vi.mock("../../secrets/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../secrets/runtime.js")>()),
  prepareSecretsRuntimeSnapshot: async ({ config }: { config: OpenClawConfig }) => ({ config }),
}));
vi.mock("./config-write-flow.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config-write-flow.js")>()),
  commitGatewayConfigWrite: configWriteMocks.commitGatewayConfigWrite,
}));
vi.mock("../../infra/restart-sentinel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/restart-sentinel.js")>()),
  writeRestartSentinel: vi.fn(async () => undefined),
}));
vi.mock("../../infra/restart.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/restart.js")>()),
  scheduleGatewayRestart: vi.fn<typeof scheduleGatewayRestart>(() => ({
    ok: true,
    pid: 1,
    signal: "SIGUSR2",
    reason: "config.patch",
    mode: "signal",
    delayMs: 2_000,
    coalesced: false,
    cooldownMsApplied: 0,
    emitHooksQueued: false,
  })),
}));

let storedConfig: OpenClawConfig;
let storedHash: string;
function expectDestination(config: OpenClawConfig, ok: boolean) {
  expect(resolveWorkerPlacementDestination({ cfg: config, profileId: "cloud" }).ok).toBe(ok);
}
beforeEach(() => {
  storedConfig = {};
  storedHash = "base-hash";
  vi.mocked(resolveSuggestedWorkerProfiles).mockReset();
  configWriteMocks.readConfigFileSnapshotForWrite.mockImplementation(async () => {
    const result = createConfigWriteSnapshot(storedConfig);
    result.snapshot.hash = storedHash;
    return result;
  });
  configWriteMocks.commitGatewayConfigWrite.mockImplementation(
    async ({
      snapshot,
      nextConfig,
      writeOptions,
      respond,
    }: {
      snapshot: { hash?: string };
      nextConfig: OpenClawConfig;
      writeOptions: ConfigWriteOptions;
      respond?: RespondFn;
    }) => {
      writeOptions.assertCurrent?.();
      writeOptions.assertBeforePublish?.();
      if (snapshot.hash !== storedHash) {
        throw new ConfigMutationConflictError("config changed since last load");
      }
      storedConfig = nextConfig;
      storedHash = "next-hash";
      return {
        path: "/tmp/openclaw.json",
        config: storedConfig,
        hash: storedHash,
        queueFollowUp: vi.fn(),
        reply: replyWithBillingRouteWarnings(respond, []),
      };
    },
  );
});
afterEach(() => {
  invalidateGatewayRuntimeConfigSchema();
  invalidateConfigGetResponseCache();
  vi.clearAllMocks();
});

const suggested = {
  id: "aws",
  providerDisplayId: "aws",
  profile: {
    provider: "crabbox",
    install: "bundle" as const,
    settings: { provider: "aws" },
  },
};

function adoptionHarness(getRuntimeConfig = () => storedConfig) {
  return createConfigHandlerHarness({
    method: "environments.adoptSuggestedProfile",
    contextOverrides: {
      getRuntimeConfig,
      workerEnvironmentService: {
        ...workerService(),
        startTunnel: async () => {
          throw new Error("Unexpected tunnel creation during profile adoption");
        },
        stopTunnel: async () => {},
      },
      workerPlacementDispatchService: {
        dispatch: async () => {
          throw new Error("Unexpected allocation during profile adoption");
        },
      },
    },
  });
}

function listAsOperator(scopes: string[]) {
  const harness = createConfigHandlerHarness({
    method: "environments.list",
    params: { projection: "profiles" },
    contextOverrides: { getRuntimeConfig: () => storedConfig },
  });
  return {
    ...harness,
    options: {
      ...harness.options,
      client: { connect: { scopes } } as unknown as typeof harness.options.client,
    },
  };
}

const profileScenarios: {
  profiles: NonNullable<OpenClawConfig["cloudWorkers"]>["profiles"];
  suggested: boolean;
}[] = [
  { profiles: undefined, suggested: true },
  { profiles: undefined, suggested: false },
  { profiles: { custom: { provider: "static-ssh" } }, suggested: false },
];
it.each(profileScenarios)(
  "lists $profiles with suggestion=$suggested without admitting a destination",
  async ({ profiles, suggested: available }) => {
    storedConfig = { cloudWorkers: { profiles } };
    vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue(available ? [suggested] : []);
    const { options, respond } = listAsOperator(["operator.admin"]);
    await environmentsHandlers["environments.list"]!(options);
    expectRpcResult(respond, {
      environments: [],
      ...(available
        ? {
            suggestedProfile: { id: "cloud", providerId: "crabbox", providerDisplayId: "aws" },
            suggestedProfiles: [{ id: "aws", providerId: "crabbox", providerDisplayId: "aws" }],
          }
        : {}),
    });
    expectDestination(storedConfig, false);
    expect(configWriteMocks.commitGatewayConfigWrite).not.toHaveBeenCalled();
  },
);

it("lists every suggested backend beside configured profiles with validated choices", async () => {
  storedConfig = { cloudWorkers: { profiles: { custom: { provider: "static-ssh" } } } };
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
    {
      ...suggested,
      resolveSelection: () => ({ profile: suggested.profile }),
      machines: [
        { id: "tiny", label: "tiny", cpu: 2, memoryGb: 8, os: "linux", default: true },
        { id: "small", label: "small", cpu: 8, memoryGb: 16, os: "linux" },
      ],
      operatingSystems: [
        { id: "linux", label: "Linux", default: true },
        { id: "macos", label: "macOS" },
      ],
    },
    {
      id: "daytona",
      providerDisplayId: "daytona",
      profile: { provider: "crabbox", settings: { provider: "daytona" } },
      machines: [{ id: " bad ", label: "bad" }],
      unavailableReason: "  Daytona snapshot is not active  ",
    },
  ]);
  const { options, respond } = listAsOperator(["operator.admin"]);
  await environmentsHandlers["environments.list"]!(options);
  expectRpcResult(respond, {
    environments: [],
    suggestedProfiles: [
      {
        id: "aws",
        providerId: "crabbox",
        providerDisplayId: "aws",
        machines: [
          { id: "tiny", label: "tiny", cpu: 2, memoryGb: 8, os: "linux", default: true },
          { id: "small", label: "small", cpu: 8, memoryGb: 16, os: "linux" },
        ],
        operatingSystems: [
          { id: "linux", label: "Linux", default: true },
          { id: "macos", label: "macOS" },
        ],
      },
      {
        id: "daytona",
        providerId: "crabbox",
        providerDisplayId: "daytona",
        unavailableReason: "Daytona snapshot is not active",
      },
    ],
  });
});

it("hides suggested backends and their diagnostics from non-admin readers", async () => {
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
    { ...suggested, unavailableReason: "Sign in to the coordinator with crabbox login." },
  ]);
  const { options, respond } = listAsOperator(["operator.read", "operator.write"]);
  await environmentsHandlers["environments.list"]!(options);
  expect(resolveSuggestedWorkerProfiles).not.toHaveBeenCalled();
  expectRpcResult(respond, { environments: [] });
});

it("caps suggested backends at the protocol limit", async () => {
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue(
    Array.from({ length: 70 }, (_, index) => ({ ...suggested, id: `backend-${index}` })),
  );
  const { options, respond } = listAsOperator(["operator.admin"]);
  await environmentsHandlers["environments.list"]!(options);
  expect(respond.mock.calls[0]?.[1]).toHaveProperty("suggestedProfiles.length", 64);
});

it("offers and adopts the legacy cloud profile only when one backend is ready", async () => {
  const hetzner = {
    id: "hetzner",
    providerDisplayId: "hetzner",
    profile: { provider: "crabbox", settings: { provider: "hetzner" } },
  };
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([suggested, hetzner]);
  const listed = listAsOperator(["operator.admin"]);
  await environmentsHandlers["environments.list"]!(listed.options);
  expect(listed.respond.mock.calls[0]?.[1]).not.toHaveProperty("suggestedProfile");

  const { options, respond } = adoptionHarness();
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(configWriteMocks.commitGatewayConfigWrite).not.toHaveBeenCalled();
  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({ code: "UNAVAILABLE" }),
  );
});

it("requires admin authority to adopt a profile", () => {
  expect(
    authorizeOperatorScopesForMethod("environments.adoptSuggestedProfile", ["operator.write"]),
  ).toEqual({
    allowed: false,
    missingScope: "operator.admin",
  });
});

it("preserves an existing cloud profile without resolving or writing a suggestion", async () => {
  const existing = { provider: "static-ssh", settings: { host: "example.invalid" } };
  storedConfig = { cloudWorkers: { profiles: { cloud: existing } } };
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([suggested]);
  const { options, respond } = adoptionHarness();
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(resolveSuggestedWorkerProfiles).not.toHaveBeenCalled();
  expect(configWriteMocks.commitGatewayConfigWrite).not.toHaveBeenCalled();
  expect(storedConfig.cloudWorkers?.profiles?.cloud).toBe(existing);
  expectRpcResult(respond, { profile: { id: "cloud", providerId: "static-ssh" } });
});

it("keeps a saved profile unavailable until the restart applies it", async () => {
  storedConfig = { gateway: { reload: { mode: "off" } } };
  let runtimeConfig = structuredClone(storedConfig);
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([suggested]);
  const { options, respond } = adoptionHarness(() => runtimeConfig);

  expectDestination(runtimeConfig, false);
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(storedConfig.cloudWorkers?.profiles?.cloud).toEqual(suggested.profile);
  expect(storedConfig.gateway).toEqual({ reload: { mode: "off" } });
  expect(scheduleGatewayRestart).toHaveBeenCalledOnce();
  expect(writeRestartSentinel).toHaveBeenCalledWith(
    expect.objectContaining({ stats: expect.objectContaining({ requiresRestart: true }) }),
  );
  expectDestination(runtimeConfig, false);
  const unavailable = [
    false,
    undefined,
    expect.objectContaining({ code: "UNAVAILABLE", message: expect.stringContaining("restart") }),
  ];
  expect(respond.mock.calls).toEqual([unavailable]);

  respond.mockClear();
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(respond.mock.calls).toEqual([unavailable]);
  expect(configWriteMocks.commitGatewayConfigWrite).toHaveBeenCalledOnce();

  runtimeConfig = structuredClone(storedConfig);
  respond.mockClear();
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(respond.mock.calls).toEqual([
    [true, { profile: { id: "cloud", providerId: "crabbox" } }, undefined],
  ]);
  expect(resolveWorkerPlacementDestination({ cfg: runtimeConfig, profileId: "cloud" })).toEqual({
    ok: true,
    value: { profileId: "cloud" },
  });
  expect(configWriteMocks.commitGatewayConfigWrite).toHaveBeenCalledOnce();
  expect(scheduleGatewayRestart).toHaveBeenCalledOnce();
});

it.each(["unavailable", "conflict"] as const)(
  "refuses profile adoption after %s without overwriting config",
  async (reason) => {
    vi.mocked(resolveSuggestedWorkerProfiles).mockImplementation(async () => {
      if (reason === "conflict") {
        storedConfig = { cloudWorkers: { profiles: { custom: { provider: "static-ssh" } } } };
        storedHash = "competing-write";
      }
      return reason === "unavailable" ? [] : [suggested];
    });
    const { options, respond } = adoptionHarness();
    await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
    expect(storedConfig.cloudWorkers?.profiles).toEqual(
      reason === "conflict" ? { custom: { provider: "static-ssh" } } : undefined,
    );
    expect(configWriteMocks.commitGatewayConfigWrite).not.toHaveBeenCalled();
    const error =
      reason === "conflict"
        ? { code: "INVALID_REQUEST" }
        : { code: "UNAVAILABLE", message: "No cloud worker profile is available to configure" };
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining(error),
      ...(reason === "conflict" ? [undefined] : []),
    );
  },
);

function adoptById(id: string, selection: { os?: string; machine?: string } = {}) {
  const harness = adoptionHarness();
  return { ...harness, options: { ...harness.options, params: { id, ...selection } } };
}

it("saves the chosen backend under its own profile id beside existing profiles", async () => {
  const existing = { provider: "static-ssh", settings: { host: "example.invalid" } };
  storedConfig = { cloudWorkers: { profiles: { custom: existing } } };
  const hetzner = {
    id: "hetzner",
    profile: { provider: "crabbox", settings: { provider: "hetzner", class: "small" } },
  };
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([suggested, hetzner]);
  const { options, respond } = adoptById("hetzner");
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(storedConfig.cloudWorkers?.profiles).toEqual({
    custom: existing,
    hetzner: hetzner.profile,
  });
  expect(resolveSuggestedWorkerProfiles).toHaveBeenCalledWith(
    expect.objectContaining({ refresh: true }),
  );
  expect(respond).toHaveBeenCalledWith(
    true,
    { profile: expect.objectContaining({ id: "hetzner", providerId: "crabbox" }) },
    undefined,
  );
});

it("refuses a backend Crabbox reports as not ready without writing config", async () => {
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
    { ...suggested, unavailableReason: "Sign in to the coordinator with crabbox login." },
  ]);
  const { options, respond } = adoptById("aws");
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(configWriteMocks.commitGatewayConfigWrite).not.toHaveBeenCalled();
  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({
      code: "UNAVAILABLE",
      message: "Sign in to the coordinator with crabbox login.",
    }),
  );
});

it("saves the profile materialized for the chosen operating system and machine", async () => {
  const macProfile = {
    provider: "crabbox",
    install: "npm" as const,
    settings: { provider: "aws", target: "macos", class: "mac" },
  };
  const resolveSelection = vi.fn(() => ({ profile: macProfile }));
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
    {
      ...suggested,
      machines: [
        { id: "tiny", label: "tiny", os: "linux" },
        { id: "mac", label: "mac", os: "macos" },
      ],
      operatingSystems: [
        { id: "linux", label: "Linux", default: true },
        { id: "macos", label: "macOS" },
      ],
      resolveSelection,
    },
  ]);
  const { options, respond } = adoptById("aws", { os: "macos", machine: "mac" });
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(resolveSelection).toHaveBeenCalledWith({ os: "macos", machine: "mac" });
  expect(storedConfig.cloudWorkers?.profiles?.aws).toEqual(macProfile);
  expect(respond).toHaveBeenCalledWith(
    true,
    { profile: expect.objectContaining({ id: "aws" }) },
    undefined,
  );
});

it("decides the legacy suggestion from every backend, not only the listed 64", async () => {
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
    suggested,
    ...Array.from({ length: 63 }, (_, index) => ({
      ...suggested,
      id: `down-${index}`,
      unavailableReason: "not ready",
    })),
    { ...suggested, id: "hetzner" },
  ]);
  const { options, respond } = listAsOperator(["operator.admin"]);
  await environmentsHandlers["environments.list"]!(options);
  expect(respond.mock.calls[0]?.[1]).not.toHaveProperty("suggestedProfile");
});

it.each([
  { os: "windows/normal", machine: undefined },
  { os: "linux", machine: "mac" },
  { os: "macos", machine: "mac", disabled: true },
])(
  "refuses a choice discovery no longer offers ($os, $machine)",
  async ({ disabled, ...selection }) => {
    vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
      {
        ...suggested,
        resolveSelection: () => ({ profile: suggested.profile }),
        machines: [
          { id: "tiny", label: "tiny", os: "linux" },
          { id: "mac", label: "mac", os: "macos" },
        ],
        operatingSystems: [
          { id: "linux", label: "Linux", default: true },
          disabled
            ? { id: "macos", label: "macOS", disabledReason: "No macOS capacity" }
            : { id: "macos", label: "macOS" },
        ],
      },
    ]);
    const { options, respond } = adoptById("aws", selection);
    await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
    expect(configWriteMocks.commitGatewayConfigWrite).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  },
);

it.each([
  {
    name: "a choice the backend cannot save",
    suggestion: { ...suggested, machines: [{ id: "tiny", label: "tiny" }] },
    selection: { machine: "tiny" },
    code: "INVALID_REQUEST",
  },
  {
    name: "every operating system disabled",
    suggestion: {
      ...suggested,
      resolveSelection: () => ({ profile: suggested.profile }),
      operatingSystems: [{ id: "linux", label: "Linux", default: true, disabledReason: "Full" }],
    },
    selection: {},
    code: "UNAVAILABLE",
  },
])("refuses adoption with $name", async ({ suggestion, selection, code }) => {
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([suggestion]);
  const { options, respond } = adoptById("aws", selection);
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(configWriteMocks.commitGatewayConfigWrite).not.toHaveBeenCalled();
  expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code }));
});

it("publishes no choices for a suggestion that cannot save them", async () => {
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
    {
      ...suggested,
      machines: [
        { id: "tiny", label: "tiny" },
        { id: "small", label: "small" },
      ],
    },
  ]);
  const { options, respond } = listAsOperator(["operator.admin"]);
  await environmentsHandlers["environments.list"]!(options);
  expect(respond.mock.calls[0]?.[1]).toHaveProperty("suggestedProfiles", [
    { id: "aws", providerId: "crabbox", providerDisplayId: "aws" },
  ]);
});

it("refuses a stale explicit adoption whose profile id is already taken", async () => {
  const existing = { provider: "static-ssh", settings: { host: "example.invalid" } };
  storedConfig = { cloudWorkers: { profiles: { aws: existing } } };
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([suggested]);
  const { options, respond } = adoptById("aws", { machine: "small" });
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(storedConfig.cloudWorkers?.profiles?.aws).toBe(existing);
  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({ code: "INVALID_REQUEST", message: expect.stringContaining("aws") }),
  );
});

it("refuses a resolver that materializes a different provider", async () => {
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
    {
      ...suggested,
      machines: [{ id: "tiny", label: "tiny" }],
      resolveSelection: () => ({ profile: { provider: "static-ssh", settings: {} } }),
    },
  ]);
  const { options, respond } = adoptById("aws", { machine: "tiny" });
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(configWriteMocks.commitGatewayConfigWrite).not.toHaveBeenCalled();
  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({ code: "UNAVAILABLE" }),
  );
});

it("accepts the displayed OS of a machine when the backend lists no OS choices", async () => {
  const resolveSelection = vi.fn(() => ({ profile: suggested.profile }));
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
    { ...suggested, machines: [{ id: "small", label: "small", os: "linux" }], resolveSelection },
  ]);
  const { options, respond } = adoptById("aws", { os: "linux", machine: "small" });
  await environmentsHandlers["environments.adoptSuggestedProfile"]!(options);
  expect(resolveSelection).toHaveBeenCalledWith({ os: "linux", machine: "small" });
  expect(respond).toHaveBeenCalledWith(true, expect.anything(), undefined);
});

it("passes checking backends through as unavailable and blocks rows without an enabled OS", async () => {
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
    { ...suggested, unavailableReason: "Checking backend…", checking: true },
    {
      ...suggested,
      id: "mac",
      providerDisplayId: "mac",
      resolveSelection: () => ({ profile: suggested.profile }),
      operatingSystems: [
        { id: "linux", label: "Linux", disabledReason: "No linux sizes" },
        { id: "macos", label: "macOS", disabledReason: "No macOS sizes" },
      ],
    },
  ]);
  const { options, respond } = listAsOperator(["operator.admin"]);
  await environmentsHandlers["environments.list"]!(options);
  expect(respond.mock.calls[0]?.[1]).toMatchObject({
    suggestedProfiles: [
      { id: "aws", unavailableReason: "Checking backend…", checking: true },
      { id: "mac", unavailableReason: "No supported operating system is available" },
    ],
  });
});

it("returns saved profiles while suggestion discovery is still loading", async () => {
  vi.useFakeTimers();
  try {
    const discovery = Promise.withResolvers<SuggestedWorkerProfile[]>();
    vi.mocked(resolveSuggestedWorkerProfiles).mockReset().mockReturnValueOnce(discovery.promise);
    const { options, respond } = listAsOperator(["operator.admin"]);
    const listing = environmentsHandlers["environments.list"]!(options);
    await vi.advanceTimersByTimeAsync(1_000);
    await listing;
    expectRpcResult(respond, { environments: [], suggestedProfilesChecking: true });
    discovery.resolve([suggested]);
    await vi.advanceTimersByTimeAsync(500);
    respond.mockClear();
    await environmentsHandlers["environments.list"]!(options);
    expect(resolveSuggestedWorkerProfiles).toHaveBeenCalledTimes(1);
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ suggestedProfiles: [{ id: suggested.id }] });
  } finally {
    vi.useRealTimers();
  }
});

it("offers no legacy profile for a suggestion with no enabled operating system", async () => {
  vi.mocked(resolveSuggestedWorkerProfiles).mockResolvedValue([
    {
      ...suggested,
      resolveSelection: () => ({ profile: suggested.profile }),
      operatingSystems: [
        { id: "linux", label: "Linux", disabledReason: "No linux sizes" },
        { id: "macos", label: "macOS", disabledReason: "No macOS sizes" },
      ],
    },
  ]);
  const { options, respond } = listAsOperator(["operator.admin"]);
  await environmentsHandlers["environments.list"]!(options);
  expect(respond.mock.calls[0]?.[1]).not.toHaveProperty("suggestedProfile");
});

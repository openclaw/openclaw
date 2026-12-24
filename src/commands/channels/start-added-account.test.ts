import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.js";
import { callGateway, isImplicitLocalGatewayTarget } from "../../gateway/call.js";
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import { createNonExitingRuntime } from "../../runtime.js";
import { createChannelTestPluginBase } from "../../test-utils/channel-plugins.js";
import { createTestConfigSnapshot } from "../test-runtime-config-helpers.js";
import { channelsAddCommand } from "./add.js";
import { prepareAddedChannelStart } from "./start-added-account.js";

const persistConfig = vi.hoisted(() =>
  vi.fn(async (_params: { cfg: OpenClawConfig }) => ({ path: "/tmp/openclaw.json" })),
);

vi.mock("../../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/call.js")>()),
  callGateway: vi.fn(),
  isImplicitLocalGatewayTarget: vi.fn(),
}));
vi.mock("../../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/index.js")>()),
  getLoadedChannelPlugin: () => ({
    ...createChannelTestPluginBase({ id: "telegram" }),
    setup: {
      applyAccountConfig: ({ cfg, accountId }: { cfg: OpenClawConfig; accountId: string }) => ({
        ...cfg,
        channels: { ...cfg.channels, telegram: { accounts: { [accountId]: { enabled: true } } } },
      }),
    },
  }),
}));
vi.mock("../channel-setup/trusted-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channel-setup/trusted-catalog.js")>()),
  resolveTrustedChannelCatalogInput: () => undefined,
}));
vi.mock("../config-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config-validation.js")>()),
  withCommandPluginMetadata: async (_params: unknown, run: () => Promise<unknown>) => run(),
}));
vi.mock("./plugin-config-persistence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./plugin-config-persistence.js")>()),
  persistChannelPluginConfig: persistConfig,
}));
vi.mock("./shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared.js")>()),
  requireValidConfigForWrite: async () => ({
    snapshot: createTestConfigSnapshot({}),
    writeOptions: {},
  }),
}));

const target = { channel: "telegram", accountId: "support" };
const startParams = { ...target, manual: false };
const oldRevision = {
  configRevisionHash: "old",
  appliedConfigHash: "old",
  config: { channels: { telegram: { enabled: false } } },
};
const removedRevision = {
  configRevisionHash: "removed",
  appliedConfigHash: "removed",
  config: { channels: {} },
};
const appliedRevision = {
  configRevisionHash: "new",
  appliedConfigHash: "new",
  config: { channels: { telegram: { accounts: { support: { enabled: true } } } } },
};
const sharedRevision = {
  configRevisionHash: "shared",
  appliedConfigHash: "shared",
  config: { channels: { telegram: { enabled: true } } },
};
const transportError = (kind: "closed" | "timeout", details: object = {}) =>
  Object.assign(new Error(`Gateway ${kind}`), {
    name: "GatewayTransportError",
    kind,
    connectionDetails: {},
    ...details,
  });
const closed = transportError("closed");
const requestError = (message: string, gatewayCode = "UNAVAILABLE") =>
  Object.assign(new Error(message), {
    name: "GatewayClientRequestError",
    gatewayCode,
    retryable: false,
  });
const handedOff = { outcome: { status: "handed-off" } };
const gateway = vi.mocked(callGateway);
const localTarget = vi.mocked(isImplicitLocalGatewayTarget);
const log = vi.fn();
const statusHint = expect.stringContaining("openclaw channels status --channel telegram");

function prepare(previousConfig: OpenClawConfig = {}) {
  return prepareAddedChannelStart({ previousConfig, targets: [target], runtime: { log } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("OPENCLAW_PROFILE", undefined);
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
  gateway.mockReset();
  localTarget.mockReset().mockResolvedValue(true);
  log.mockClear();
  persistConfig.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("waits for the applied removal before saving and the applied addition before start", async () => {
  gateway
    .mockResolvedValueOnce(oldRevision)
    .mockResolvedValueOnce({ ...removedRevision, appliedConfigHash: "old" })
    .mockResolvedValueOnce(removedRevision);
  const prepared = prepare();
  await vi.advanceTimersByTimeAsync(249);
  expect(gateway).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(251);
  const start = await prepared;
  expect(gateway).toHaveBeenCalledTimes(3);

  gateway
    .mockResolvedValueOnce(removedRevision)
    .mockResolvedValueOnce({ ...appliedRevision, appliedConfigHash: "removed" })
    .mockResolvedValueOnce(appliedRevision)
    .mockResolvedValueOnce(handedOff);
  const done = start?.();
  await vi.advanceTimersByTimeAsync(500);
  await expect(done).resolves.toBeUndefined();

  expect(gateway.mock.calls.map(([options]) => options.method)).toEqual([
    ...Array.from({ length: 6 }, () => "config.get"),
    "channels.start",
  ]);
  for (const [options] of gateway.mock.calls.slice(0, 6)) {
    expect(options.scopes).toEqual([ADMIN_SCOPE]);
  }
  expect(gateway).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: "channels.start", params: startParams }),
  );
  expect(log).not.toHaveBeenCalled();
});

it.each<{ name: string; config: OpenClawConfig; local: boolean }>([
  { name: "the account entry already exists", config: appliedRevision.config, local: true },
  { name: "the Gateway target is nonlocal", config: {}, local: false },
  { name: "reload is off", config: { gateway: { reload: { mode: "off" } } }, local: true },
])("skips Gateway calls when $name", async ({ config, local }) => {
  localTarget.mockResolvedValue(local);
  await expect(prepare(config)).resolves.toBeUndefined();
  expect(gateway).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

it.each([
  {
    failure: "connection refused",
    error: transportError("closed", { socketCode: "ECONNREFUSED" }),
  },
  {
    failure: "credentials missing",
    error: Object.assign(new Error("Gateway credentials required"), {
      name: "GatewayCredentialsRequiredError",
      method: "config.get",
      configPath: "/tmp/openclaw.json",
    }),
  },
])("stays quiet before the write on $failure", async ({ error }) => {
  gateway.mockRejectedValueOnce(error);
  await expect(prepare()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(log).not.toHaveBeenCalled();
});

it.each([
  { started: true, outcome: { status: "retry", reason: "task-owned" } },
  { started: false, outcome: { status: "skipped", reason: "unlinked" } },
  { started: false, outcome: { status: "skipped", reason: "unconfigured" } },
  { started: false, outcome: { status: "skipped", reason: "disabled" } },
  { started: false, outcome: { status: "skipped", reason: "unsupported" } },
])("keeps $outcome.reason quiet", async (reply) => {
  gateway
    .mockResolvedValueOnce(removedRevision)
    .mockResolvedValueOnce(appliedRevision)
    .mockResolvedValueOnce(reply);
  const start = await prepare();
  await expect(start?.()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(3);
  expect(log).not.toHaveBeenCalled();
});

it.each([
  { status: "skipped", reason: "secret-unavailable" },
  { status: "skipped", reason: "ambient-suppressed" },
  { status: "retry", reason: "task-owned" },
])("prints one status hint for $reason when the account did not start", async (outcome) => {
  gateway
    .mockResolvedValueOnce(removedRevision)
    .mockResolvedValueOnce(appliedRevision)
    .mockResolvedValueOnce({ started: false, outcome });
  const start = await prepare();
  await expect(start?.()).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledExactlyOnceWith(statusHint);
});

it("prints a manual start command when crash-loop protection blocks startup", async () => {
  vi.stubEnv("OPENCLAW_PROFILE", "default");
  gateway
    .mockResolvedValueOnce(removedRevision)
    .mockResolvedValueOnce(appliedRevision)
    .mockResolvedValueOnce({
      started: false,
      outcome: { status: "skipped", reason: "autostart-suppressed" },
    });
  const start = await prepare();
  await expect(start?.()).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(
      `openclaw --profile default gateway call channels.start --params '${JSON.stringify(target)}'`,
    ),
  );
});

it.each([
  { step: "the removal", before: oldRevision },
  { step: "the new settings", before: removedRevision },
])("prints one status hint when $step is not applied in time", async ({ before }) => {
  gateway.mockResolvedValue(before);
  const prepared = prepare();
  await vi.advanceTimersByTimeAsync(15_000);
  const done = (await prepared)?.();
  await vi.advanceTimersByTimeAsync(15_000);
  await expect(done).resolves.toBeUndefined();
  expect(gateway.mock.calls.every(([options]) => options.method === "config.get")).toBe(true);
  expect(log).toHaveBeenCalledExactlyOnceWith(statusHint);
});

it.each([
  { failure: "does not answer", error: transportError("timeout") },
  { failure: "returns an error", error: requestError("config unavailable") },
  {
    failure: "rejects the login",
    error: transportError("closed", { code: 1008, reason: "unauthorized: gateway token mismatch" }),
  },
  { failure: "closes the connection", error: closed },
  {
    failure: "resets the connection",
    error: transportError("closed", { socketCode: "ECONNRESET" }),
  },
])("prints one status hint when the Gateway $failure before the write", async ({ error }) => {
  gateway.mockRejectedValueOnce(error);
  const start = await prepare();
  await expect(start?.()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledExactlyOnceWith(statusHint);
});

it.each([
  { method: "config.get", error: closed },
  { method: "channels.start", error: closed },
  {
    method: "channels.start",
    error: requestError("unexpected property manual", "INVALID_REQUEST"),
  },
])("prints a status hint when $method fails after saving", async ({ method, error }) => {
  vi.stubEnv("OPENCLAW_PROFILE", "default");
  gateway.mockResolvedValueOnce(removedRevision);
  if (method === "channels.start") {
    gateway.mockResolvedValueOnce(appliedRevision);
  }
  gateway.mockRejectedValueOnce(error);
  const start = await prepare();
  await expect(start?.()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(method === "channels.start" ? 3 : 2);
  expect(log).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("openclaw --profile default channels status --channel telegram"),
  );
});

it("stays quiet when the channel does not support startup", async () => {
  gateway
    .mockResolvedValueOnce(removedRevision)
    .mockResolvedValueOnce(appliedRevision)
    .mockRejectedValueOnce(
      requestError("channel telegram does not support start", "INVALID_REQUEST"),
    );
  const start = await prepare();
  await expect(start?.()).resolves.toBeUndefined();
  expect(log).not.toHaveBeenCalled();
});

it.each([
  { state: "absent", accounts: [] },
  { state: "unconfigured", accounts: [{ accountId: target.accountId, configured: false }] },
])("starts an $state account with shared channel settings", async ({ accounts }) => {
  gateway
    .mockResolvedValueOnce(sharedRevision)
    .mockResolvedValueOnce({ channelAccounts: { telegram: accounts } })
    .mockResolvedValueOnce(appliedRevision)
    .mockResolvedValueOnce(handedOff);
  const start = await prepare(sharedRevision.config);
  expect(gateway).toHaveBeenCalledTimes(2);
  expect(gateway).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: "channels.status", params: { channel: target.channel } }),
  );
  await expect(start?.()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: "channels.start", params: startParams }),
  );
  expect(log).not.toHaveBeenCalled();
});

it("leaves an account alone when the Gateway already had it configured", async () => {
  gateway.mockResolvedValueOnce(sharedRevision).mockResolvedValueOnce({
    channelAccounts: { telegram: [{ accountId: target.accountId, configured: true }] },
  });
  await expect(prepare(sharedRevision.config)).resolves.toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(2);
  expect(log).not.toHaveBeenCalled();
});

it.each([
  { name: "is partial", reply: { channelAccounts: { telegram: [] }, partial: true } },
  {
    name: "has no configured state",
    reply: { channelAccounts: { telegram: [{ accountId: target.accountId }] } },
  },
  { name: "fails", reply: undefined },
])("prints a status hint and does not start when the status check $name", async ({ reply }) => {
  gateway.mockResolvedValueOnce(sharedRevision);
  if (reply) {
    gateway.mockResolvedValueOnce(reply);
  } else {
    gateway.mockRejectedValueOnce(requestError("status unavailable"));
  }
  const start = await prepare(sharedRevision.config);
  await expect(start?.()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(2);
  expect(log).toHaveBeenCalledExactlyOnceWith(statusHint);
});

it("still starts an added account when the check for another channel fails", async () => {
  gateway
    .mockResolvedValueOnce({ ...sharedRevision, config: { channels: { irc: { enabled: true } } } })
    .mockRejectedValueOnce(requestError("status unavailable"))
    .mockResolvedValueOnce(appliedRevision)
    .mockResolvedValueOnce(handedOff);
  const start = await prepareAddedChannelStart({
    previousConfig: { channels: { irc: { enabled: true } } },
    targets: [{ channel: "irc", accountId: "default" }, target],
    runtime: { log },
  });
  await expect(start?.()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: "channels.start", params: startParams }),
  );
  expect(log).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("openclaw channels status --channel irc"),
  );
});

it("waits for the old account entry to disappear while shared settings remain", async () => {
  gateway
    .mockResolvedValueOnce(appliedRevision)
    .mockResolvedValueOnce(sharedRevision)
    .mockResolvedValueOnce({ channelAccounts: { telegram: [] } });
  const pending = prepare(sharedRevision.config);
  await vi.advanceTimersByTimeAsync(249);
  expect(gateway).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  const start = await pending;
  expect(gateway.mock.calls.map(([options]) => options.method)).toEqual([
    "config.get",
    "config.get",
    "channels.status",
  ]);
  gateway.mockResolvedValueOnce(appliedRevision).mockResolvedValueOnce(handedOff);
  await expect(start?.()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: "channels.start", params: startParams }),
  );
  expect(log).not.toHaveBeenCalled();
});

it("does not start when the applied revision stays the same after saving", async () => {
  gateway.mockResolvedValueOnce(sharedRevision).mockResolvedValueOnce({
    channelAccounts: { telegram: [{ accountId: target.accountId, configured: false }] },
  });
  const start = await prepare(sharedRevision.config);
  gateway.mockResolvedValue(sharedRevision);
  const done = start?.();
  await vi.advanceTimersByTimeAsync(15_000);
  await expect(done).resolves.toBeUndefined();
  expect(gateway.mock.calls.some(([options]) => options.method === "channels.start")).toBe(false);
  expect(log).toHaveBeenCalledExactlyOnceWith(statusHint);
});

it("starts the account written by channels add after persistence", async () => {
  gateway
    .mockResolvedValueOnce(removedRevision)
    .mockResolvedValueOnce(appliedRevision)
    .mockResolvedValueOnce(handedOff);
  await channelsAddCommand(
    { channel: target.channel, account: target.accountId },
    createNonExitingRuntime(),
    { hasFlags: true },
  );

  expect(persistConfig).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      cfg: expect.objectContaining({
        channels: expect.objectContaining({
          telegram: expect.objectContaining({
            accounts: appliedRevision.config.channels.telegram.accounts,
          }),
        }),
      }),
    }),
  );
  const writeOrder = persistConfig.mock.invocationCallOrder[0] ?? 0;
  const [readBefore, readAfter, start] = gateway.mock.invocationCallOrder;
  expect(readBefore).toBeLessThan(writeOrder);
  expect(readAfter).toBeGreaterThan(writeOrder);
  expect(start).toBeGreaterThan(readAfter ?? 0);
  expect(gateway).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: "channels.start", params: startParams }),
  );
});

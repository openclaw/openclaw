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
vi.mock("../channel-setup/trusted-catalog.js", () => ({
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
const transportError = (kind: "closed" | "timeout") =>
  Object.assign(new Error(`Gateway ${kind}`), {
    name: "GatewayTransportError",
    kind,
    connectionDetails: {},
  });
const closed = transportError("closed");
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
  gateway.mockReset();
  localTarget.mockReset().mockResolvedValue(true);
  log.mockClear();
  persistConfig.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

it("writes after the removal is applied and starts after the new settings are applied", async () => {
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
    expect.objectContaining({ method: "channels.start", params: target }),
  );
  expect(log).not.toHaveBeenCalled();
});

it.each<{ name: string; config: OpenClawConfig; local: boolean }>([
  { name: "the channel already exists", config: oldRevision.config, local: true },
  { name: "the Gateway target is nonlocal", config: {}, local: false },
  { name: "reload is off", config: { gateway: { reload: { mode: "off" } } }, local: true },
])("skips Gateway calls when $name", async ({ config, local }) => {
  localTarget.mockResolvedValue(local);
  await expect(prepare(config)).resolves.toBeUndefined();
  expect(gateway).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

it("stays quiet when no Gateway is running", async () => {
  gateway.mockRejectedValueOnce(closed);
  await expect(prepare()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(log).not.toHaveBeenCalled();
});

it.each([
  { status: "retry", reason: "task-owned" },
  { status: "skipped", reason: "unlinked" },
  { status: "skipped", reason: "unconfigured" },
  { status: "skipped", reason: "disabled" },
  { status: "skipped", reason: "unsupported" },
])("keeps $reason quiet", async (outcome) => {
  gateway
    .mockResolvedValueOnce(removedRevision)
    .mockResolvedValueOnce(appliedRevision)
    .mockResolvedValueOnce({ outcome });
  const start = await prepare();
  await expect(start?.()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(3);
  expect(log).not.toHaveBeenCalled();
});

it("prints one status hint when the Gateway skips startup for another reason", async () => {
  gateway
    .mockResolvedValueOnce(removedRevision)
    .mockResolvedValueOnce(appliedRevision)
    .mockResolvedValueOnce({ outcome: { status: "skipped", reason: "secret-unavailable" } });
  const start = await prepare();
  await expect(start?.()).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledExactlyOnceWith(statusHint);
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
  {
    failure: "returns an error",
    error: Object.assign(new Error("config unavailable"), {
      name: "GatewayClientRequestError",
      gatewayCode: "UNAVAILABLE",
      retryable: true,
    }),
  },
])("prints one status hint when the Gateway $failure before the write", async ({ error }) => {
  gateway.mockRejectedValueOnce(error);
  const start = await prepare();
  await expect(start?.()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledExactlyOnceWith(statusHint);
});

it("ends quietly when the Gateway connection closes after saving", async () => {
  gateway.mockResolvedValueOnce(removedRevision).mockRejectedValueOnce(closed);
  const start = await prepare();
  await expect(start?.()).resolves.toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(2);
  expect(log).not.toHaveBeenCalled();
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
    expect.objectContaining({ method: "channels.start", params: target }),
  );
});

import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { createRestartSentinelSessionFixture } from "../server-restart-sentinel.test-support.js";

const configMocks = vi.hoisted(() => ({
  replaceConfigFile: vi.fn(async () => ({ nextConfig: {}, persistedHash: "persisted-hash" })),
  resolveConfigSnapshotHash: vi.fn(() => "missing-config-revision"),
}));
const secretsMocks = vi.hoisted(() => ({
  activeSnapshot: null as {
    sourceConfig: OpenClawConfig;
    config: OpenClawConfig;
  } | null,
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  replaceConfigFile: configMocks.replaceConfigFile,
  resolveConfigSnapshotHash: configMocks.resolveConfigSnapshotHash,
}));

const restartMocks = vi.hoisted(() => ({
  scheduleGatewayRestart: vi.fn(() => ({ ok: true, delayMs: 0 })),
}));

vi.mock("../../infra/restart.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/restart.js")>()),
  scheduleGatewayRestart: restartMocks.scheduleGatewayRestart,
}));

vi.mock("../../infra/restart-sentinel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/restart-sentinel.js")>()),
  writeRestartSentinel: vi.fn(async () => {}),
}));

vi.mock("../../secrets/runtime-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../secrets/runtime-state.js")>()),
  getActiveSecretsRuntimeSnapshotState: () => secretsMocks.activeSnapshot,
}));

import {
  commitGatewayConfigWrite,
  didActiveSharedGatewayAuthChange,
  resolveGatewayConfigRestartWriteResult,
  shouldAwaitGatewayConfigApplication,
} from "./config-write-flow.js";

const authConfig = (
  token?: NonNullable<NonNullable<OpenClawConfig["gateway"]>["auth"]>["token"],
): OpenClawConfig => ({
  gateway: { auth: { mode: "token", ...(token === undefined ? {} : { token }) } },
});
const runtimeConfig = authConfig("runtime-token");
const authoredConfig = authConfig();

const transcripts: OpenClawConfig = {
  transcripts: { autoStart: [{ providerId: "fixture", sessionId: "daily", title: "After" }] },
};
const coldStorage: OpenClawConfig = {
  session: { maintenance: { coldStorage: { enabled: true, afterDays: 7 } } },
};
it.each([
  ["transcripts", transcripts, ["transcripts.autoStart"], true],
  [
    "cold storage",
    coldStorage,
    ["session.maintenance.coldStorage.enabled", "session.maintenance.coldStorage.afterDays"],
    true,
  ],
  ["restart", { gateway: { port: 19001 } }, ["gateway.port"], false],
  ["disabled reload", { gateway: { reload: { mode: "off" } } }, ["transcripts.autoStart"], false],
] satisfies [string, OpenClawConfig, string[], boolean][])(
  "awaits %s only when the reload owner can apply it",
  (_name, next, paths, awaited) => {
    expect(
      shouldAwaitGatewayConfigApplication({
        previousConfig: {},
        nextConfig: next,
        changedPaths: paths,
      }),
    ).toBe(awaited);
  },
);

it.each([
  ["work", "gateway.port", true],
  ["other", "gateway.port", true],
  ["work", "transcripts.autoStart", false],
] as const)(
  "checks the config restart recipient against the %s account for %s",
  async (accountId, path, requiresRestart) => {
    const lookup = await import("../session-utils-store-worker.js");
    const lifecycle = await import("../../infra/outbound/lifecycle-notice-route.js");
    const sessionKey = "agent:main:config-notice";
    using read = vi.spyOn(lookup, "loadGatewaySessionEntryReadOnlyInWorker").mockResolvedValue({
      ...createRestartSentinelSessionFixture(sessionKey, {
        sessionId: "config-notice",
        updatedAt: 1,
        delivery: normalizeSessionDeliveryState({
          context: { channel: "telegram", to: "123", accountId: "work", threadId: "89" },
        }),
      }),
      agentId: "main",
    });
    const destination = { channel: "telegram", to: "123", accountId: "work" };
    const noticeThread =
      accountId === "work"
        ? { ...destination, threadId: "89", ownerId: "original-bot" }
        : undefined;
    using capture = vi
      .spyOn(lifecycle, "captureRestartNoticeThread")
      .mockResolvedValue(noticeThread);
    const result = await resolveGatewayConfigRestartWriteResult({
      requestParams: { sessionKey, deliveryContext: { channel: "telegram", accountId } },
      kind: "config-patch",
      mode: "config.patch",
      configPath: "openclaw.json",
      changedPaths: [path],
      previousConfig: runtimeConfig,
      nextConfig: requiresRestart ? authoredConfig : { ...runtimeConfig, ...transcripts },
      client: null,
    });
    expect(capture).toHaveBeenCalledOnce();
    const [cfg, route] = capture.mock.calls[0] ?? [];
    expect(cfg).toBe(runtimeConfig);
    expect(route?.accountId).toBe(accountId);
    expect(route?.to).toBe(accountId === "work" ? "123" : undefined);
    expect(route?.threadId).toBe(accountId === "work" ? "89" : undefined);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key: sessionKey, cfg: runtimeConfig }),
    );
    expect(result.sentinelPersisted).toBe(true);
    expect(result.payload.stats?.requiresRestart).toBe(requiresRestart);
    expect(result.payload.stats?.noticeThread).toEqual(noticeThread);
    expect(result.payload.deliveryContext).toEqual(
      noticeThread ? destination : { channel: "telegram", accountId },
    );
    expect(result.payload.threadId).toBe(noticeThread?.threadId);
  },
);

it.each([
  { mode: "off", path: "gateway.nodes.commands.allow", cli: false, restart: true },
  { mode: "off", path: "gateway.nodes.commands.allow", cli: true, restart: false },
  { mode: "hybrid", path: "gateway.port", cli: true, restart: false },
  { mode: "restart", path: "gateway.port", cli: true, restart: false },
] as const)(
  "schedules a direct restart for $path under reload $mode (CLI caller: $cli): $restart",
  async ({ mode, path, cli, restart }) => {
    restartMocks.scheduleGatewayRestart.mockClear();
    const result = await resolveGatewayConfigRestartWriteResult({
      requestParams: {},
      kind: "config-patch",
      mode: "config.patch",
      configPath: "/tmp/openclaw.json",
      changedPaths: [path],
      previousConfig: { gateway: { reload: { mode } } },
      nextConfig: { gateway: { reload: { mode }, port: 19001 } },
      client: {
        connect: {
          client: cli ? { id: "cli", mode: "cli" } : { id: "openclaw-control-ui", mode: "webchat" },
        },
      } as never,
    });
    expect(result.payload.stats?.requiresRestart).toBe(true);
    expect(result.restart !== undefined).toBe(restart);
    expect(restartMocks.scheduleGatewayRestart).toHaveBeenCalledTimes(restart ? 1 : 0);
  },
);

it("carries a missing file revision into the lock-time compare-and-swap", async () => {
  await commitGatewayConfigWrite({
    snapshot: {
      path: "/tmp/openclaw.json",
      exists: false,
      raw: null,
      hash: "missing-config-revision",
    } as never,
    writeOptions: {},
    nextConfig: {},
  });
  expect(configMocks.replaceConfigFile).toHaveBeenCalledWith(
    expect.objectContaining({ baseHash: "missing-config-revision", sourceConfig: {} }),
  );
});

const tokenA = authConfig("token-a");
const tokenB = authConfig("token-b");
const secretRef = authConfig({ source: "env", provider: "default", id: "GATEWAY_TOKEN" });
it.each([
  ["runtime-only fields", {}, {}, runtimeConfig, runtimeConfig, undefined, false],
  ["stale authored source", tokenA, tokenA, tokenB, tokenA, tokenB, true],
  [
    "runtime-only siblings",
    authoredConfig,
    authoredConfig,
    runtimeConfig,
    runtimeConfig,
    authoredConfig,
    false,
  ],
  [
    "matching secret source",
    secretRef,
    authConfig("old-token"),
    secretRef,
    authConfig("new-token"),
    secretRef,
    true,
  ],
] as const)(
  "compares shared auth with %s",
  (_name, sourceConfig, config, fallbackPrev, next, fallbackSource, expected) => {
    secretsMocks.activeSnapshot = { sourceConfig, config };
    expect(didActiveSharedGatewayAuthChange({ fallbackPrev, next, fallbackSource })).toBe(expected);
  },
);

const writeSnapshot = (sourceConfig: OpenClawConfig) =>
  ({ path: "/tmp/openclaw.json", exists: true, raw: "{}", hash: "h", sourceConfig }) as never;

it("adds the commit's billing-route warnings only to a successful reply", async () => {
  configMocks.replaceConfigFile.mockResolvedValueOnce({
    nextConfig: {},
    persistedHash: "persisted-hash",
    billingRouteWarnings: ["route moved"],
  } as never);
  const respond = vi.fn();
  const result = await commitGatewayConfigWrite({
    snapshot: writeSnapshot({}),
    writeOptions: {},
    nextConfig: {},
    respond,
  });
  expect(result.billingRouteWarnings).toEqual(["route moved"]);
  result.reply(false, undefined, { code: "UNAVAILABLE", message: "not applied" });
  expect(respond).toHaveBeenLastCalledWith(false, undefined, {
    code: "UNAVAILABLE",
    message: "not applied",
  });
  result.reply(true, { ok: true });
  expect(respond).toHaveBeenLastCalledWith(true, {
    ok: true,
    billingRouteWarnings: ["route moved"],
  });
});

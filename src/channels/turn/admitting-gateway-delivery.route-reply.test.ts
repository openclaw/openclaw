import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { routeReply } from "../../auto-reply/reply/route-reply.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isPlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import {
  installDeliveryQueueTmpDirHooks,
  loadPendingDeliveries,
} from "../../infra/outbound/delivery-queue.test-helpers.js";
import {
  bindPluginRegistryGatewayOwner,
  getPluginRegistryGatewayOwner,
  markPluginRegistryRetired,
} from "../../plugins/registry-lifecycle.js";
import {
  createPluginRegistryOwner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { setPluginRuntimeLoadContext } from "../../plugins/runtime/load-context.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import type { ChannelMessageSendTextContext } from "../message/types.js";

const channel = "fixturechat";
const cfg: OpenClawConfig = { channels: { [channel]: { enabled: true } } };
const borrowerError = "Channel runtime borrower is no longer active";

function setConfig(registry: ReturnType<typeof createTestRegistry>, config: OpenClawConfig) {
  setPluginRuntimeLoadContext(registry, {
    rawConfig: config,
    config,
    activationSourceConfig: config,
    autoEnabledReasons: {},
    workspaceDir: undefined,
    env: {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
}

function retiredTurnFixture(cleanup: AsyncDisposableStack) {
  const sendText = vi.fn(async (_ctx: ChannelMessageSendTextContext) => ({
    messageId: "gateway-final",
  }));
  const beforeSendAttempt = vi.fn(async () => {});
  const plugin = {
    ...createChannelTestPluginBase({ id: channel }),
    message: {
      id: channel,
      durableFinal: { capabilities: { text: true } },
      send: { text: sendText, lifecycle: { beforeSendAttempt } },
    },
  };
  const current = createTestRegistry([{ pluginId: channel, source: "test", plugin }], {
    config: cfg,
  });
  setConfig(current, cfg);
  const gateway = createPluginRegistryOwner(current);
  cleanup.defer(async () => {
    await gateway.close();
  });
  const owner = expectDefined(getPluginRegistryGatewayOwner(current), "Gateway owner");
  const refuse = () => {
    throw new Error(borrowerError);
  };
  const turn = createTestRegistry([
    {
      pluginId: channel,
      source: "test",
      plugin: {
        ...createChannelTestPluginBase({ id: channel }),
        message: {
          id: channel,
          durableFinal: { capabilities: { text: true } },
          send: { text: refuse },
        },
      },
    },
  ]);
  bindPluginRegistryGatewayOwner(turn, owner, current);
  markPluginRegistryRetired(turn);
  // A different process-root registry must never become the delivery owner.
  setActivePluginRegistry(createTestRegistry([]));
  const route = (assertCurrent?: () => void) =>
    withPluginRuntimeRegistryScope(turn, () =>
      routeReply({
        payload: { text: "background job finished" },
        channel,
        to: "room-1",
        cfg,
        replyKind: "final",
        mirror: false,
        ...(assertCurrent ? { assertCurrent } : {}),
      }),
    );
  return { gateway, owner, sendText, beforeSendAttempt, route };
}

describe("routed replies from a retired turn registry", () => {
  const state = installDeliveryQueueTmpDirHooks();
  beforeEach(() => vi.stubEnv("OPENCLAW_STATE_DIR", state.tmpDir()));
  afterEach(() => {
    resetPluginRuntimeStateForTest();
    vi.unstubAllEnvs();
  });

  it.each(["not started", "before delivery", "during preparation"] as const)(
    "delivers an admitted reply with shutdown preparation %s",
    async (phase) => {
      await using cleanup = new AsyncDisposableStack();
      const { gateway, owner, sendText, beforeSendAttempt, route } = retiredTurnFixture(cleanup);
      if (phase === "before delivery") {
        await gateway.prepareClose();
      } else if (phase === "during preparation") {
        beforeSendAttempt.mockImplementationOnce(async () => {
          await gateway.prepareClose();
        });
      }
      const result = await route();
      if (phase !== "not started") {
        expect(owner.current()).toBeUndefined();
      }
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ ok: true, delivered: true, messageId: "gateway-final" });
      expect(sendText.mock.calls.map(([ctx]) => ctx.text)).toEqual(["background job finished"]);
      expect(await loadPendingDeliveries(state.tmpDir())).toEqual([]);
    },
  );

  it.each(["replaced", "closed"] as const)(
    "sends nothing when the Gateway is %s during send preparation",
    async (change) => {
      await using cleanup = new AsyncDisposableStack();
      const { gateway, sendText, beforeSendAttempt, route } = retiredTurnFixture(cleanup);
      beforeSendAttempt.mockImplementationOnce(async () => {
        if (change === "closed") {
          await gateway.close();
        } else {
          const replacement = createTestRegistry([]);
          setActivePluginRegistry(replacement);
          gateway.publish(replacement);
        }
      });
      const result = await route();
      expect(result).toMatchObject({ ok: false, delivered: false });
      expect(result.error).toContain("runtime changed");
      expect(sendText).not.toHaveBeenCalled();
      expect(await loadPendingDeliveries(state.tmpDir())).toEqual([]);
    },
  );

  it("sends nothing when the producer loses authority during send preparation", async () => {
    await using cleanup = new AsyncDisposableStack();
    const { sendText, beforeSendAttempt, route } = retiredTurnFixture(cleanup);
    let revoked = false;
    beforeSendAttempt.mockImplementationOnce(async () => {
      revoked = true;
    });
    const result = await route(() => {
      if (revoked) {
        throw new Error("producer authority revoked");
      }
    });
    expect(result).toMatchObject({ ok: false, delivered: false });
    expect(result.error).toContain("producer authority revoked");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("does not transfer an admitted reply to a successor Gateway", async () => {
    await using cleanup = new AsyncDisposableStack();
    const { gateway, sendText, route } = retiredTurnFixture(cleanup);
    await gateway.prepareClose();
    const successor = createPluginRegistryOwner(createTestRegistry([]));
    cleanup.defer(async () => {
      await successor.close();
    });
    expect(await route()).toMatchObject({ ok: false, delivered: false });
    expect(sendText).not.toHaveBeenCalled();
  });

  it("rejects before any send when the admitting Gateway is gone", async () => {
    await using cleanup = new AsyncDisposableStack();
    const { gateway, sendText, route } = retiredTurnFixture(cleanup);
    await gateway.close();
    const result = await route();
    expect(result).toMatchObject({ ok: false, delivered: false });
    expect(isPlatformMessageNotDispatchedError(result.cause)).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
  });
});

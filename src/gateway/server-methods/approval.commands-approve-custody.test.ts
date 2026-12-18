import { afterEach, describe, expect, it } from "vitest";
import { handleApproveCommandFromContext } from "../../auto-reply/reply/commands-approve.js";
import type { HandleCommandsParams } from "../../auto-reply/reply/commands-types.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withGatewayNativeApprovalRuntime } from "../../infra/approval-gateway-runtime-context.js";
import { clearActivePluginRegistry, setActivePluginRegistry } from "../../plugins/runtime.js";
import { linkUserChannelIdentity } from "../../state/user-channel-identities.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createAdminMemberRoleConfig } from "../operator-role.test-support.js";
import { createTestNativeApprovalRuntime } from "../server-channels.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import {
  cleanupApprovalHandlerFixtures,
  createManagers,
  registerExec,
  registerPlugin,
} from "./approval.handlers.test-support.js";
import { createContext } from "./approval.test-support.js";
import { createExecApprovalHandlers } from "./exec-approval.js";
import { createPluginApprovalHandlers } from "./plugin-approval.js";
import type { GatewayRequestHandler } from "./types.js";

function createLinePluginWithoutApprovalCapability(): ChannelPlugin {
  const base = createChannelTestPluginBase({ id: "line", label: "LINE" });
  return {
    ...base,
    config: {
      ...base.config,
      listAccountIds: () => ["default", "ops"],
      defaultAccountId: () => "default",
    },
    approvalCapability: undefined,
  };
}

function buildLineApproveParams(params: {
  cfg: OpenClawConfig;
  commandBody: string;
  senderId: string;
  accountId?: string;
  senderIsOwner: boolean;
}): HandleCommandsParams {
  const accountId = params.accountId ?? "default";
  return {
    cfg: params.cfg,
    ctx: {
      Provider: "line",
      Surface: "line",
      CommandSource: "text",
      SenderId: params.senderId,
      AccountId: accountId,
    },
    command: {
      commandBodyNormalized: params.commandBody,
      isAuthorizedSender: true,
      senderIsOwner: params.senderIsOwner,
      senderId: params.senderId,
      channel: "line",
      channelId: "line",
    },
  } as unknown as HandleCommandsParams;
}

describe("handleApproveCommandFromContext command-to-Gateway custody", () => {
  afterEach(async () => {
    await clearActivePluginRegistry();
    await cleanupApprovalHandlerFixtures();
  });

  it("preserves linked admin and configured-owner custody while blocking non-owners and cross-route approvals", async (testContext) => {
    const state = await createOpenClawTestState({
      label: "commands-approve-gateway-custody",
      applyEnv: true,
      prepareProfileCatalog: true,
    });
    testContext.onTestFinished(() => state.cleanup());

    const linePlugin = createLinePluginWithoutApprovalCapability();
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: linePlugin.id, plugin: linePlugin, source: "test" }]),
    );

    const databaseOptions = { env: state.env };
    const adminProfile = ensureProfileForEmail("line-admin@example.test", databaseOptions);
    setUserProfileRole(adminProfile.id, "admin", databaseOptions);
    linkUserChannelIdentity(
      adminProfile.id,
      { channelId: "line", accountId: "default", senderId: "linked-admin-1" },
      databaseOptions,
    );

    const cfg: OpenClawConfig = {
      ...createAdminMemberRoleConfig(),
      commands: { text: true, ownerAllowFrom: ["line:configured-owner-1"] },
    };

    const managers = createManagers(databaseOptions);
    const handlers: Record<string, GatewayRequestHandler> = {
      ...createExecApprovalHandlers(managers.exec),
      ...createPluginApprovalHandlers(managers.plugin),
    };
    const internalApprovalClient = createSyntheticPluginRuntimeClient({
      operatorRoleActor: { kind: "system" },
      scopes: ["operator.approvals"],
    });
    const gatewayContext = {
      ...createContext(),
      getRuntimeConfig: () => cfg,
    };

    const nativeRuntime = {
      ...createTestNativeApprovalRuntime(),
      request: async <T = unknown>(method: string, reqParams: Record<string, unknown>) => {
        if (method === "openclaw.approval.list") {
          return [] as T;
        }
        const handler = handlers[method];
        if (!handler) {
          throw new Error(`unexpected gateway method ${method}`);
        }
        let outcome:
          | {
              ok: boolean;
              payload?: unknown;
              error?: { code?: string; message?: string; details?: unknown };
            }
          | undefined;
        await handler({
          req: { type: "req", id: `req-${method}`, method, params: reqParams },
          params: reqParams,
          client: internalApprovalClient,
          isWebchatConnect: () => false,
          respond: (ok, payload, error) => {
            outcome = { ok, payload, error };
          },
          context: gatewayContext,
        });
        if (!outcome?.ok) {
          const err = new Error(outcome?.error?.message ?? "gateway request failed") as Error & {
            gatewayCode?: string;
            details?: unknown;
          };
          err.gatewayCode = outcome?.error?.code;
          err.details = outcome?.error?.details;
          throw err;
        }
        return outcome.payload as T;
      },
    };

    const sameAccountExec = await registerExec(managers.exec, {
      id: "exec-line-default",
      request: { turnSourceChannel: "line", turnSourceAccountId: "default" },
      reviewerDeviceIds: [],
    });
    const crossAccountExec = await registerExec(managers.exec, {
      id: "exec-line-ops",
      request: { turnSourceChannel: "line", turnSourceAccountId: "ops" },
      reviewerDeviceIds: [],
    });
    const crossChannelExec = await registerExec(managers.exec, {
      id: "exec-telegram-ops",
      request: { turnSourceChannel: "telegram", turnSourceAccountId: "ops" },
      reviewerDeviceIds: [],
    });
    const sameAccountPlugin = await registerPlugin(managers.plugin, {
      id: "plugin:line-default",
      request: { turnSourceChannel: "line", turnSourceAccountId: "default" },
      reviewerDeviceIds: [],
    });
    const crossChannelPlugin = await registerPlugin(managers.plugin, {
      id: "plugin:telegram-ops",
      request: { turnSourceChannel: "telegram", turnSourceAccountId: "ops" },
      reviewerDeviceIds: [],
    });

    await withGatewayNativeApprovalRuntime(nativeRuntime, async () => {
      // 1. Command-authorized non-owner is rejected before Gateway resolution
      const nonOwnerRes = await handleApproveCommandFromContext(
        buildLineApproveParams({
          cfg,
          commandBody: `/approve ${sameAccountExec.record.id} allow-once`,
          senderId: "non-owner-42",
          senderIsOwner: false,
        }),
        true,
      );
      expect(nonOwnerRes?.reply?.text).toContain(
        "Only the owner can approve requests in this chat. Ask an owner to review the pending request.",
      );
      const sameAccountExecSnapshot = await managers.exec.getSnapshot(sameAccountExec.record.id);
      expect.assert(sameAccountExecSnapshot);
      expect(sameAccountExecSnapshot.decision).toBeUndefined();

      // 2. Linked operator.admin (NOT in commands.ownerAllowFrom) is blocked on cross-account/cross-channel
      const crossAccountRes = await handleApproveCommandFromContext(
        buildLineApproveParams({
          cfg,
          commandBody: `/approve ${crossAccountExec.record.id} allow-once`,
          senderId: "linked-admin-1",
          senderIsOwner: true,
        }),
        true,
      );
      expect(crossAccountRes?.reply?.text).toContain("no longer available");
      const crossAccountExecSnapshot = await managers.exec.getSnapshot(crossAccountExec.record.id);
      expect.assert(crossAccountExecSnapshot);
      expect(crossAccountExecSnapshot.decision).toBeUndefined();

      const crossChannelRes = await handleApproveCommandFromContext(
        buildLineApproveParams({
          cfg,
          commandBody: `/approve ${crossChannelExec.record.id} allow-once`,
          senderId: "linked-admin-1",
          senderIsOwner: true,
        }),
        true,
      );
      expect(crossChannelRes?.reply?.text).toContain("no longer available");
      const crossChannelExecSnapshot = await managers.exec.getSnapshot(crossChannelExec.record.id);
      expect.assert(crossChannelExecSnapshot);
      expect(crossChannelExecSnapshot.decision).toBeUndefined();

      // 3. Linked operator.admin resolves same-account exec and plugin approvals
      const linkedAdminExecRes = await handleApproveCommandFromContext(
        buildLineApproveParams({
          cfg,
          commandBody: `/approve ${sameAccountExec.record.id} allow-once`,
          senderId: "linked-admin-1",
          senderIsOwner: true,
        }),
        true,
      );
      expect(linkedAdminExecRes?.reply?.text).toContain("Approval allow-once submitted");
      await expect(sameAccountExec.decision).resolves.toBe("allow-once");

      const linkedAdminPluginRes = await handleApproveCommandFromContext(
        buildLineApproveParams({
          cfg,
          commandBody: `/approve ${sameAccountPlugin.record.id} allow-once`,
          senderId: "linked-admin-1",
          senderIsOwner: true,
        }),
        true,
      );
      expect(linkedAdminPluginRes?.reply?.text).toContain("Approval allow-once submitted");
      await expect(sameAccountPlugin.decision).resolves.toBe("allow-once");

      // Cross-channel plugin approval remains pending
      const crossChannelPluginRes = await handleApproveCommandFromContext(
        buildLineApproveParams({
          cfg,
          commandBody: `/approve ${crossChannelPlugin.record.id} allow-once`,
          senderId: "linked-admin-1",
          senderIsOwner: true,
        }),
        true,
      );
      expect(crossChannelPluginRes?.reply?.text).toContain("no longer available");
      const crossChannelPluginSnapshot = await managers.plugin.getSnapshot(
        crossChannelPlugin.record.id,
      );
      expect.assert(crossChannelPluginSnapshot);
      expect(crossChannelPluginSnapshot.decision).toBeUndefined();

      // 4. Configured owner resolves same-account exec approval
      const configuredOwnerExec = await registerExec(managers.exec, {
        id: "exec-line-default-owner",
        request: { turnSourceChannel: "line", turnSourceAccountId: "default" },
        reviewerDeviceIds: [],
      });
      const ownerRes = await handleApproveCommandFromContext(
        buildLineApproveParams({
          cfg,
          commandBody: `/approve ${configuredOwnerExec.record.id} allow-once`,
          senderId: "configured-owner-1",
          senderIsOwner: true,
        }),
        true,
      );
      expect(ownerRes?.reply?.text).toContain("Approval allow-once submitted");
      await expect(configuredOwnerExec.decision).resolves.toBe("allow-once");
    });
  });
});

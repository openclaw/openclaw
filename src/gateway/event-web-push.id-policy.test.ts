import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { BoundWebPushSubscription } from "../infra/push-web.js";
import { linkOpenClawIdUserProfile } from "../state/user-profile-openclaw-id.worker.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createWebPushNotificationDestination } from "./event-web-push.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import { openclawIdAttentionIntent } from "./notification-intent.js";
import { setDeviceTokenBindingOwner } from "./openclaw-id/device-token-binding.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";

const mocks = vi.hoisted(() => ({ subscriptions: vi.fn(), paired: vi.fn(), send: vi.fn() }));
let authorityCompleted = createDeferred();

// mock-isolation: Select synthetic paired subscriptions and capture provider delivery.
vi.mock("../infra/push-web.js", () => ({
  getWebPushEventBindings: (async (mayNotify) => {
    const subscriptions: readonly BoundWebPushSubscription[] = await mocks.subscriptions();
    if (!subscriptions.some(mayNotify)) {
      authorityCompleted.resolve();
      return undefined;
    }
    return {
      subscriptions,
      withCurrent: async (prepare, start) => {
        if (prepare) {
          await prepare();
        }
        try {
          return start(
            (await mocks.subscriptions()).filter((current: BoundWebPushSubscription) =>
              subscriptions.some(
                (original) =>
                  original.subscriptionId === current.subscriptionId &&
                  original.userProfileId === current.userProfileId &&
                  original.deviceId === current.deviceId,
              ),
            ),
          );
        } finally {
          authorityCompleted.resolve();
        }
      },
    };
  }) satisfies typeof import("../infra/push-web.js").getWebPushEventBindings,
  prepareWebPushNotificationSender: async () => mocks.send,
}));
vi.mock("../infra/device-pairing-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/device-pairing-worker.js")>()),
  withCurrentDevicePairingSnapshot: (async (
    _stateDir,
    prepare,
    preparePublication,
    withPublication,
  ) => {
    await preparePublication?.();
    const paired = mocks.paired();
    const start = () => ({ value: prepare(paired)?.start() });
    return (withPublication ? await withPublication(start) : start()).value;
  }) satisfies typeof import("../infra/device-pairing-worker.js").withCurrentDevicePairingSnapshot,
}));

function makeSubscription(deviceId: string, userProfileId: string): BoundWebPushSubscription {
  return {
    subscriptionId: `subscription-${deviceId}`,
    endpoint: `https://push.example.test/${deviceId}`,
    keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
    createdAtMs: 1,
    updatedAtMs: 1,
    deviceId,
    userProfileId,
    devicePreferences: { enabled: true, label: "", categories: { scheduledTaskFailed: true } },
  };
}
function pairedOperator(deviceId: string, scopes: string[]) {
  return {
    deviceId,
    roles: ["operator"],
    approvedScopes: scopes,
    tokens: { operator: { role: "operator", scopes } },
  };
}
const setSubscriptions = (...subscriptions: BoundWebPushSubscription[]) =>
  mocks.subscriptions.mockReturnValue(subscriptions);
const setPaired = (...paired: ReturnType<typeof pairedOperator>[]) =>
  mocks.paired.mockReturnValue(paired);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.send.mockResolvedValue([]);
  authorityCompleted = createDeferred();
});
afterEach(() => {
  setDeviceTokenBindingOwner(undefined);
  setOpenClawIdTunnelPrincipalLookup(undefined);
  setOpenClawIdMemberAccountLookup(undefined);
});

describe("Web Push ID canonical profile policy", () => {
  it.each([
    "none",
    "view",
    "default view",
    "unknown role",
    "removed",
    "off",
    "scope removed",
    "definitions only",
    "owner",
  ] as const)(
    "uses canonical profile roles and current ID membership for completion delivery: %s",
    async (membership) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        const creator = ensureProfileForEmail("push-creator@example.test");
        const recipient = ensureProfileForEmail("push-recipient@example.test");
        linkOpenClawIdUserProfile(
          { profileId: recipient.id, accountId: "account", email: null },
          {},
        );
        setOpenClawIdMemberAccountLookup(
          (accountId) =>
            accountId === "account" &&
            membership !== "removed" &&
            membership !== "off" &&
            membership !== "owner",
        );
        setUserProfileRole(
          recipient.id,
          membership === "owner"
            ? "restricted"
            : membership === "removed" || membership === "off"
              ? "admin"
              : membership === "unknown role"
                ? "missing"
                : membership === "definitions only" || membership === "default view"
                  ? null
                  : "member",
        );
        const cfg: OpenClawConfig = {
          gateway: {
            openclawId: { enabled: membership !== "off" },
            roles: {
              ...(membership === "definitions only"
                ? {}
                : { default: membership === "default view" ? "member" : "restricted" }),
              definitions: {
                admin: { scopes: ["operator.admin"], sessions: { others: "write" }, agents: "*" },
                restricted: {
                  scopes: ["operator.read"],
                  sessions: { others: "none" },
                  agents: "*",
                },
                member: {
                  scopes: membership === "scope removed" ? [] : ["operator.read"],
                  sessions: {
                    others:
                      membership === "view" ||
                      membership === "default view" ||
                      membership === "scope removed"
                        ? "view"
                        : "none",
                  },
                  agents: "*",
                },
              },
            },
          },
        };
        setRuntimeConfigSnapshot(cfg);
        const sessionKey = "agent:main:foreign-push";
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId: "foreign-push",
            updatedAt: 1,
            createdActor: { type: "human", source: "profile", id: creator.id },
          },
        );
        const idBrowser = makeSubscription("id-browser", recipient.id);
        const localBrowser = makeSubscription("local-browser", recipient.id);
        setSubscriptions(idBrowser, localBrowser);
        setPaired(
          pairedOperator("id-browser", ["operator.admin"]),
          pairedOperator("local-browser", ["operator.admin"]),
        );
        const peerKey = `iroh:${"a".repeat(64)}`;
        setDeviceTokenBindingOwner({
          lookup: (deviceId) => (deviceId === "id-browser" ? peerKey : undefined),
          record: async () => {},
          forget: async () => {},
          reportMismatch: () => {},
        });
        const principal: OpenClawIdTunnelPrincipal =
          membership === "owner"
            ? { kind: "owner", peerKey }
            : {
                kind: "member",
                peerKey,
                accountId: "account",
                role: "admin",
              };
        setOpenClawIdTunnelPrincipalLookup(
          membership === "off"
            ? undefined
            : () => (membership === "removed" ? undefined : principal),
        );
        createNotificationDelivery([createWebPushNotificationDestination(() => cfg)]).handleEvent(
          "cron",
          { action: "finished", status: "error", jobId: "membership-job" },
          { agentId: "main", sessionKeys: [sessionKey] },
        );
        await authorityCompleted.promise;
        const subscriptions =
          membership === "owner"
            ? [idBrowser]
            : membership === "view" || membership === "default view"
              ? [idBrowser, localBrowser]
              : membership === "removed" || membership === "off"
                ? [localBrowser]
                : [];
        if (subscriptions.length === 0) {
          expect(mocks.send).not.toHaveBeenCalled();
        } else {
          expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ subscriptions }),
          );
        }
      });
    },
  );
});

describe("Web Push OpenClaw ID owner alerts", () => {
  it.each([
    ["keys_missing", "Remote access is off: a key file is missing."],
    ["key_mismatch", "Remote access is off: a key file doesn't match."],
    ["binding_superseded", "Newer keys are in use for this claw."],
  ] as const)("sends %s recovery copy only to owner devices", async (reason, cause) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const owner = ensureProfileForEmail("push-owner@example.test");
      const cfg: OpenClawConfig = { gateway: { openclawId: { enabled: true } } };
      setRuntimeConfigSnapshot(cfg);
      const ownerBrowser = {
        ...makeSubscription("owner-browser", owner.id),
        devicePreferences: { enabled: true, label: "", agentIds: ["research"] },
      };
      const detailedBrowsers = (["identified", "detailed"] as const).map((detailLevel) => {
        const browser = makeSubscription(`${detailLevel}-browser`, owner.id);
        browser.devicePreferences = { ...ownerBrowser.devicePreferences, detailLevel };
        return browser;
      });
      const memberBrowser = makeSubscription("member-browser", owner.id);
      const localBrowser = makeSubscription("local-browser", owner.id);
      const browsers = [ownerBrowser, ...detailedBrowsers, memberBrowser, localBrowser];
      setSubscriptions(...browsers);
      setPaired(...browsers.map(({ deviceId }) => pairedOperator(deviceId, ["operator.admin"])));
      const peers: Record<string, string> = {
        "owner-browser": `iroh:${"b".repeat(64)}`,
        "member-browser": `iroh:${"c".repeat(64)}`,
        "identified-browser": `iroh:${"d".repeat(64)}`,
        "detailed-browser": `iroh:${"e".repeat(64)}`,
      };
      setDeviceTokenBindingOwner({
        lookup: (deviceId) => peers[deviceId],
        record: async () => {},
        forget: async () => {},
        reportMismatch: () => {},
      });
      setOpenClawIdTunnelPrincipalLookup((peerKey) =>
        peerKey === peers["member-browser"]
          ? { kind: "member", peerKey, accountId: "member", role: "admin" }
          : { kind: "owner", peerKey },
      );

      createNotificationDelivery([createWebPushNotificationDestination(() => cfg)]).deliver(
        openclawIdAttentionIntent({
          item: { kind: "keys", id: `keys:claw:${reason}`, reason },
          ownerProfileId: owner.id,
          isOwnerCurrent: () => true,
          isCurrent: () => true,
        }),
      );
      await authorityCompleted.promise;

      expect(mocks.send).toHaveBeenCalledTimes(2);
      expect(mocks.send).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptions: [ownerBrowser],
          payload: expect.objectContaining({
            title: "OpenClaw ID remote access needs attention",
            body: "OpenClaw ID needs your attention.",
            url: "?openclawId=move-keys",
          }),
        }),
      );
      expect(mocks.send).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptions: detailedBrowsers,
          payload: expect.objectContaining({
            title: "OpenClaw ID",
            body: `${cause} On the computer running OpenClaw, open the Control UI and choose “Move to new keys” from the account menu.`,
            url: "?openclawId=move-keys",
          }),
        }),
      );
    });
  });
});

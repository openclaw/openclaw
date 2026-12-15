import { expect, it, vi } from "vitest";
import {
  createDeferred,
  raceWithTimeoutResult,
  withTestTimeout,
} from "../../test/helpers/promise.js";
import * as messageRuntime from "../channels/message/runtime.js";
import * as channelPlugins from "../channels/plugins/index.js";
import {
  CHANNEL_NOTIFICATION_PREFERENCES_KEY,
  channelNotificationAccountKey,
} from "../infra/notification-channel-preferences.js";
import * as push from "../infra/push-web.js";
import { changeCanonicalUserChannelIdentity } from "../state/user-channel-identity-operations.js";
import { setCanonicalUserPreferences } from "../state/user-preferences.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { pairDeviceIdentity } from "./device-authz.test-helpers.js";
import * as summaries from "./notification-summary.js";
import { createDefaultGatewayTestChannels } from "./test-helpers.channels.js";
import { writeGatewayConfig } from "./test-helpers.config-runtime.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
} from "./test-helpers.server.js";

installGatewayTestHooks({ scope: "suite" });

type Sender = Awaited<ReturnType<typeof push.prepareWebPushNotificationSender>>;
type Outbound = Pick<Parameters<Sender>[0], "payload" | "deliveryOptions">;

async function connectOperator(
  gateway: Awaited<ReturnType<typeof createGatewaySuiteHarness>>,
  cleanup: AsyncDisposableStack,
  deviceIdentityPath?: string,
) {
  const ws = await gateway.openWs();
  cleanup.defer(() => ws.terminate());
  await connectOk(ws, { scopes: ["operator.admin"], deviceIdentityPath });
  return ws;
}

it("sends a still-pending question but suppresses a question answered during Web Push preparation", async ({
  signal,
}) => {
  const gateway = await createGatewaySuiteHarness({ serverOptions: { bind: "loopback" } });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => gateway.close());
  await gateway.server.startupSettled;
  const requester = await connectOperator(gateway, cleanup);
  const recipient = await pairDeviceIdentity({
    name: "ni-q1-browser",
    role: "operator",
    scopes: ["operator.admin"],
  });
  const reader = await connectOperator(gateway, cleanup, recipient.identityPath);

  const endpoint = "https://push.example.test/ni-q1";
  const subscribe = await rpcReq(
    reader,
    "push.web.subscribe",
    {
      endpoint,
      keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
    },
    signal,
  );
  expect(subscribe).toMatchObject({ ok: true });
  const prefs = await rpcReq(
    reader,
    "push.web.preferences.set",
    {
      endpoint,
      scope: "device",
      preferences: {
        enabled: true,
        label: "",
        detailLevel: "detailed",
        sessionScope: "all",
        categories: { agentQuestion: true },
      },
    },
    signal,
  );
  expect(prefs).toMatchObject({ ok: true });

  const prepare = vi.spyOn(push, "prepareWebPushNotificationSender");
  cleanup.defer(() => {
    prepare.mockRestore();
  });
  const answer = (id: string) =>
    rpcReq(
      reader,
      "question.resolve",
      {
        id,
        answers: { answers: { choice: ["Tea"] } },
      },
      signal,
    );
  const status = (id: string) => rpcReq(reader, "question.get", { id }, signal);
  const observe = async (mode: "pending" | "answered") => {
    const entered = createDeferred();
    const release = createDeferred();
    const outbound = createDeferred<Outbound>();
    const sends: Outbound[] = [];
    prepare.mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return async ({ subscriptions, payload, deliveryOptions }) => {
        const attempt = { payload, deliveryOptions };
        sends.push(attempt);
        outbound.resolve(attempt);
        return subscriptions.map(({ subscriptionId }) => ({ subscriptionId, ok: true }));
      };
    });
    const resume = () => release.resolve();
    signal.addEventListener("abort", resume, { once: true });
    const id = `ni-q1-${mode}`;
    try {
      expect(
        await rpcReq(
          requester,
          "question.request",
          {
            id,
            timeoutMs: 60_000,
            questions: [
              {
                questionId: "choice",
                header: "Drink",
                question: "Tea or coffee?",
                options: [{ label: "Tea" }, { label: "Coffee" }],
              },
            ],
          },
          signal,
        ),
      ).toMatchObject({ ok: true, payload: { id } });
      await withTestTimeout(entered.promise, 5_000, "Web Push did not reach sender preparation");
      expect(sends).toEqual([]);
      if (mode === "answered") {
        expect(await answer(id)).toMatchObject({ ok: true, payload: { status: "answered" } });
      }
      expect(await status(id)).toMatchObject({
        ok: true,
        payload: { question: { id, status: mode } },
      });
      console.info("NI-Q1: releasing preparation", {
        id,
        questionStatus: mode,
        sends: sends.length,
      });
      release.resolve();
      const result =
        mode === "pending"
          ? await withTestTimeout(outbound.promise, 5_000, "Still-pending control did not send")
          : await raceWithTimeoutResult<Outbound | null>(outbound.promise, 2_000, null);
      console.info("NI-Q1: fake Web Push boundary", { id, result });
      return result;
    } finally {
      release.resolve();
      signal.removeEventListener("abort", resume);
    }
  };

  expect(await observe("pending")).toMatchObject({
    payload: {
      title: "Agent question",
      body: expect.stringContaining("Tea or coffee?"),
      tag: "openclaw-question-ni-q1-pending",
      url: expect.stringContaining("ask/ni-q1-pending"),
    },
  });
  expect(await answer("ni-q1-pending")).toMatchObject({
    ok: true,
    payload: { status: "answered" },
  });
  expect(await status("ni-q1-pending")).toMatchObject({
    ok: true,
    payload: { question: { id: "ni-q1-pending", status: "answered" } },
  });
  expect(await observe("answered"), "no notice should reach the sender once answered").toBeNull();
}, 60_000);

it("sends a still-pending linked DM but suppresses an answer during detailed preparation", async ({
  signal,
}) => {
  await using cleanup = new AsyncDisposableStack();
  await writeGatewayConfig({
    gateway: {
      publicOrigin: "https://claw.example.test",
      roles: {
        default: "administrator",
        definitions: {
          administrator: { sessions: { others: "view" }, agents: "*", scopes: ["operator.admin"] },
        },
      },
    },
  });
  const linked = { channelId: "telegram", accountId: "default", senderId: "42" };
  const registration = createDefaultGatewayTestChannels().find(
    ({ plugin }) => plugin.id === linked.channelId,
  );
  if (!registration) {
    throw new Error("Missing synthetic Telegram adapter fixture");
  }
  registration.plugin.messaging = {
    resolveDirectTarget: ({ senderId }) => ({ kind: "direct", to: senderId }),
  };
  const getLoadedPlugin = channelPlugins.getLoadedChannelPlugin;
  const adapter = vi
    .spyOn(channelPlugins, "getLoadedChannelPlugin")
    .mockImplementation((id) =>
      id === linked.channelId ? registration.plugin : getLoadedPlugin(id),
    );
  cleanup.defer(() => {
    adapter.mockRestore();
  });

  const control = { entered: createDeferred(), result: createDeferred<string>() };
  const stale = { entered: createDeferred(), result: createDeferred<string>() };
  const createSummarizer = summaries.createNotificationSummarizer;
  const prepare = vi.spyOn(summaries, "createNotificationSummarizer").mockImplementation((params) =>
    createSummarizer({
      ...params,
      generate: async ({ source }) => {
        if (source.kind !== "agent-question") {
          return undefined;
        }
        const gate = source.question.startsWith("Pending") ? control : stale;
        gate.entered.resolve();
        return gate.result.promise;
      },
    }),
  );
  cleanup.defer(() => {
    prepare.mockRestore();
  });
  type DirectMessage = { channel: string; to: string; text: string };
  const pendingSend = createDeferred<DirectMessage>();
  const staleSend = createDeferred<DirectMessage>();
  const send = vi
    .spyOn(messageRuntime, "sendDurableMessageBatchCore")
    .mockImplementation(async ({ channel, to, payloads }) => {
      const text = payloads[0]?.text ?? "";
      const attempt = { channel, to, text };
      console.info("NI-Q1: fake linked DM boundary", attempt);
      (text.includes("Pending synthetic gist") ? pendingSend : staleSend).resolve(attempt);
      return {
        status: "sent",
        results: [],
        receipt: { platformMessageIds: [], parts: [], sentAt: 0 },
      };
    });
  cleanup.defer(() => {
    send.mockRestore();
  });
  const gateway = await createGatewaySuiteHarness({ serverOptions: { bind: "loopback" } });
  cleanup.defer(() => gateway.close());
  cleanup.defer(() => {
    control.result.resolve("Pending synthetic gist");
    stale.result.resolve("Stale synthetic gist");
  });
  await gateway.server.startupSettled;
  const profile = ensureProfileForEmail("ni-q1-linked@example.test");
  setUserProfileRole(profile.id, "administrator");
  await changeCanonicalUserChannelIdentity("link", profile.id, linked);
  const saved = await setCanonicalUserPreferences(profile.id, {
    [CHANNEL_NOTIFICATION_PREFERENCES_KEY]: {
      accounts: {
        [channelNotificationAccountKey(linked)]: {
          enabled: true,
          categories: { agentQuestion: true },
          detailLevel: "detailed",
          sessionScope: "all",
        },
      },
    },
  });
  expect(saved).toMatchObject({ ok: true });
  const requester = await connectOperator(gateway, cleanup);
  const reader = await connectOperator(gateway, cleanup);
  const session = await rpcReq<{ key: string }>(
    requester,
    "sessions.create",
    { agentId: "main", visibility: "shared" },
    signal,
  );
  expect(session).toMatchObject({ ok: true, payload: { key: expect.any(String) } });
  const question = (id: string, tag: string) =>
    rpcReq(
      requester,
      "question.request",
      {
        id,
        sessionKey: session.payload?.key,
        questions: [
          {
            questionId: "drink",
            header: "Drink",
            question: tag + " drink?",
            options: [{ label: "Tea" }, { label: "Coffee" }],
          },
          {
            questionId: "snack",
            header: "Snack",
            question: "Snack?",
            options: [{ label: "Fruit" }, { label: "Nuts" }],
          },
        ],
      },
      signal,
    );
  const answer = (id: string) =>
    rpcReq(
      reader,
      "question.resolve",
      { id, answers: { answers: { drink: ["Tea"], snack: ["Fruit"] } } },
      signal,
    );

  expect(await question("linked-pending", "Pending")).toMatchObject({ ok: true });
  await withTestTimeout(
    control.entered.promise,
    5_000,
    "Linked pending control did not prepare its summary",
  );
  expect(send).not.toHaveBeenCalled();
  control.result.resolve("Pending synthetic gist");
  await expect(
    withTestTimeout(pendingSend.promise, 5_000, "Linked pending control did not send"),
  ).resolves.toMatchObject({
    channel: "telegram",
    to: "42",
    text: expect.stringContaining(
      "Pending synthetic gist\nhttps://claw.example.test/ask/linked-pending",
    ),
  });
  expect(await answer("linked-pending")).toMatchObject({
    ok: true,
    payload: { status: "answered" },
  });

  expect(await question("linked-stale", "Stale")).toMatchObject({ ok: true });
  await withTestTimeout(
    stale.entered.promise,
    5_000,
    "Linked stale case did not prepare its summary",
  );
  expect(send).toHaveBeenCalledTimes(1);
  expect(await answer("linked-stale")).toMatchObject({ ok: true, payload: { status: "answered" } });
  expect(await rpcReq(reader, "question.get", { id: "linked-stale" }, signal)).toMatchObject({
    ok: true,
    payload: { question: { status: "answered" } },
  });
  console.info("NI-Q1: releasing detailed DM preparation after answer");
  stale.result.resolve("Stale synthetic gist");
  const attempt = await raceWithTimeoutResult<DirectMessage | null>(staleSend.promise, 2_000, null);
  console.info("NI-Q1: linked DM attempt after answer", attempt);
  expect(attempt, "no DM should reach the sender once answered").toBeNull();
}, 60_000);

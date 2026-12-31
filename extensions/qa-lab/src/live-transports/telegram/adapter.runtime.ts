import fs from "node:fs";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { QaRunnerCliRegistration } from "openclaw/plugin-sdk/qa-runner-runtime";
import {
  assertQaGatewayCredentialLeaseQuarantine,
  shouldRetainQaGatewayCredentialLease,
} from "../../gateway-process-boundary.js";
import { releaseQaCredentialLease } from "../shared/credential-lease-cleanup.js";
import {
  acquireQaCredentialLease,
  startQaCredentialLeaseHeartbeat,
} from "../shared/credential-lease.runtime.js";
import { createTelegramNativeMessageLedger } from "./native-message-ledger.js";
import {
  readTelegramPrivateProductionDescriptor,
  requestTelegramPrivateAppTurn,
  resolveTelegramPrivateProductionBot,
} from "./private-production.runtime.js";
import { usesOnlyPrimaryTelegramFixture } from "./scenario-selection.js";
import { buildTelegramQaConfig, waitForTelegramChannelRunning } from "./telegram-api.runtime.js";
import { TelegramUserbotDriver, type TelegramUserbotUpdate } from "./userbot-driver.runtime.js";
import {
  loadTelegramUserbotSkillRuntime,
  type TelegramTestCredential,
} from "./userbot-skill.runtime.js";

type AdapterFactory = NonNullable<QaRunnerCliRegistration["adapterFactory"]>;
type FactoryContext = Parameters<AdapterFactory["create"]>[0];
type AdapterDefinition = Awaited<ReturnType<AdapterFactory["create"]>>;
type TelegramUserbotSkillRuntime = Awaited<ReturnType<typeof loadTelegramUserbotSkillRuntime>>;

type TelegramRuntimeCredential = Pick<
  TelegramTestCredential,
  | "forumGroupId"
  | "forumTopicId"
  | "groupId"
  | "participants"
  | "sutBotId"
  | "sutToken"
  | "sutUsername"
  | "testerUserId"
> & {
  environment: "production" | "test";
};

type TelegramRuntimeParticipant = {
  alias: string;
  credential?: TelegramRuntimeCredential;
  mode: "hitl" | "userbot";
  testerUserId: string;
};

const TELEGRAM_QA_DIAGNOSTIC_COUNT_LIMIT = 9_999;

function createTelegramQaObserverState(writeOffset: number | undefined) {
  return {
    ownUpdates: 0,
    otherSenderUpdates: 0,
    offRouteBotUpdates: 0,
    matchedCount: 0,
    relevantUpdateKinds: new Set<TelegramUserbotUpdate["kind"]>(),
    writeOffset,
  };
}

function renderTelegramQaDiagnosticCount(value: number) {
  return value > TELEGRAM_QA_DIAGNOSTIC_COUNT_LIMIT
    ? `${TELEGRAM_QA_DIAGNOSTIC_COUNT_LIMIT}+`
    : String(value);
}

function describeTelegramQaObserverState(
  state: ReturnType<typeof createTelegramQaObserverState>,
  writes: string[] | undefined,
) {
  const filtered = state.ownUpdates + state.otherSenderUpdates + state.offRouteBotUpdates;
  const recentWrites =
    writes && state.writeOffset !== undefined && state.writeOffset <= writes.length
      ? writes.slice(Math.max(state.writeOffset, writes.length - 4)).join(", ") || "none"
      : "unavailable";
  const updateKinds =
    state.relevantUpdateKinds.size > 0 ? [...state.relevantUpdateKinds] : ["none"];
  return [
    `telegram userbot updates=${renderTelegramQaDiagnosticCount(filtered + state.matchedCount)}`,
    `filtered=${renderTelegramQaDiagnosticCount(filtered)}`,
    `matched=${renderTelegramQaDiagnosticCount(state.matchedCount)}`,
    `update kinds=[${updateKinds.join(",")}]`,
    `own updates=${renderTelegramQaDiagnosticCount(state.ownUpdates)}`,
    `other sender updates=${renderTelegramQaDiagnosticCount(state.otherSenderUpdates)}`,
    `off-route bot updates=${renderTelegramQaDiagnosticCount(state.offRouteBotUpdates)}`,
    `recent Bot API write statuses in proxy log=[${recentWrites}]`,
  ].join("; ");
}

function renderTelegramQaInboundText(
  input: { text: string; nativeCommand?: { name: string } },
  botUsername: string,
) {
  const commandName = input.nativeCommand?.name.trim().toLowerCase();
  const renderedText = input.text.replaceAll("@openclaw", `@${botUsername}`);
  const commandToken = renderedText.match(/^\S+/u)?.[0];
  return commandName && commandToken?.toLowerCase() === `/${commandName}`
    ? `/${commandName}@${botUsername}${renderedText.slice(commandToken.length)}`
    : renderedText;
}

export async function createTelegramQaTransportAdapter(
  context: FactoryContext,
): Promise<AdapterDefinition> {
  const options = context.adapterOptions ?? {};
  const { buildQaTarget, parseQaTarget } = await import("openclaw/plugin-sdk/qa-channel-protocol");
  const privateDescriptor = readTelegramPrivateProductionDescriptor(options.credentialFile);
  const privateProduction = privateDescriptor !== undefined;
  const skillRuntime = privateProduction
    ? undefined
    : await loadTelegramUserbotSkillRuntime({ repoRoot: options.repoRoot });
  const leasedRuntime = privateProduction
    ? undefined
    : await (async () => {
        const primaryOnly =
          options.scenarioIds?.length && options.scenarioIds.every(usesOnlyPrimaryTelegramFixture);
        const credentialLease = await acquireQaCredentialLease<TelegramRuntimeCredential>({
          kind: "telegram-test-userbot",
          source: options.credentialSource || "convex",
          role: options.credentialRole,
          resolveEnvPayload: () => {
            throw new Error("Telegram live QA requires a Convex-leased userbot.");
          },
          parsePayload: (payload) => skillRuntime!.parseCredential(payload),
        });
        try {
          assertQaGatewayCredentialLeaseQuarantine(credentialLease);
        } catch (error) {
          await credentialLease.release();
          throw error;
        }
        return {
          credential: primaryOnly
            ? {
                ...credentialLease.payload,
                participants: undefined,
                forumGroupId: undefined,
                forumTopicId: undefined,
              }
            : credentialLease.payload,
          credentialLease,
          heartbeat: startQaCredentialLeaseHeartbeat(credentialLease),
        };
      })();
  const privateBot = privateProduction
    ? await resolveTelegramPrivateProductionBot(process.env)
    : undefined;
  const credential: TelegramRuntimeCredential = privateDescriptor
    ? {
        environment: "production",
        forumGroupId: privateDescriptor.forumGroupId,
        forumTopicId: privateDescriptor.forumTopicId,
        groupId: privateDescriptor.forumGroupId,
        participants: undefined,
        sutBotId: privateBot!.id,
        sutToken: privateBot!.token,
        sutUsername: privateBot!.username,
        testerUserId: privateDescriptor.participants[0]!.userId,
      }
    : leasedRuntime!.credential;
  const leaseHealth = {
    assertHealthy: () => leasedRuntime?.heartbeat.throwIfFailed(),
    whenUnhealthy: leasedRuntime?.heartbeat.whenFailed ?? new Promise<Error>(() => {}),
  };
  let leaseReleased = false;
  const releaseCredentialLease = async () => {
    if (leaseReleased || !leasedRuntime) {
      return;
    }
    await releaseQaCredentialLease(leasedRuntime.credentialLease, leasedRuntime.heartbeat);
    leaseReleased = true;
  };
  let stateRoot: string | undefined;
  let apiProxy: Awaited<ReturnType<TelegramUserbotSkillRuntime["startApiProxy"]>> | undefined;
  let userbot: TelegramUserbotDriver | undefined;
  let participants: TelegramRuntimeParticipant[] = [];
  const drivers: TelegramUserbotDriver[] = [];
  const assertTransportHealthy = () => {
    for (const driver of drivers) {
      driver.assertHealthy();
    }
    leasedRuntime?.heartbeat.throwIfFailed();
  };
  const participantRoots: string[] = [];
  let primaryAlias: string | undefined;
  let participantCleanupUncertain = false;
  const closeParticipants = async () => {
    const results = await Promise.allSettled(drivers.map((driver) => driver.close()));
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    participantCleanupUncertain ||= errors.length > 0;
    return errors;
  };
  let observerState = createTelegramQaObserverState(0);
  const accountId = options.sutAccountId?.trim() || "sut";
  const directMessageOnly = options.transportPolicy?.directMessageOnly === true;
  type Route = {
    id: string;
    kind: "channel" | "direct" | "group";
    threadId?: string;
    bound?: true;
  };
  const routes = new Map<string, Route>();
  const routeKey = (observer: number, chatId: number, topic?: number) =>
    `${observer}:${chatId}:${topic ?? ""}`;
  const resetRoutes = () => {
    const initialChatId = Number(directMessageOnly ? credential.sutBotId : credential.groupId);
    routes.clear();
    routes.set(routeKey(0, initialChatId), {
      id: credential.groupId,
      kind: directMessageOnly ? "direct" : "channel",
    });
  };
  const ledger = createTelegramNativeMessageLedger();
  const pendingUpdates = new Set<Promise<void>>();
  let resetting = false;
  let sendsInFlight = 0;
  let deferredReplies: Array<{ update: TelegramUserbotUpdate; observer: number }> = [];
  let localMessageId = 1;

  const publishUpdate = async (update: TelegramUserbotUpdate, observer: number) => {
    if (ledger.isRetired(update, observer)) {
      return;
    }
    const existing = ledger.bus(observer, update.chatId, update.messageId);
    if (update.kind === "edit" && existing) {
      await context.messages.editMessage({
        accountId,
        messageId: existing.id,
        text: update.text,
        timestamp: update.timestamp,
      });
      ledger.edit(existing, update);
      return;
    }
    const route = routes.get(routeKey(observer, update.chatId, update.forumTopicId));
    if (!route) {
      return;
    }
    const outbound = await context.messages.addOutboundMessage({
      accountId,
      to: buildQaTarget({
        chatType: route.kind,
        conversationId: route.id,
        threadId: route.threadId,
      }),
      senderId: String(update.senderId),
      senderName: update.senderUsername,
      text: update.text,
      timestamp: update.timestamp,
      replyToId: update.replyToMessageId
        ? ledger.bus(observer, update.chatId, update.replyToMessageId)?.id
        : undefined,
    });
    ledger.record(
      outbound.id,
      { observer, chatId: update.chatId, messageId: update.messageId },
      update,
    );
  };

  const processUpdate = async (update: TelegramUserbotUpdate, observer: number) => {
    if (resetting) {
      ledger.retire(observer, update.chatId, update.messageId);
      return;
    }
    observerState.relevantUpdateKinds.add(update.kind);
    if (update.senderId !== Number(credential.sutBotId)) {
      if (String(update.senderId) === participants[observer]?.testerUserId) {
        observerState.ownUpdates += 1;
      } else {
        observerState.otherSenderUpdates += 1;
      }
      return;
    }
    if (!routes.has(routeKey(observer, update.chatId, update.forumTopicId))) {
      observerState.offRouteBotUpdates += 1;
      return;
    }
    observerState.matchedCount += 1;
    if (
      sendsInFlight > 0 &&
      update.replyToMessageId &&
      !ledger.bus(observer, update.chatId, update.replyToMessageId)
    ) {
      deferredReplies.push({ update, observer });
      return;
    }
    await publishUpdate(update, observer);
  };
  const observeUpdate = async (update: TelegramUserbotUpdate, observer: number) => {
    const pending = processUpdate(update, observer);
    pendingUpdates.add(pending);
    try {
      await pending;
    } finally {
      pendingUpdates.delete(pending);
    }
  };

  let setupStage = "participant setup";
  try {
    participants = privateProduction
      ? privateDescriptor!.participants.map((participant) => ({
          alias: participant.alias,
          mode: "hitl" as const,
          testerUserId: participant.userId,
        }))
      : [
          {
            alias: "primary",
            credential,
            mode: "userbot",
            testerUserId: credential.testerUserId,
          },
          ...(credential.participants ?? []).map((participant) => ({
            alias: participant.alias,
            credential: { ...credential, ...participant, participants: undefined },
            mode: "userbot" as const,
            testerUserId: participant.testerUserId,
          })),
        ];
    resetRoutes();
    if (!privateProduction) {
      setupStage = "credential restoration";
      stateRoot = skillRuntime!.createStateRoot();
      const restored = skillRuntime!.restoreCredential(
        // SAFETY: The leased credential passed the Telegram test-credential parser above.
        credential as TelegramTestCredential,
        stateRoot,
      );
      setupStage = "proxy startup";
      apiProxy = await skillRuntime!.startApiProxy(leaseHealth);
      setupStage = "stale-update drain";
      await apiProxy.drainUpdates(credential.sutToken);
      setupStage = "userbot startup";
      userbot = await TelegramUserbotDriver.start({
        role: "primary",
        chatId: directMessageOnly ? `@${credential.sutUsername}` : restored.groupId,
        ...(credential.forumGroupId ? { observeChatIds: [credential.forumGroupId] } : {}),
        expectedUserId: credential.testerUserId,
        driverEnv: restored.driverEnv,
        leaseHealth,
        userDriverPath: skillRuntime!.userDriverPath,
        onUpdate: (update) => observeUpdate(update, 0),
      });
      drivers.push(userbot);
      for (const [offset, participant] of participants.slice(1).entries()) {
        if (!participant.credential) {
          continue;
        }
        setupStage = "participant credential restoration";
        const root = skillRuntime!.createStateRoot();
        participantRoots.push(root);
        const restoredParticipant = skillRuntime!.restoreCredential(
          // SAFETY: Userbot participants are derived from the parsed Telegram test credential.
          participant.credential as TelegramTestCredential,
          root,
        );
        setupStage = "participant userbot startup";
        drivers.push(
          await TelegramUserbotDriver.start({
            role: "participant",
            chatId: directMessageOnly ? `@${credential.sutUsername}` : restored.groupId,
            expectedUserId: participant.testerUserId,
            driverEnv: restoredParticipant.driverEnv,
            leaseHealth,
            userDriverPath: skillRuntime!.userDriverPath,
            onUpdate: (update) => observeUpdate(update, offset + 1),
          }),
        );
      }
    }
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    cleanupErrors.push(...(await closeParticipants()));
    try {
      await apiProxy?.close();
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    if (!participantCleanupUncertain) {
      for (const root of participantRoots) {
        fs.rmSync(root, { recursive: true, force: true });
      }
      if (stateRoot) {
        fs.rmSync(stateRoot, { recursive: true, force: true });
      }
    }
    try {
      if (participantCleanupUncertain && leasedRuntime) {
        try {
          await leasedRuntime.credentialLease.heartbeat();
        } finally {
          await leasedRuntime.heartbeat.stop();
        }
      } else {
        await releaseCredentialLease();
      }
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        cleanupErrors,
        `Telegram userbot setup and cleanup failed during ${setupStage}`,
        {
          cause: error,
        },
      );
    }
    throw new Error(`Telegram QA ${setupStage} failed: ${formatErrorMessage(error)}`, {
      cause: error,
    });
  }

  if (!privateProduction && (!userbot || !apiProxy || !stateRoot)) {
    throw new Error("Telegram userbot runtime did not start.");
  }
  const activeApiProxy = apiProxy;
  const diagnosticWrites = () => {
    try {
      return activeApiProxy?.messageWriteStatuses();
    } catch {
      return undefined;
    }
  };
  const diagnosticPolls = () => {
    try {
      return activeApiProxy?.pollingCounts();
    } catch {
      return undefined;
    }
  };
  let pollBaseline = diagnosticPolls();
  const describePolls = () => {
    const baseline = pollBaseline;
    const current = diagnosticPolls();
    if (!baseline || !current) {
      return "unavailable";
    }
    const fields = [];
    for (const [key, start] of Object.entries(baseline)) {
      const end = current[key];
      if (end === undefined || end < start) {
        return "unavailable";
      }
      fields.push(`${key}=${renderTelegramQaDiagnosticCount(end - start)}`);
    }
    return fields.join(", ");
  };
  const activeStateRoot = stateRoot;
  let observerStopped = false;
  let apiProxyClosed = false;
  return {
    id: "telegram",
    label: "Telegram live",
    accountId,
    requiredPluginIds: ["telegram"],
    supportedActions: [],
    assertTransportHealthy,
    describeTransportState: () =>
      `${describeTelegramQaObserverState(observerState, diagnosticWrites())}; proxy getUpdates=[${describePolls()}]`,
    async sendInbound(input) {
      leasedRuntime?.heartbeat.throwIfFailed();
      let observer = participants.findIndex(
        (participant) =>
          participant.alias === input.senderId || participant.testerUserId === input.senderId,
      );
      if (observer < 0) {
        if (participants.length > 1) {
          throw new Error(
            "Telegram QA sender requires primary or a named leased participant alias.",
          );
        }
        primaryAlias ??= input.senderId;
        if (!input.senderId || input.senderId !== primaryAlias) {
          throw new Error(
            "Telegram QA sender requires a named leased participant; labels cannot impersonate another user.",
          );
        }
        observer = 0;
      }
      const participant = participants[observer];
      if (!participant) {
        throw new Error("Telegram QA participant is unavailable.");
      }
      if (directMessageOnly && input.conversation.kind !== "direct") {
        throw new Error("Telegram QA direct-message-only policy rejects group sends.");
      }
      const forumTopicId = input.threadId === undefined ? undefined : Number(input.threadId);
      if (
        forumTopicId !== undefined &&
        (!Number.isSafeInteger(forumTopicId) ||
          forumTopicId <= 0 ||
          input.conversation.kind === "direct")
      ) {
        throw new Error(
          "Telegram QA forum sends require a positive numeric topic and a group conversation.",
        );
      }
      const chatId =
        input.conversation.kind === "direct"
          ? Number(credential.sutBotId)
          : Number(
              forumTopicId ? (credential.forumGroupId ?? credential.groupId) : credential.groupId,
            );
      const routeObserver = input.conversation.kind === "direct" ? observer : 0;
      const routeId = routeKey(routeObserver, chatId, forumTopicId);
      const previous = routes.get(routeId);
      if (
        previous?.bound &&
        (previous.id !== input.conversation.id || previous.kind !== input.conversation.kind)
      ) {
        throw new Error(
          "Telegram QA chat/topic already belongs to another logical conversation; reset transport before reusing it.",
        );
      }
      routes.set(routeId, { ...input.conversation, threadId: input.threadId, bound: true });
      const reply = input.replyToId ? ledger.native(input.replyToId) : undefined;
      if (input.replyToId && (!reply || reply.observer !== observer || reply.chatId !== chatId)) {
        throw new Error(
          "Telegram QA reply requires a message observed by this participant in this chat.",
        );
      }
      const text = renderTelegramQaInboundText(input, credential.sutUsername);
      sendsInFlight += 1;
      try {
        let sent: TelegramUserbotUpdate;
        let messageObserver = observer;
        let appProofReply: string | undefined;
        if (participant.mode === "hitl") {
          const appParticipant = privateDescriptor?.participants[observer];
          if (!privateDescriptor || !appParticipant) {
            throw new Error("Telegram local-app participant is unavailable.");
          }
          if (
            input.conversation.kind === "group" &&
            (forumTopicId !== privateDescriptor.forumTopicId ||
              chatId !== Number(privateDescriptor.forumGroupId))
          ) {
            throw new Error("Telegram local-app forum send targets the wrong private topic.");
          }
          messageObserver = routeObserver;
          const proof = await requestTelegramPrivateAppTurn({
            descriptor: privateDescriptor,
            destination: input.conversation.kind === "direct" ? "bot-dm" : "forum-topic",
            participant: appParticipant,
            text,
          });
          appProofReply = proof.replyText;
          sent = {
            kind: "message",
            chatId,
            ...(forumTopicId === undefined ? {} : { forumTopicId }),
            messageId: localMessageId++,
            senderId: Number(participant.testerUserId),
            timestamp: Date.now(),
            text,
            entities: [],
          };
        } else {
          const driver = drivers[observer];
          if (!driver) {
            throw new Error("Telegram QA participant driver is unavailable.");
          }
          sent = await driver.send({
            text,
            chatId: String(chatId),
            ...(forumTopicId === undefined ? {} : { forumTopicId }),
            replyToMessageId: reply?.messageId,
          });
        }
        if (
          String(sent.senderId) !== participant.testerUserId ||
          sent.chatId !== chatId ||
          (forumTopicId !== undefined && sent.forumTopicId !== forumTopicId)
        ) {
          throw new Error(
            "Telegram send receipt does not match the configured participant and requested chat/topic.",
          );
        }
        const message = await context.messages.addInboundMessage({
          ...input,
          accountId,
          senderId: participant.testerUserId,
        });
        ledger.record(message.id, { observer: messageObserver, chatId, messageId: sent.messageId });
        if (appProofReply !== undefined) {
          await observeUpdate(
            {
              kind: "message",
              chatId,
              ...(forumTopicId === undefined ? {} : { forumTopicId }),
              messageId: localMessageId++,
              replyToMessageId: sent.messageId,
              senderId: Number(credential.sutBotId),
              senderUsername: credential.sutUsername,
              timestamp: Date.now(),
              text: appProofReply,
              entities: [],
            },
            messageObserver,
          );
        }
        const readyReplies = deferredReplies;
        deferredReplies = [];
        for (const entry of readyReplies) {
          await publishUpdate(entry.update, entry.observer);
        }
        return message;
      } finally {
        sendsInFlight -= 1;
      }
    },
    resetTransport: async () => {
      resetting = true;
      try {
        await Promise.all(pendingUpdates);
        ledger.reset();
        resetRoutes();
        primaryAlias = undefined;
        deferredReplies = [];
        observerState = createTelegramQaObserverState(diagnosticWrites()?.length);
        pollBaseline = diagnosticPolls();
      } finally {
        resetting = false;
      }
    },
    async prepareFlow({ config }) {
      if (
        config.requireParticipantIdentityFixture === true &&
        (participants.length < 2 || !credential.forumGroupId || !credential.forumTopicId)
      ) {
        throw new Error(
          "Telegram participant identity proof requires distinct participants, forumGroupId, and forumTopicId.",
        );
      }
      return {
        telegramIdentityFixture: {
          participantAliases: participants.map((participant) => participant.alias),
          forumTopicId: credential.forumTopicId,
        },
        readTelegramBotApiMessageWrites: () => activeApiProxy?.messageWriteStatuses(),
        readTelegramMessages: (replyToId?: string) => {
          assertTransportHealthy();
          return ledger.readUpdates(replyToId);
        },
      };
    },
    createGatewayConfig: () =>
      buildTelegramQaConfig({
        apiRoot: activeApiProxy?.apiRoot,
        additionalTesterUserIds: participants
          .slice(1)
          .map((participant) => participant.testerUserId),
        forumGroupId: credential.forumGroupId,
        groupId: credential.groupId,
        sutToken: credential.sutToken,
        testerUserId: credential.testerUserId,
        sutAccountId: accountId,
      }),
    waitReady: async ({ gateway, timeoutMs, pollIntervalMs }) =>
      await waitForTelegramChannelRunning(gateway, accountId, {
        timeoutMs,
        pollMs: pollIntervalMs,
      }),
    buildAgentDelivery: ({ target, threadId }) => {
      const parsed = parseQaTarget(target);
      const topic = threadId ?? parsed?.threadId;
      const to =
        parsed?.chatType === "direct" || directMessageOnly
          ? credential.testerUserId
          : topic
            ? (credential.forumGroupId ?? credential.groupId)
            : credential.groupId;
      return {
        channel: "telegram",
        to,
        replyChannel: "telegram",
        replyTo: to,
        ...(topic ? { threadId: topic } : {}),
      };
    },
    async handleAction() {
      throw new Error("Telegram live QA adapter does not implement transport actions");
    },
    createReportNotes: () => [
      privateProduction
        ? "Runs through two operator-local Telegram.app participants; private UI attestations back the native send and reply observations."
        : "Runs through the Telegram Test Server userbot adapter.",
    ],
    async cleanup() {
      if (observerStopped) {
        return;
      }
      observerStopped = true;
      const errors: unknown[] = [];
      errors.push(...(await closeParticipants()));
      if (errors.length) {
        throw new AggregateError(
          errors,
          "Telegram participant cleanup is unconfirmed; retained private state and lease.",
        );
      }
      for (const root of [...(activeStateRoot ? [activeStateRoot] : []), ...participantRoots]) {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    async cleanupAfterGatewayStop() {
      const cleanupErrors: unknown[] = [];
      if (!apiProxyClosed && activeApiProxy) {
        try {
          await activeApiProxy.close();
          apiProxyClosed = true;
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (
        leasedRuntime &&
        (participantCleanupUncertain || (await shouldRetainQaGatewayCredentialLease()))
      ) {
        try {
          await leasedRuntime.credentialLease.heartbeat();
        } catch (error) {
          cleanupErrors.push(error);
        }
        try {
          await leasedRuntime.heartbeat.stop();
        } catch (error) {
          cleanupErrors.push(error);
        }
        throw new Error(
          "retained Telegram credential lease for two hours because participant or isolated SUT quiescence was not proven",
          cleanupErrors.length > 0 ? { cause: new AggregateError(cleanupErrors) } : undefined,
        );
      }
      try {
        await releaseCredentialLease();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (cleanupErrors.length === 1) {
        throw cleanupErrors[0];
      }
      if (cleanupErrors.length > 1) {
        throw new AggregateError(cleanupErrors, "Telegram userbot cleanup failed");
      }
    },
  };
}

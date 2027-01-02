import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { loadSessionEntryReadOnly } from "../../config/sessions/session-accessor.js";
import { isPostgresWriterOperation } from "../../infra/database-engine/writer-operation.js";
import {
  unregisterSessionBindingAdapter,
  type ConversationRef,
  type SessionBindingAdapter,
  type SessionBindingRecord,
} from "../../infra/outbound/session-binding-service.js";
import * as mediaReference from "../../media/media-reference.js";
import { cleanOldMedia } from "../../media/store.js";
import {
  buildChannelInboundEventContext,
  type BuildChannelInboundEventContextParams,
} from "../../plugin-sdk/channel-inbound.js";
import { resolveNativeCommandSessionTargets } from "../../plugin-sdk/command-auth-native.js";
import {
  getSessionBindingService,
  inspectRuntimeConversationBindingRoute,
  resolveRuntimeConversationBindingRouteAsync,
  type RuntimeConversationBindingRouteResult,
} from "../../plugin-sdk/conversation-binding-runtime.js";
import {
  createReplyDispatcher,
  dispatchInboundMessage,
  type ReplyPayload,
} from "../../plugin-sdk/reply-runtime.js";
import { registerSessionBindingAdapter } from "../../plugin-sdk/session-binding-runtime.js";
import {
  abortSessionControllerInput,
  getExistingSessionControllerMailbox,
} from "../../sessions/session-controller.mailbox.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { dispatchReplyFromConfig } from "./dispatch-from-config.js";
import { createReplyAgentDefaults } from "./get-reply-config.test-support.js";
import { withFullRuntimeReplyConfig } from "./get-reply-fast-path.js";
import { getReplyFromConfig } from "./get-reply.js";
import { finalizeInboundContext } from "./inbound-context.js";
import { claimInboundDedupe, resetInboundDedupe } from "./inbound-dedupe.js";

const observed = vi.hoisted(() => ({ events: [] as string[] }));
vi.mock("../../agents/embedded-agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/embedded-agent.js")>()),
  runEmbeddedAgent: vi.fn(async ({ agentId }: { agentId?: string }) => {
    observed.events.push(`backend:${agentId}`);
    return { payloads: [{ text: `${agentId} prepared` }], meta: { durationMs: 1 } };
  }),
}));

let state: OpenClawTestState;
let cfg: ReturnType<typeof withFullRuntimeReplyConfig>;
const adapters: SessionBindingAdapter[] = [];
const channel = { channel: "webchat", accountId: "default" };
const conversation: ConversationRef = {
  ...channel,
  conversationId: "room",
};
const baseRoute = {
  agentId: "main",
  ...channel,
  sessionKey: "global",
  mainSessionKey: "agent:main:main",
  lastRoutePolicy: "session" as const,
  matchedBy: "default" as const,
};
beforeEach(async () => {
  state = await createOpenClawTestState({ label: "reply-owner", env: { OPENCLAW_TEST_FAST: "0" } });
  cfg = withFullRuntimeReplyConfig({
    agents: {
      ownership: "explicit",
      entries: {
        main: { workspace: state.path("main-workspace") },
        work: { workspace: state.path("work-workspace") },
      },
      defaults: createReplyAgentDefaults(state.workspaceDir),
    },
    plugins: { enabled: false },
    session: { scope: "global" },
  });
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
});
afterEach(async () => {
  for (const adapter of adapters.splice(0).toReversed()) {
    unregisterSessionBindingAdapter({ ...channel, adapter });
  }
  await state?.cleanup();
  clearRuntimeConfigSnapshot();
  resetInboundDedupe();
  observed.events.length = 0;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function registerAdapter(
  lookup: (ref: ConversationRef) => SessionBindingRecord | null,
  overrides: Partial<SessionBindingAdapter> = {},
) {
  const adapter: SessionBindingAdapter = {
    ...channel,
    listBySession: () => {
      const binding = lookup(conversation);
      return binding ? [binding] : [];
    },
    inspectByConversation: lookup,
    resolveByConversation: lookup,
    inspectByConversationAsync: async (ref) => lookup(ref),
    resolveByConversationAsync: async (ref) => lookup(ref),
    touchAsync: async () => {},
    ...overrides,
  };
  adapters.push(adapter);
  registerSessionBindingAdapter(adapter);
  return adapter;
}

function makeContext(
  route: BuildChannelInboundEventContextParams["route"],
  native?: boolean,
  target?: string,
) {
  return buildChannelInboundEventContext({
    ...channel,
    messageId: String(native ?? "binding"),
    from: "synthetic-user",
    sender: { id: "synthetic-user" },
    conversation: { kind: "direct", id: "room" },
    route,
    reply: { to: "room" },
    message: { rawBody: native ? "/help" : "hello" },
    access: { commands: { authorized: true } },
    command: native ? { kind: "native", name: "help", body: "/help", authorized: true } : undefined,
    extra: { CommandAuthorized: true, CommandTargetSessionKey: target },
  });
}

async function invoke(
  entrypoint: "getReply" | "dispatch" | "inbound",
  ctx: Parameters<typeof dispatchReplyFromConfig>[0]["ctx"],
  replyOptions?: Parameters<typeof getReplyFromConfig>[1],
) {
  if (entrypoint === "getReply") {
    const reply = await getReplyFromConfig(ctx, replyOptions, cfg);
    return Array.isArray(reply) ? reply : reply ? [reply] : [];
  }
  const replies: ReplyPayload[] = [];
  const dispatcher = createReplyDispatcher({
    deliver: async (payload) => {
      observed.events.push("delivered");
      replies.push(payload);
    },
  });
  try {
    const dispatch = entrypoint === "inbound" ? dispatchInboundMessage : dispatchReplyFromConfig;
    await dispatch({ ctx, cfg, dispatcher, replyOptions });
    return replies;
  } finally {
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
  }
}

it.each([
  ["getReply", "earlier-child-change-during-later-base-read"],
  ["getReply", "derived-none-to-global"],
  ["dispatch", "metadata-during-touch"],
] as const)("preserves ownership through %s after %s", async (entrypoint, scenario) => {
  const childChange = scenario === "earlier-child-change-during-later-base-read";
  const duringTouch = scenario === "metadata-during-touch";
  const childRequest = { ...conversation, conversationId: "child", parentConversationId: "room" };
  const binding: SessionBindingRecord = {
    bindingId: "new-global",
    targetSessionKey: "global",
    targetKind: "session",
    status: "active",
    boundAt: 1,
    conversation,
    metadata: { agentId: "work" },
  };
  const bindings = new Map<string, SessionBindingRecord>();
  if (duringTouch || childChange) {
    bindings.set("room", {
      ...binding,
      bindingId: childChange ? "existing-base" : binding.bindingId,
      metadata: { agentId: "main" },
    });
  }
  const lookup = (ref: ConversationRef) =>
    bindings.get(childChange ? ref.conversationId : "room") ?? null;
  const entered = createDeferred();
  const release = createDeferred();
  let pending = false;
  const pause = () => {
    pending = false;
    entered.resolve();
    return release.promise;
  };
  const read = async (ref: ConversationRef) => {
    if (pending && entrypoint === "getReply" && !isPostgresWriterOperation()) {
      throw new Error("standby unavailable during route admission");
    }
    if (pending && !duringTouch && (!childChange || ref.conversationId === "room")) {
      await pause();
    }
    return lookup(ref);
  };
  registerAdapter(lookup, {
    resolveByConversationAsync: read,
    inspectByConversationAsync: read,
    touchAsync: async () => {
      if (pending && duringTouch) {
        await pause();
      }
    },
    ...(childChange
      ? {
          bind: async (params: Parameters<NonNullable<SessionBindingAdapter["bind"]>>[0]) => {
            const childBinding = {
              ...binding,
              targetSessionKey: params.targetSessionKey,
              targetKind: params.targetKind,
              conversation: params.conversation,
              metadata: params.metadata,
            };
            bindings.set("child", childBinding);
            return childBinding;
          },
        }
      : {}),
  });
  const buildContext = async () => {
    let route: RuntimeConversationBindingRouteResult["route"];
    if (childChange) {
      const child = await resolveRuntimeConversationBindingRouteAsync({
        route: baseRoute,
        conversation: childRequest,
      });
      route = child.bindingRecord
        ? child.route
        : (await resolveRuntimeConversationBindingRouteAsync({ route: child.route, conversation }))
            .route;
    } else {
      route = inspectRuntimeConversationBindingRoute({
        route: baseRoute,
        inspection: await getSessionBindingService().inspectByConversationAsync(conversation),
      }).route;
    }
    return makeContext({
      ...route,
      routeSessionKey: route.sessionKey,
      ...(scenario === "derived-none-to-global"
        ? { dispatchSessionKey: `agent:${route.agentId}:webchat:direct:room:thread:42` }
        : {}),
    });
  };
  const options = {
    turnAdoptionLifecycle: {
      onAdopted: async () => void observed.events.push("adopted"),
      onAbandoned: () => void observed.events.push("abandoned"),
    },
  };
  let ctx = await buildContext();
  pending = true;
  const settled = invoke(entrypoint, ctx, options).then(
    () => undefined,
    (error: unknown) => error,
  );
  await Promise.race([entered.promise, settled]);
  if (childChange) {
    await getSessionBindingService().bind({
      targetSessionKey: "global",
      targetKind: "session",
      conversation: childRequest,
      placement: "current",
      metadata: { agentId: "work" },
    });
  } else {
    bindings.set("room", binding);
  }
  release.resolve();
  expect(await settled, `reply events: ${observed.events.join(", ")}`).toMatchObject({
    code: "SESSION_WORK_START_CHANGED",
  });
  expect(runEmbeddedAgent).not.toHaveBeenCalled();
  expect(observed.events).not.toContain("adopted");
  expect(observed.events).not.toContain("delivered");
  expect(
    ["main", "work"].map((agentId) => loadSessionEntryReadOnly({ agentId, sessionKey: "global" })),
  ).toEqual([undefined, undefined]);
  if (childChange) {
    expect(existsSync(state.path("main-workspace"))).toBe(false);
  }
  if (entrypoint === "dispatch") {
    const claim = claimInboundDedupe(ctx);
    expect(claim.status).toBe("claimed");
    claim.release?.();
  }
  ctx = await buildContext();
  await invoke(entrypoint, ctx, options);
  expect(runEmbeddedAgent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      agentId: "work",
      sessionKey: ctx.SessionKey,
      workspaceDir: state.path("work-workspace"),
    }),
  );
  expect(observed.events.filter((event) => event === "adopted")).toHaveLength(1);
  expect(loadSessionEntryReadOnly({ agentId: "work", sessionKey: ctx.SessionKey })).toBeDefined();
  if (entrypoint === "dispatch") {
    expect(observed.events.filter((event) => event === "delivered")).toHaveLength(1);
    expect(claimInboundDedupe(ctx).status).toBe("duplicate");
  }
});

it("honors a public SDK native target with unavailable source facts", async () => {
  registerAdapter(() => null, {
    inspectByConversationAsync: async () => {
      registerAdapter(() => null);
      return null;
    },
  });
  const inspection = await getSessionBindingService().inspectByConversationAsync(conversation);
  expect(inspection.status).toBe("unavailable");
  const resolved = inspectRuntimeConversationBindingRoute({
    route: { ...baseRoute, sessionKey: "agent:main:source" },
    inspection,
  });
  const targets = resolveNativeCommandSessionTargets({
    agentId: resolved.route.agentId,
    sessionPrefix: "webchat:slash",
    userId: "synthetic-user",
    targetSessionKey: "agent:work:explicit-command",
  });
  const route = {
    ...resolved.route,
    routeSessionKey: resolved.route.sessionKey,
    dispatchSessionKey: targets.sessionKey,
  };
  const commandContext = makeContext(route, true, targets.commandTargetSessionKey);
  const ordinaryContext = makeContext(route, false, targets.commandTargetSessionKey);
  expect(commandContext).toMatchObject({
    AgentId: "main",
    SessionKey: targets.sessionKey,
    CommandTargetSessionKey: "agent:work:explicit-command",
    CommandSource: "native",
  });
  await expect(invoke("inbound", ordinaryContext)).rejects.toMatchObject({
    code: "SESSION_WORK_START_CHANGED",
  });
  expect(observed.events).not.toContain("delivered");
  expect(runEmbeddedAgent).not.toHaveBeenCalled();
  expect(await invoke("inbound", commandContext)).toEqual([
    expect.objectContaining({ text: expect.stringContaining("ℹ️ Help") }),
  ]);
  expect(runEmbeddedAgent).not.toHaveBeenCalled();
  expect(
    loadSessionEntryReadOnly({ agentId: "work", sessionKey: targets.commandTargetSessionKey }),
  ).toBeDefined();
  expect(
    loadSessionEntryReadOnly({ agentId: "main", sessionKey: "agent:main:replacement" }),
  ).toBeUndefined();
});

it.each([
  { agentId: "work", sessionKey: undefined, target: undefined },
  { agentId: "work", sessionKey: "global", target: undefined },
  { agentId: "main", sessionKey: "agent:main:source", target: "agent:work:target" },
])("stages a work attachment from $sessionKey/$target", async ({ agentId, sessionKey, target }) => {
  const file = state.statePath("media", "inbound", "owner.zip");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const bytes = "PK\u0003\u0004mimetypeapplication/epub+zipcontent.opf";
  await fs.writeFile(file, bytes);
  const ctx = finalizeInboundContext({
    AgentId: agentId,
    From: "synthetic-user",
    SessionKey: sessionKey,
    CommandTargetSessionKey: target,
    CommandSource: target ? "native" : undefined,
    Body: "read this attachment",
    BodyForAgent: "read this attachment",
    Provider: "webchat",
    Surface: "webchat",
    ChatType: "direct",
    CommandAuthorized: true,
    media: [{ path: file, contentType: "application/zip" }],
  });
  const sweep = () => cleanOldMedia(3_600_000, { recursive: true, pruneEmptyDirs: true });
  vi.mocked(runEmbeddedAgent).mockImplementationOnce(async ({ agentId: selectedAgent }) => {
    const staged = expectDefined(ctx.media?.[0]?.path, "active attachment");
    await fs.utimes(staged, 1, 1);
    await sweep();
    return { payloads: [{ text: `${selectedAgent} prepared` }], meta: { durationMs: 1 } };
  });
  expect(await invoke("getReply", ctx)).toEqual([
    expect.objectContaining({ text: "work prepared" }),
  ]);
  expect(runEmbeddedAgent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      agentId: "work",
      sessionKey: target ?? sessionKey ?? "global",
      workspaceDir: state.path("work-workspace"),
    }),
  );
  const root = expectDefined(ctx.media?.[0]?.workspaceDir, "staging directory");
  expect(path.dirname(root)).toBe(state.statePath("media"));
  expect(ctx.media?.[0]?.staged).toBe(true);
  expect(await fs.readFile(expectDefined(ctx.media?.[0]?.path, "staged attachment"), "utf8")).toBe(
    bytes,
  );
  await sweep();
  await expect(
    fs.stat(expectDefined(ctx.media?.[0]?.path, "expired attachment")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains an upload while a derived session waits behind a busy turn", async () => {
  const entered = createDeferred();
  const release = createDeferred();
  const finished = createDeferred();
  const file = state.statePath("media", "inbound", "queued.txt");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "queued bytes");
  const context = (body: string) =>
    finalizeInboundContext({
      AgentId: "work",
      From: "synthetic-user",
      Body: body,
      BodyForAgent: body,
      Provider: "webchat",
      Surface: "webchat",
      ChatType: "direct",
      CommandAuthorized: true,
    });
  const queued = context("read the queued file");
  queued.media = [{ path: file, contentType: "text/plain" }];
  const sweep = () => cleanOldMedia(3_600_000, { recursive: true, pruneEmptyDirs: true });
  const reply = { payloads: [{ text: "done" }], meta: { durationMs: 1 } };
  let readDuringTurn: string | undefined;
  vi.mocked(runEmbeddedAgent)
    .mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return reply;
    })
    .mockImplementationOnce(async () => {
      await sweep();
      readDuringTurn = await fs.readFile(
        expectDefined(queued.media?.[0]?.path, "queued file"),
        "utf8",
      );
      return reply;
    });
  const active = invoke("getReply", context("first"));
  await Promise.race([active, entered.promise]);
  let staged: string;
  try {
    await invoke("getReply", queued, {
      queueModeOverride: "followup",
      turnAdoptionLifecycle: {
        onAdopted: () => {},
        onSettled: () => finished.resolve(),
      },
    });
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(1);
    staged = expectDefined(queued.media?.[0]?.path, "staged path");
    expect(staged).not.toBe(file);
    await fs.utimes(staged, 1, 1);
    await sweep();
  } finally {
    release.resolve();
    await active;
  }
  await finished.promise;
  expect(readDuringTurn).toBe("queued bytes");
  await sweep();
  await expect(fs.stat(staged)).rejects.toMatchObject({ code: "ENOENT" });
});

it("stops staging when a derived session input is cancelled", async () => {
  const file = state.statePath("media", "inbound", "cancelled.txt");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "cancelled");
  const ctx = finalizeInboundContext({
    AgentId: "work",
    From: "synthetic-user",
    Body: "read this file",
    Provider: "webchat",
    ChatType: "direct",
    CommandAuthorized: true,
    media: [{ path: file, contentType: "text/plain" }],
  });
  const before = await fs.readdir(state.statePath("media"));
  const reason = new Error("cancelled while staging");
  const resolve = mediaReference.resolveInboundMediaReference;
  let cancelled = false;
  vi.spyOn(mediaReference, "resolveInboundMediaReference").mockImplementation(async (candidate) => {
    const input = getExistingSessionControllerMailbox("global")?.entries[0];
    if (candidate === file && input && !cancelled) {
      cancelled = abortSessionControllerInput(input, reason);
    }
    return resolve(candidate);
  });
  const outcome = await invoke("getReply", ctx).catch((error: unknown) => error);
  expect(cancelled).toBe(true);
  expect(ctx.media?.[0]?.path).toBe(file);
  expect(runEmbeddedAgent).not.toHaveBeenCalled();
  expect(outcome).toBe(reason);
  expect(await fs.readdir(state.statePath("media"))).toEqual(before);
});

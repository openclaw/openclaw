import { isDeepStrictEqual } from "node:util";
import type { AllMiddlewareArgs } from "@slack/bolt";
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-binding-runtime";
import {
  parseAgentSessionKey,
  parseThreadSessionSuffix,
  resolveAgentIdFromSessionKey,
} from "openclaw/plugin-sdk/routing";
import { normalizeSessionKeyForComparison } from "openclaw/plugin-sdk/session-key-runtime";
import {
  dispatchSlackPluginInteractiveHandler,
  type SlackInteractiveHandlerResult,
} from "../../interactive-dispatch.js";
import { parseSlackModalPrivateMetadata } from "../../modal-metadata.js";
import { parseSlackTarget } from "../../target-parsing.js";
import type { SlackMessageEvent } from "../../types.js";
import { authorizeSlackSystemEventSender } from "../auth.js";
import { parseSlackChannelType } from "../channel-type.js";
import type { SlackMonitorContext } from "../context.js";
import { resolveSlackInteractionEventScope } from "../event-scope.js";
import { resolveSlackSenderAuthentication } from "../ingress.js";
import { readSlackThreadBinding, type SlackThreadBinding } from "../system-event-session.js";
import {
  enqueueSlackInteractionEvent,
  resolveSlackInteractionDestination,
  type SlackInteractionCapture,
} from "./interaction-event.js";
import { summarizeSlackViewState } from "./modal-input-summary.js";

type SlackModalBody = {
  user?: { id?: string };
  trigger_id?: string;
  view?: {
    id?: string;
    callback_id?: string;
    private_metadata?: string;
    root_view_id?: string;
    previous_view_id?: string;
    external_id?: string;
    hash?: string;
    state?: { values?: unknown };
  };
  is_cleared?: boolean;
};

type SlackModalInteractionKind = "view_submission" | "view_closed";
type SlackModalEventHandlerArgs = { ack: () => Promise<void>; body: unknown } & Pick<
  AllMiddlewareArgs,
  "context" | "client"
>;

const OPENCLAW_MODAL_CALLBACK_PREFIX = "openclaw:";

function resolveSlackModalSession(sessionKey: string, teamId: string) {
  const { baseSessionKey, threadId } = parseThreadSessionSuffix(sessionKey);
  const route = parseAgentSessionKey(baseSessionKey)?.rest;
  if (!threadId && route && /^fork:[^:]+$/.test(route)) {
    return { isFork: true };
  }
  const peer = route && /^(?:subagent:)?slack:(?:channel|group):(.+)$/i.exec(route)?.[1];
  if (!peer) {
    return { threadId };
  }
  try {
    const target = parseSlackTarget(peer);
    if (
      target?.kind !== "channel" ||
      !/^[CG][A-Z0-9]+$/i.test(target.id) ||
      (target.teamId && target.teamId.toUpperCase() !== teamId)
    ) {
      return null;
    }
    return {
      channelId: target.id.toUpperCase(),
      threadId,
      workspaceKey: normalizeSessionKeyForComparison(sessionKey).replace(
        `:${peer}`,
        `:${target.id.toLowerCase()}`,
      ),
    };
  } catch {
    return null;
  }
}

async function resolveSlackModalThread(
  accountId: string,
  keys: ReadonlySet<string>,
  room?: string,
) {
  const service = getSessionBindingService();
  const lists = await Promise.all(Array.from(keys, (key) => service.listBySessionAsync(key))).catch(
    () => [],
  );
  let match: SlackThreadBinding | undefined;
  for (const binding of lists.flat()) {
    if (!keys.has(normalizeSessionKeyForComparison(binding.targetSessionKey))) {
      continue;
    }
    const thread = readSlackThreadBinding(binding, accountId);
    if (!thread) {
      continue;
    }
    if ((room && thread.channelId !== room) || (match && !isDeepStrictEqual(match, thread))) {
      return undefined;
    }
    match = thread;
  }
  return match;
}

function resolveSlackPluginSystemEventPayload(
  result: SlackInteractiveHandlerResult,
): Record<string, unknown> | undefined {
  const systemEvent = result?.systemEvent;
  if (!systemEvent) {
    return undefined;
  }
  const output = {
    ...(systemEvent.summary?.trim() ? { summary: systemEvent.summary } : {}),
    ...(systemEvent.reference?.trim() ? { reference: systemEvent.reference } : {}),
    ...(systemEvent.data ? { data: systemEvent.data } : {}),
  };
  return Object.keys(output).length > 0 ? output : undefined;
}

export function registerModalLifecycleHandler(params: {
  ctx: SlackMonitorContext;
  captureRoute: SlackInteractionCapture;
  canUseRoomFallback: (bindingPluginId: string) => boolean | undefined;
  trackEvent?: () => void;
  interactionType: SlackModalInteractionKind;
}) {
  params.ctx.app.view(
    { callback_id: /.*/, type: params.interactionType },
    async (args: SlackModalEventHandlerArgs) => {
      const { ack, body } = args;
      const typedBody = body as SlackModalBody;
      const metadata = parseSlackModalPrivateMetadata(typedBody.view?.private_metadata);
      if (
        !typedBody.view?.callback_id?.startsWith(OPENCLAW_MODAL_CALLBACK_PREFIX) &&
        !metadata.pluginInteractiveData
      ) {
        return;
      }
      await ack();
      const eventScope = resolveSlackInteractionEventScope(
        params.ctx,
        args,
        params.interactionType,
      );
      if (eventScope === null) {
        return;
      }
      params.trackEvent?.();
      const runtimeCtx = await params.ctx.readRuntimeContext();
      const teamId = args.context.teamId;
      const interactionType = params.interactionType;
      const callbackId = typedBody.view?.callback_id ?? "unknown";
      const userId = typedBody.user?.id ?? "unknown";
      const viewId = typedBody.view?.id;
      const session = metadata.sessionKey
        ? resolveSlackModalSession(metadata.sessionKey, eventScope?.teamId ?? runtimeCtx.teamId)
        : undefined;
      if (
        session === null ||
        (session?.channelId &&
          ((metadata.channelId && metadata.channelId.toUpperCase() !== session.channelId) ||
            parseSlackChannelType(metadata.channelType) === "im"))
      ) {
        runtimeCtx.runtime.log?.("slack:interaction drop modal reason=invalid-session-room");
        return;
      }
      let channelId = metadata.channelId ?? session?.channelId;
      let threadTs = session?.threadId;
      const inputs = summarizeSlackViewState(typedBody.view?.state?.values);
      const stateValues = typedBody.view?.state?.values;
      const payload = {
        actionId: `view:${callbackId}`,
        callbackId,
        viewId,
        userId,
        teamId,
        rootViewId: typedBody.view?.root_view_id,
        previousViewId: typedBody.view?.previous_view_id,
        externalId: typedBody.view?.external_id,
        viewHash: typedBody.view?.hash,
        isStackedView: Boolean(typedBody.view?.previous_view_id),
        privateMetadata: typedBody.view?.private_metadata,
        inputs,
      };
      const pluginInteractiveData =
        metadata.pluginInteractiveData ||
        (callbackId.startsWith(OPENCLAW_MODAL_CALLBACK_PREFIX)
          ? callbackId.slice(OPENCLAW_MODAL_CALLBACK_PREFIX.length).trim() || undefined
          : undefined);
      const isViewClosed = interactionType === "view_closed";
      const isCleared = typedBody.is_cleared === true;
      const eventPayload = {
        interactionType,
        ...payload,
        ...(isViewClosed ? { isCleared } : {}),
      };

      if (isViewClosed) {
        runtimeCtx.runtime.log?.(
          `slack:interaction view_closed callback=${callbackId} user=${userId} cleared=${isCleared}`,
        );
      } else {
        runtimeCtx.runtime.log?.(
          `slack:interaction view_submission callback=${callbackId} user=${userId} inputs=${payload.inputs.length}`,
        );
      }

      const dispatchPlugin = async (
        isAuthorizedSender: boolean,
        channelType?: NonNullable<SlackMessageEvent["channel_type"]>,
      ) => {
        try {
          if (!pluginInteractiveData) {
            return undefined;
          }
          if (!runtimeCtx.isRuntimePolicyCurrent()) {
            return undefined;
          }

          const interactionId = [
            interactionType,
            payload.callbackId,
            payload.viewId,
            payload.userId,
          ]
            .filter(Boolean)
            .join(":");
          const result = await dispatchSlackPluginInteractiveHandler({
            data: pluginInteractiveData,
            interactionId,
            teamId: eventScope?.teamId,
            channelType,
            ctx: {
              accountId: runtimeCtx.accountId,
              interactionId,
              conversationId: (isAuthorizedSender ? channelId : metadata.channelId) ?? "",
              parentConversationId: undefined,
              threadId: isAuthorizedSender ? threadTs : undefined,
              senderId: payload.userId,
              senderUsername: undefined,
              auth: { isAuthorizedSender },
              interaction: {
                kind: interactionType,
                callbackId: payload.callbackId,
                viewId: payload.viewId,
                rootViewId: payload.rootViewId,
                previousViewId: payload.previousViewId,
                externalId: payload.externalId,
                isStackedView: payload.isStackedView,
                isCleared: isViewClosed ? typedBody.is_cleared === true : undefined,
                inputs: payload.inputs,
                stateValues,
                triggerId: typedBody.trigger_id,
              },
            },
            respond: {
              acknowledge: async () => {},
              reply: async () => {},
              followUp: async () => {},
              editMessage: async () => {},
            },
          });
          return {
            ...result,
            namespace: result.matched ? pluginInteractiveData.split(":", 1)[0] : undefined,
            systemEvent: result.matched
              ? resolveSlackPluginSystemEventPayload(result.result)
              : undefined,
          };
        } catch (error) {
          runtimeCtx.runtime.log?.(
            `slack:interaction modal plugin dispatch failed callback=${callbackId} error=${error instanceof Error ? error.message : String(error)}`,
          );
          return undefined;
        }
      };

      if (!metadata.userId) {
        if (pluginInteractiveData) {
          await dispatchPlugin(false);
        }
        runtimeCtx.runtime.log?.(
          `slack:interaction drop modal callback=${callbackId} user=${userId} reason=missing-expected-user`,
        );
        return;
      }

      const keys = new Set<string>();
      if (metadata.sessionKey) {
        keys.add(metadata.sessionKey);
        keys.add(normalizeSessionKeyForComparison(metadata.sessionKey));
        if (!eventScope && session?.workspaceKey) {
          keys.add(session.workspaceKey);
        }
      }
      let boundThread: SlackThreadBinding | undefined;
      if (session?.isFork) {
        if (eventScope || userId !== metadata.userId) {
          return;
        }
        boundThread = await resolveSlackModalThread(runtimeCtx.accountId, keys, channelId);
        if (!boundThread) {
          return;
        }
        channelId = boundThread.channelId;
        threadTs = boundThread.threadId;
      }
      const senderAuthentication = resolveSlackSenderAuthentication(args.context);
      const auth = await authorizeSlackSystemEventSender({
        ctx: runtimeCtx,
        senderAuthentication,
        eventScope,
        senderId: userId,
        channelId,
        channelType: channelId ? metadata.channelType : "im",
        expectedSenderId: metadata.userId,
        interactiveEvent: true,
      });
      if (!auth.allowed) {
        runtimeCtx.runtime.log?.(
          `slack:interaction drop modal callback=${callbackId} user=${userId} reason=${auth.reason ?? "unauthorized"}`,
        );
        return;
      }

      const isRoom = auth.channelType === "channel" || auth.channelType === "group";
      if (session?.isFork && !isRoom) {
        return;
      }
      const resolveTarget = () =>
        resolveSlackInteractionDestination(
          runtimeCtx,
          auth,
          {
            channelId,
            senderId: userId,
            threadTs,
            eventScope,
            interaction: metadata.sessionKey ? "revalidate" : "capture",
          },
          boundThread,
        );
      let target = await resolveTarget();
      if (metadata.sessionKey) {
        const agentId = resolveAgentIdFromSessionKey(metadata.sessionKey);
        const room = !eventScope && isRoom && !threadTs ? channelId : undefined;
        const matches = () => {
          if (!target) {
            return undefined;
          }
          if (
            target === "unassigned" ||
            target.agentId !== agentId ||
            !keys.has(normalizeSessionKeyForComparison(target.sessionKey))
          ) {
            return false;
          }
          return room && target.bindingPluginId
            ? params.canUseRoomFallback(target.bindingPluginId)
            : true;
        };
        const matched = matches();
        if (matched === undefined) {
          return;
        }
        if (!matched) {
          if (!room) {
            return;
          }
          boundThread = await resolveSlackModalThread(runtimeCtx.accountId, keys, room);
          if (!boundThread) {
            return;
          }
          threadTs = boundThread.threadId;
          target = await resolveTarget();
          if (!matches()) {
            return;
          }
        }
      }
      if (!runtimeCtx.isRuntimePolicyCurrent()) {
        return;
      }
      const directTarget =
        !channelId &&
        (eventScope !== undefined ||
          (metadata.sessionKey !== undefined && metadata.channelType === "im"));
      const route = await params.captureRoute(target, {
        ctx: runtimeCtx,
        eventScope,
        senderId: userId,
        senderAuthentication,
        channelId,
        threadTs,
        sessionOnly: !metadata.channelId && !directTarget,
      });
      if (!runtimeCtx.isRuntimePolicyCurrent()) {
        return;
      }
      const pluginDispatch = await dispatchPlugin(auth.allowed, auth.channelType);

      const pluginEventFields =
        pluginDispatch?.matched === true
          ? {
              pluginHandled: pluginDispatch.handled,
              pluginNamespace: pluginDispatch.namespace,
              pluginDuplicate: pluginDispatch.duplicate || undefined,
              pluginSystemEvent: pluginDispatch.systemEvent,
            }
          : {};

      if (!route || !runtimeCtx.isRuntimePolicyCurrent()) {
        return;
      }
      await enqueueSlackInteractionEvent(
        {
          ...eventPayload,
          routedChannelId: channelId,
          routedChannelType: auth.channelType,
          threadTs,
          ...pluginEventFields,
        },
        route,
        [
          isViewClosed ? "slack:interaction:view-closed" : "slack:interaction:view",
          teamId,
          callbackId,
          viewId,
          userId,
        ]
          .filter(Boolean)
          .join(":"),
        runtimeCtx.runtime.log,
      );
    },
  );
}

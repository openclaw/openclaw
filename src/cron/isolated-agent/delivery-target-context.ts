import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { resolveSessionThreadInfo } from "../../channels/plugins/session-conversation.js";
import { extractDeliveryInfoBatch } from "../../config/sessions/delivery-info.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntriesFromStoreInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { foldedSessionKeyAliasCandidates } from "../../config/sessions/store-entry.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSessionDeliveryTarget } from "../../infra/outbound/targets-session.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import {
  hasDeliveryTargetFields,
  normalizeSessionDeliveryState,
} from "../../utils/delivery-context.shared.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import type { CronEditSessionRoute } from "../delivery-recipient-edit.js";
import { resolveCronAgentSessionKey } from "./session-key.js";

export type CronDeliveryContextRequest = {
  agentId: string;
  sessionKey?: string;
  boundConversationKey?: string;
};

export type CronDeliveryTargetContext = {
  mainSessionKey: string;
  rawSessionKey?: string;
  threadSessionKey?: string;
  main?: SessionEntry;
  usedSharedMainFallback: boolean;
  boundThreadRoute?: { id: string; fromParent: boolean };
};

export function selectCronDeliverySessionEntry(
  context: CronDeliveryTargetContext,
  hasConversationCompletion: boolean,
) {
  // A missing creating conversation cannot inherit another conversation's shared route.
  return hasConversationCompletion && context.usedSharedMainFallback ? undefined : context.main;
}

export async function readCronRememberedDeliveryChannel(
  cfg: OpenClawConfig,
  scope: CronEditSessionRoute,
) {
  const [context] = await readCronDeliveryTargetContexts(cfg, [scope]);
  if (!context) {
    throw new Error("Missing cron delivery session context");
  }
  if (!context.ok) {
    throw context.error;
  }
  const entry = selectCronDeliverySessionEntry(context.value, scope.hasConversationCompletion);
  return resolveSessionDeliveryTarget({ entry, requestedChannel: "last" }).channel;
}

type CronDeliveryReadPlan = Pick<
  CronDeliveryTargetContext,
  "mainSessionKey" | "rawSessionKey" | "threadSessionKey"
> & {
  agentId: string;
  storePath: string;
  boundThread?: ReturnType<typeof resolveSessionThreadInfo>;
};

/** Prepare owned delivery facts through the session worker; no borrowed view survives the read. */
export async function readCronDeliveryTargetContexts(
  cfg: OpenClawConfig,
  requests: readonly CronDeliveryContextRequest[],
): Promise<Array<Result<CronDeliveryTargetContext, unknown>>> {
  const readPlans = new Map<string, CronDeliveryReadPlan>();
  const planned = requests.map((request): Result<CronDeliveryReadPlan, unknown> => {
    try {
      const { agentId, sessionKey, boundConversationKey } = request;
      const rawSessionKey = sessionKey?.trim();
      // Identical targets share preparation only within this request, never across route changes.
      const key = JSON.stringify([agentId, rawSessionKey, boundConversationKey]);
      let plan = readPlans.get(key);
      if (!plan) {
        plan = {
          agentId,
          rawSessionKey,
          boundThread: boundConversationKey
            ? resolveSessionThreadInfo(boundConversationKey)
            : undefined,
          mainSessionKey: resolveAgentMainSessionKey({ cfg, agentId }),
          storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
          threadSessionKey:
            boundConversationKey ??
            (rawSessionKey
              ? resolveCronAgentSessionKey({
                  sessionKey: rawSessionKey,
                  agentId,
                  mainKey: cfg.session?.mainKey,
                  cfg,
                })
              : undefined),
        };
        readPlans.set(key, plan);
      }
      return ok(plan);
    } catch (error) {
      return err(error);
    }
  });
  const recovered = await extractDeliveryInfoBatch(
    planned.map((item) =>
      item.ok && !item.value.boundThread
        ? { sessionKey: item.value.threadSessionKey, agentId: item.value.agentId }
        : {},
    ),
    { cfg },
  );
  const targets = new Set<CronDeliveryReadPlan>();
  for (const [index, item] of planned.entries()) {
    if (item.ok && !recovered[index]?.deliveryContext) {
      targets.add(item.value);
    }
  }
  const batches = new Map<string, CronDeliveryReadPlan[]>();
  for (const plan of targets) {
    const key = JSON.stringify([plan.agentId, plan.storePath]);
    const batch = batches.get(key);
    if (batch) {
      batch.push(plan);
    } else {
      batches.set(key, [plan]);
    }
  }
  type Entries = Result<Map<string, SessionEntry>, unknown>;
  const read = async (plans: CronDeliveryReadPlan[]): Promise<Entries> => {
    const { agentId, storePath } = plans[0]!;
    try {
      const result = await readSessionEntriesFromStoreInWorker({
        agentId,
        storePath,
        projection: "list",
        snapshotFields: [],
        sessionKeys: [
          ...new Set(
            plans.flatMap(({ threadSessionKey, mainSessionKey, boundThread }) => {
              // A captured address and its thread parent refer to stored rows. Resolving
              // either as a current alias can select a different conversation's recipient.
              if (boundThread && threadSessionKey) {
                return [threadSessionKey, boundThread.baseSessionKey ?? threadSessionKey];
              }
              return [threadSessionKey, mainSessionKey].flatMap((key) =>
                key ? [key].concat(foldedSessionKeyAliasCandidates(key)) : [],
              );
            }),
          ),
        ],
      });
      return ok(new Map(result.entries.map(({ sessionKey, entry }) => [sessionKey, entry])));
    } catch (error) {
      return err(error);
    }
  };
  const entries = new Map<CronDeliveryReadPlan, Entries>();
  // Leave worker admission headroom for other session reads while listing large inventories.
  await runTasksWithConcurrency({
    limit: 8,
    tasks: [...batches.values()].map((batch) => async () => {
      const result = await read(batch);
      for (const plan of batch) {
        // One unreadable target must not suppress healthy targets in the same store.
        entries.set(plan, !result.ok && batch.length > 1 ? await read([plan]) : result);
      }
    }),
  });
  return planned.map((item, index) => {
    if (!item.ok) {
      return item;
    }
    const { mainSessionKey, rawSessionKey, threadSessionKey, boundThread } = item.value;
    const recoveredInfo = recovered[index];
    const result = recoveredInfo?.deliveryContext ? undefined : entries.get(item.value);
    if (result && !result.ok) {
      return result;
    }
    const threadEntry = threadSessionKey ? result?.value.get(threadSessionKey) : undefined;
    const mainEntry = boundThread ? undefined : result?.value.get(mainSessionKey);
    const selected = threadEntry ?? mainEntry;
    let context = recoveredInfo?.deliveryContext;
    let fromParent = false;
    if (boundThread) {
      context = deliveryContextFromSession(threadEntry);
      if (
        !hasDeliveryTargetFields(context) &&
        boundThread.baseSessionKey &&
        boundThread.baseSessionKey !== threadSessionKey
      ) {
        context = deliveryContextFromSession(result?.value.get(boundThread.baseSessionKey));
        fromParent = hasDeliveryTargetFields(context);
      }
      if (!hasDeliveryTargetFields(context)) {
        context = undefined;
      }
    }
    const threadId = boundThread?.threadId ?? recoveredInfo?.threadId;
    if (context && threadId) {
      context = { ...context, threadId };
    }
    return ok({
      mainSessionKey,
      rawSessionKey,
      threadSessionKey,
      // Retain only the fields consumed by session delivery resolution, including
      // the distinction between an absent entry and one without a route.
      main:
        context || selected
          ? {
              sessionId: context ? (threadSessionKey ?? mainSessionKey) : selected!.sessionId,
              updatedAt: context ? 0 : selected!.updatedAt,
              delivery: context
                ? normalizeSessionDeliveryState({ context })
                : structuredClone(selected?.delivery),
            }
          : undefined,
      ...(context &&
        boundThread?.threadId && {
          boundThreadRoute: { id: boundThread.threadId, fromParent },
        }),
      usedSharedMainFallback: !context && !threadEntry && mainEntry !== undefined,
    });
  });
}

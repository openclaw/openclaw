import type { WebClient } from "@slack/web-api";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { getSlackListenerWriteClient } from "../client.js";
import { parseSlackMessageEvent } from "../types.js";
import type { SlackMonitorContext } from "./context.js";
import type { createSlackDurableIngress } from "./ingress.js";
import type { SlackMessageHandler } from "./message-handler.js";
import { recoverSlackHistoryWindow, slackHistoryTargets } from "./socket-history-window.js";

const CHECKPOINT_MS = 60_000;
type Ingress = ReturnType<typeof createSlackDurableIngress>;

export function attachSlackHistoryDispatch(params: {
  ctx: SlackMonitorContext;
  ingress: Ingress;
  resolveClient: (team: string) => WebClient;
  handle: SlackMessageHandler;
}) {
  params.ingress.attachHistoryDispatch(async ({ scope, message }, turnAdoptionLifecycle) => {
    const ctx = await params.ctx.readRuntimeContext();
    if (ctx.installationIdentity.kind === "degraded") {
      throw new Error("Waiting for Slack identity before history dispatch");
    }
    const target = slackHistoryTargets(ctx).find((entry) => entry.scope === scope);
    const event = parseSlackMessageEvent(message);
    if (!target || event?.channel !== target.channel) {
      return; // Account or room policy changed while the row was queued.
    }
    const teamId = target.team;
    const client = params.resolveClient(teamId);
    const clientOptions = ctx.app.webClientOptions;
    const eventScope =
      ctx.installationIdentity.kind === "enterprise"
        ? {
            teamId,
            client,
            clientOptions,
            writeClient: getSlackListenerWriteClient({
              listenerClient: client,
              teamId,
              clientOptions,
            }),
          }
        : undefined;
    // In particular, do NOT set wasMentioned or mark a history row as signed.
    await params.handle(event, {
      source: "message",
      senderAuthentication: "asserted",
      awaitDispatch: true,
      eventScope,
      turnAdoptionLifecycle,
    });
  });
}

export function startSlackHistoryRecovery(params: {
  scheduler: PluginServiceSchedulerV1;
  ctx: Parameters<typeof slackHistoryTargets>[0];
  checkpoint: Pick<PluginStateKeyedStore<number>, "lookup" | "register">;
  resolveClient: (team: string) => WebClient;
  accept: Ingress["acceptHistoryEvent"];
  log: (message: string) => void;
}) {
  const { scheduler, ctx, checkpoint } = params;
  const until = scheduler.now();
  const targets = slackHistoryTargets(ctx);
  if (targets.length === 0) {
    return;
  }
  const caughtUp = new Set<string>();
  let firstPass = true;
  // Only checkpoint while this connection is live. If a process dies after
  // enqueuing some messages, the next pass safely overlaps the same gap.
  scheduler.schedule({
    id: "socket-history",
    delayMs: 0,
    everyMs: CHECKPOINT_MS,
    async run() {
      const observedAt = scheduler.now();
      let saved = 0;
      for (const target of targets) {
        if (scheduler.signal.aborted) {
          return;
        }
        try {
          if (!caughtUp.has(target.scope)) {
            const from = await checkpoint.lookup(target.scope);
            if (from !== undefined) {
              const count = await recoverSlackHistoryWindow({
                target,
                bot: ctx.botUserId,
                client: params.resolveClient(target.team),
                from,
                until,
                signal: scheduler.signal,
                accept: params.accept,
              });
              if (count) {
                params.log(
                  "slack: queued " + count + " socket-gap message(s) for normal admission",
                );
              }
            }
            caughtUp.add(target.scope);
          }
          scheduler.signal.throwIfAborted();
          await checkpoint.register(target.scope, observedAt);
          saved++;
        } catch {
          if (!scheduler.signal.aborted) {
            params.log("slack: socket history recovery incomplete; retaining checkpoint for retry");
          }
        }
      }
      if (firstPass) {
        params.log(
          `slack: saved socket checkpoints for ${saved} of ${targets.length} configured channels`,
        );
        firstPass = false;
      }
    },
  });
}

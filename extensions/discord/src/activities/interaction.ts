import { ComponentType } from "discord-api-types/v10";
import { logError } from "openclaw/plugin-sdk/logging-core";
import { raceWithTimeout, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  buildDiscordActivityCustomId,
  parseDiscordActivityCustomIdForInteraction,
} from "../component-custom-id.js";
import type {
  BaseComponentInteraction,
  BaseMessageInteractiveComponent,
  ComponentData,
} from "../internal/discord.js";
import { replySilently } from "../monitor/agent-components-reply.js";
import type { AgentComponentContext } from "../monitor/agent-components.types.js";
import { getDiscordActivitiesRuntime } from "./runtime.js";

const REGISTRATION_WIDGET_ID = "AAAAAAAAAAAAAAAAAAAAAA";

const PENDING_LAUNCH_WRITE_BUDGET_MS = 250;
const DISCORD_INITIAL_RESPONSE_MS = 3_000;
const LAUNCH_RESPONSE_RESERVE_MS = 1_000;

function createActivityButton(ctx: AgentComponentContext) {
  let pendingLaunchFailureLogged = false;
  const logPendingLaunchFailure = (error: unknown): void => {
    if (pendingLaunchFailureLogged) {
      return;
    }
    pendingLaunchFailureLogged = true;
    logError(`discord activity: failed to record pending launch: ${String(error)}`);
  };
  return {
    type: ComponentType.Button,
    customId: buildDiscordActivityCustomId(REGISTRATION_WIDGET_ID),
    customIdParser: parseDiscordActivityCustomIdForInteraction,
    async run(interaction: BaseComponentInteraction, data: ComponentData): Promise<void> {
      if (typeof data.widgetId !== "string") {
        await replySilently(interaction, {
          content: "This widget is no longer valid.",
          ephemeral: true,
        });
        return;
      }
      const runtime = getDiscordActivitiesRuntime();
      const channelId = interaction.rawData.channel_id;
      const discordUserId = interaction.userId;
      if (!runtime || !channelId || !discordUserId) {
        logPendingLaunchFailure(new Error("missing activity runtime or interaction identity"));
      } else {
        const write = runtime.store
          .recordPendingLaunch({
            accountId: ctx.accountId,
            channelId,
            discordUserId,
            widgetId: data.widgetId,
            createdAt: Date.now(),
          })
          .then(() => "written" as const)
          .catch((error: unknown) => {
            logPendingLaunchFailure(error);
            return "failed" as const;
          });
        const timeoutMs = Math.min(
          DISCORD_INITIAL_RESPONSE_MS - LAUNCH_RESPONSE_RESERVE_MS,
          resolveTimeoutMs(
            "plugin.discord.activity-pending-launch-write",
            PENDING_LAUNCH_WRITE_BUDGET_MS,
            ctx.cfg,
          ),
        );
        const result = await raceWithTimeout(write, timeoutMs, () => "timeout", {
          ref: false,
        });
        if (result === "timeout") {
          logPendingLaunchFailure(new Error(`pending launch write exceeded ${timeoutMs}ms`));
        }
      }
      await interaction.launchActivity();
    },
  } satisfies BaseMessageInteractiveComponent;
}

export function createDiscordActivityButton(
  ctx: AgentComponentContext,
  applicationId?: string,
): ReturnType<typeof createActivityButton> | null {
  const runtime = getDiscordActivitiesRuntime();
  if (!runtime) {
    return null;
  }
  if (applicationId) {
    runtime.registerApplicationId(ctx.accountId, applicationId);
  }
  if (!runtime.resolveAccount(ctx.accountId, ctx.cfg)) {
    return null;
  }
  return createActivityButton(ctx);
}

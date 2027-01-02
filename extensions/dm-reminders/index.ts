import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { matchRoute, routeAdmitted, type Route } from "./reminders.js";
import { createScheduler, type Bucket } from "./scheduler.js";

const id = "dm-reminders";

function readRoutes(value: unknown): Route[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((entry: unknown) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("channel" in entry) ||
      !("agentId" in entry) ||
      !("accountId" in entry) ||
      !("senderId" in entry) ||
      !("timeZone" in entry) ||
      typeof entry.channel !== "string" ||
      !/^(whatsapp|telegram|discord)$/.test(entry.channel) ||
      typeof entry.agentId !== "string" ||
      !/^[a-z0-9_-]+$/.test(entry.agentId) ||
      typeof entry.accountId !== "string" ||
      !/^[a-z0-9_-]+$/.test(entry.accountId) ||
      typeof entry.senderId !== "string" ||
      !(entry.channel === "whatsapp" ? /^\+[1-9]\d{6,14}$/ : /^[1-9]\d{1,19}$/).test(
        entry.senderId,
      ) ||
      typeof entry.timeZone !== "string"
    ) {
      throw new Error("Invalid direct reminder route");
    }
    const { channel, agentId, accountId, senderId, timeZone } = entry;
    const zone = new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone;
    return { channel, agentId, accountId, senderId, timeZone: zone };
  });
}

export default definePluginEntry({
  id,
  name: "Direct reminders",
  description: "Opt-in text reminders for explicitly configured direct chats.",
  register(api) {
    const routes = readRoutes(api.pluginConfig?.routes);
    if (!routes.length) {
      return;
    }
    const open = () =>
      api.runtime.state.openKeyedStoreV2<Bucket>({
        namespace: "reminders",
        maxEntries: 128,
        overflowPolicy: "reject-new",
      });
    api.on("before_dispatch", async (event, ctx) => {
      const bound = matchRoute(routes, ctx);
      if (
        !bound ||
        event.isGroup !== false ||
        !routeAdmitted(api.runtime.config.current(), bound)
      ) {
        return;
      }
      try {
        return await createScheduler(routes, open(), async () => false).receive(
          event,
          ctx,
          Date.now(),
        );
      } catch {
        api.logger.warn("Direct reminder operation unconfirmed");
        return {
          handled: true,
          text: "I couldn't verify that reminder. Check “my reminders” before trying again.",
        };
      }
    });
    api.registerService({
      id,
      apiVersion: 2,
      start({ scheduler, config, logger }) {
        logger.info?.("Direct reminders service ready");
        const service = createScheduler(routes, open(), async (route, text) => {
          if (scheduler.signal.aborted || !routeAdmitted(api.runtime.config.current(), route)) {
            return false;
          }
          const result = await sendDurableMessageBatch({
            cfg: config,
            channel: route.channel,
            accountId: route.accountId,
            to: route.channel === "discord" ? "user:" + route.senderId : route.senderId,
            payloads: [{ text }],
            signal: scheduler.signal,
          });
          if (result.status !== "sent") {
            logger.warn("Direct reminder delivery unconfirmed");
          }
          return result.status === "sent";
        });
        scheduler.schedule({
          id: "due",
          delayMs: 10000,
          everyMs: 15000,
          async run() {
            for (const route of routes) {
              if (scheduler.signal.aborted) {
                return;
              }
              try {
                if (routeAdmitted(api.runtime.config.current(), route)) {
                  await service.tick(route, scheduler.now());
                }
              } catch {
                logger.warn("Direct reminder check failed");
              }
            }
          },
        });
      },
    });
  },
});

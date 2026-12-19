import { inspectConversationBindingAsync } from "openclaw/plugin-sdk/conversation-binding-inspection-runtime";
import { prepareTelegramConversationRouteOwnersAsync } from "./conversation-route-owner.js";

export async function inspectTelegramConversationRouteOwner(
  params: Parameters<typeof prepareTelegramConversationRouteOwnersAsync>[0][number],
) {
  const [owner] = await inspectTelegramConversationRouteOwners([params]);
  return owner ?? null;
}

export async function inspectTelegramConversationRouteOwners(
  inputs: Parameters<typeof prepareTelegramConversationRouteOwnersAsync>[0],
) {
  const resolvers = await prepareTelegramConversationRouteOwnersAsync(inputs, async (refs) => {
    const inspections = await Promise.all(refs.map(inspectConversationBindingAsync));
    return () => inspections;
  });
  return resolvers.map((resolve) => resolve());
}

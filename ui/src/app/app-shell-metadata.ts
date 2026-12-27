import { asNullableRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import type { GatewayEventFrame } from "../api/gateway.ts";
import {
  invalidateChatMetadataForSessionEvent,
  invalidateChatMetadataStore,
} from "../lib/chat/chat-metadata-cache.ts";
import {
  invalidateModelAuthStatusRequests,
  modelAuthEventInvalidates,
} from "../lib/model-auth-request-state.ts";
import { modelCatalogEventInvalidation } from "../lib/model-catalog-cache.ts";
import type { ApplicationContext } from "./context.ts";

export function handleShellMetadataEvent(
  context: ApplicationContext | undefined,
  event: GatewayEventFrame,
): void {
  const client = context?.gateway?.snapshot.client;
  if (!context || !client) {
    return;
  }
  if (event.event === "sessions.changed") {
    invalidateChatMetadataForSessionEvent(client, event.payload, {
      hello: context.gateway.snapshot.hello,
      agentsList: context.agents.state.agentsList,
    });
    return;
  }
  if (event.event !== "chat.metadata.changed") {
    return;
  }
  const metadataChange = asNullableRecord(event.payload);
  const agentId = readStringField(metadataChange, "agentId");
  const commandsChanged = metadataChange?.commandsChanged !== false;
  const modelInvalidation = modelCatalogEventInvalidation(event);
  if (modelAuthEventInvalidates(event)) {
    invalidateModelAuthStatusRequests(client, agentId);
  }
  if (modelInvalidation || commandsChanged) {
    const globalReset =
      modelInvalidation === "clear" && metadataChange?.modelCatalogChanged !== true;
    invalidateChatMetadataStore(
      client,
      agentId === undefined || globalReset ? undefined : { agentId },
      undefined,
      modelInvalidation ?? "preserve",
      {
        commandsChanged,
        refreshSessionFacts: metadataChange?.authChanged !== false,
      },
    );
  }
}

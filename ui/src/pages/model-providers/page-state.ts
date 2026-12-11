import type { ModelsProbeResult } from "../../api/types.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import type { AddedChatModel } from "./add-provider-activation.ts";
import type { ModelProviderRowMessage } from "./config-mutation.ts";
import type { DefaultsDraft } from "./data.ts";
import type { ModelProvidersData } from "./load.ts";
import type { LocalModelChange } from "./local-models.ts";

export type ModelProvidersState = {
  data: ModelProvidersData | null;
  busy: Record<string, boolean>;
  messages: Record<string, ModelProviderRowMessage>;
  probeResults: Record<string, ModelsProbeResult>;
  keyEditorProvider: string | null;
  keyDraft: string;
  profileOrders: Record<string, string[]>;
  profileNamePreviews: Record<string, string>;
  addProviderId: string;
  addProviderKey: string;
  /** Set when Save provider activated the agent's first model; the dialog offers Start chat. */
  addStartChat: AddedChatModel | null;
  defaultsDraft: DefaultsDraft | null;
  /** The local-model setting being written and the connection it was sent on (see config-actions). */
  localModelChange: { change: LocalModelChange; scope: GatewayConnectionScope } | null;
  selectedAgentId: string;
  /** Advances on a forced refresh so each account row re-reads its plan limits. */
  accountUsageRevision: number;
};

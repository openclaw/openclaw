import type { ModelsProbeResult } from "../../api/types.ts";
import type { CredentialDraft } from "../../lib/secrets-store/credential-draft.ts";
import type { AddedChatModel } from "./add-provider-activation.ts";
import type { ModelProviderRowMessage } from "./config-mutation.ts";
import type { DefaultsDraft } from "./data.ts";
import type { ModelProvidersData } from "./load.ts";

export type ModelProvidersState = {
  data: ModelProvidersData | null;
  busy: Record<string, boolean>;
  messages: Record<string, ModelProviderRowMessage>;
  probeResults: Record<string, ModelsProbeResult>;
  keyEditorProvider: string | null;
  keyDraft: CredentialDraft;
  profileOrders: Record<string, string[]>;
  addProviderId: string;
  addProviderKey: CredentialDraft;
  /** Set when Save provider activated the agent's first model; the dialog offers Start chat. */
  addStartChat: AddedChatModel | null;
  defaultsDraft: DefaultsDraft | null;
  selectedAgentId: string;
  /** Advances on a forced refresh so each account row re-reads its plan limits. */
  accountUsageRevision: number;
};

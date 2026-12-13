import type { AgentBinding } from "../../config/types.js";
import type {
  ConversationRef,
  SessionBindingRecord,
} from "../../infra/outbound/session-binding-service.js";
import type {
  ChannelConfiguredBindingConversationRef,
  ChannelConfiguredBindingMatch,
  ChannelConfiguredBindingProvider,
} from "./types.adapters.js";
import type { ChannelId } from "./types.public.js";

export type StatefulBindingTargetDescriptor = {
  kind: "stateful";
  driverId: string;
  sessionKey: string;
  agentId: string;
  label?: string;
};

export type ConfiguredBindingRecordResolution = {
  record: SessionBindingRecord;
  statefulTarget: StatefulBindingTargetDescriptor;
};

export type StatefulBindingTargetResetResult =
  | {
      ok: true;
      sessionKey?: string;
      sessionId?: string;
      lifecycleRevision?: string;
      storePath?: string;
    }
  | { ok: false; skipped?: boolean; error?: string };

export type CompiledConfiguredBinding = {
  channel: ChannelId;
  accountPattern?: string;
  binding: AgentBinding;
  bindingConversationId: string;
  target: ChannelConfiguredBindingConversationRef;
  agentId: string;
  provider: ChannelConfiguredBindingProvider;
  targetFactory: {
    driverId: string;
    materialize: (params: {
      accountId: string;
      conversation: ChannelConfiguredBindingConversationRef;
    }) => ConfiguredBindingRecordResolution;
  };
};

export type ConfiguredBindingResolution = ConfiguredBindingRecordResolution & {
  conversation: ConversationRef;
  compiledBinding: CompiledConfiguredBinding;
  match: ChannelConfiguredBindingMatch;
};

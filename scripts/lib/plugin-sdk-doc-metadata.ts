// Plugin Sdk Doc Metadata script supports OpenClaw repository automation.
export type PluginSdkDocCategory =
  | "channel"
  | "core"
  | "legacy"
  | "provider"
  | "runtime"
  | "utilities";

type PluginSdkDocMetadata = {
  category: PluginSdkDocCategory;
};

export const pluginSdkDocMetadata = {
  "gateway-ingress": {
    category: "core",
  },
  "database-engine-runtime": { category: "runtime" },
  "database-engine-worker-runtime": { category: "runtime" },
  "control-ui-link-reader": {
    category: "core",
  },
  core: {
    category: "core",
  },
  health: {
    category: "core",
  },
  "approval-runtime": {
    category: "runtime",
  },
  "approval-auth-runtime": {
    category: "runtime",
  },
  "approval-client-runtime": {
    category: "runtime",
  },
  "approval-delivery-runtime": {
    category: "runtime",
  },
  "approval-gateway-runtime": {
    category: "runtime",
  },
  "approval-native-runtime": {
    category: "runtime",
  },
  "approval-reply-runtime": {
    category: "runtime",
  },
  "plugin-entry": {
    category: "core",
  },
  "channel-actions": {
    category: "channel",
  },
  "channel-config-schema": {
    category: "channel",
  },
  "channel-contract": {
    category: "channel",
  },
  "channel-pairing": {
    category: "channel",
  },
  "channel-ingress-runtime": {
    category: "channel",
  },
  "channel-outbound": {
    category: "channel",
  },
  "channel-setup": {
    category: "channel",
  },
  "channel-dm-policy": {
    category: "channel",
  },
  "command-status": {
    category: "channel",
  },
  "secret-input": {
    category: "channel",
  },
  "webhook-ingress": {
    category: "channel",
  },
  "widget-html": {
    category: "utilities",
  },
  "runtime-store": {
    category: "runtime",
  },
  "plugin-command-runtime": {
    category: "runtime",
  },
  "context-engine-transcript-runtime": {
    category: "runtime",
  },
  "session-store-runtime": {
    category: "runtime",
  },
  "conversation-binding-inspection-runtime": {
    category: "runtime",
  },
  "agent-scope-runtime": {
    category: "runtime",
  },
  "agent-runtime": {
    category: "runtime",
  },
  "agent-harness-runtime": {
    category: "runtime",
  },
  "agent-workspace-runtime": {
    category: "runtime",
  },
  "speech-settings": {
    category: "provider",
  },
  "provider-console-oauth-runtime": {
    category: "provider",
  },
  "allow-from": {
    category: "utilities",
  },
  "reply-payload": {
    category: "utilities",
  },
  "media-local-roots": {
    category: "utilities",
  },
} as const satisfies Record<string, PluginSdkDocMetadata>;

export type PluginSdkDocEntrypoint = keyof typeof pluginSdkDocMetadata;

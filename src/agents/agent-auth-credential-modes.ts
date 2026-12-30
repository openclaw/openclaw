import type { ProviderNativeAuthDisplay } from "../plugins/provider-external-auth.types.js";

export type PreparedAgentCredentialMode =
  | "api_key"
  | "oauth"
  | "token"
  | Readonly<{
      source: "native";
      mode: "api_key" | "oauth" | "token";
      loginConfirmed?: boolean;
      display?: ProviderNativeAuthDisplay;
    }>;

export type PreparedAgentCredentialModes = Readonly<Record<string, PreparedAgentCredentialMode>>;

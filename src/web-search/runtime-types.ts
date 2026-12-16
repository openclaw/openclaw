import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { WebSearchProviderToolExecutionContext } from "../plugins/web-provider-types.js";
import type { RuntimeWebSearchMetadata } from "../secrets/runtime-web-tools.types.js";

export type RuntimeWebSearchConfig = NonNullable<
  NonNullable<OpenClawConfig["tools"]>["web"]
>["search"];

export type ResolveWebSearchDefinitionParams = {
  config?: OpenClawConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
  sandboxed?: boolean;
  runtimeWebSearch?: RuntimeWebSearchMetadata;
  providerId?: string;
  preferInputConfig?: boolean;
};

export type RunWebSearchParams = ResolveWebSearchDefinitionParams & {
  args: Record<string, unknown>;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  modelSelection?: WebSearchProviderToolExecutionContext["modelSelection"];
  nativeSearch?: true;
};

export type RunWebSearchResult = {
  provider: string;
  result: Record<string, unknown>;
};

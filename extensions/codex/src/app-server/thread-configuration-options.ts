import type { buildAgentRuntimePlan } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CodexAppServerRuntimeOptions } from "./config-contracts.js";
import type { CodexNativeExecutionPolicy } from "./native-execution-policy.js";
import type {
  CodexConfigReadResponse,
  CodexDynamicToolSpec,
  CodexTurnEnvironmentParams,
  JsonObject,
} from "./protocol.js";
import type { CodexNativeWebSearchSupport } from "./web-search.js";

export type PreparedCodexThreadPrompt = Readonly<
  Pick<ReturnType<typeof buildAgentRuntimePlan>, "modelProfile"> &
    Partial<Pick<ReturnType<typeof buildAgentRuntimePlan>, "prompt">>
>;

export type CodexThreadConfigurationOptions = {
  cwd?: string;
  dynamicTools?: CodexDynamicToolSpec[];
  askUserAvailable?: boolean;
  nativeConfig?: CodexConfigReadResponse;
  preserveNativeCollaboration?: boolean;
  appServer: CodexAppServerRuntimeOptions;
  developerInstructions?: string;
  onDeveloperInstructions?: (
    instructions: string,
    modelProfile: PreparedCodexThreadPrompt["modelProfile"],
  ) => void;
  systemPromptReplaced?: boolean;
  refreshableInstructions?: string;
  config?: JsonObject;
  nativeCodeModeEnabled?: boolean;
  hostedWebSearchSurfaceEnabled?: boolean;
  nativeExecutionPolicy?: CodexNativeExecutionPolicy;
  nativeProviderWebSearchSupport?: CodexNativeWebSearchSupport;
  nativeCodeModeOnlyEnabled?: boolean;
  webSearchAllowed?: boolean;
  environmentSelection?: CodexTurnEnvironmentParams[];
  model?: string | null;
  modelProvider?: string | null;
  nativeModelProvider?: string;
  preparedRuntimePrompt?: PreparedCodexThreadPrompt;
  hostSystemAgentActive?: boolean;
  restrictedToolSurfaceInheritedMcpServerNames?: readonly string[];
  shellEnvironment?: Readonly<Record<string, string>>;
  shellPathPrepend?: readonly string[];
  shellGitConfigParameters?: string;
  disableLoginShell?: boolean;
};

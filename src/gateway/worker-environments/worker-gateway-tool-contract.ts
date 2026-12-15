import type {
  WorkerGatewayToolCancelParams,
  WorkerGatewayToolInvokeParams,
  WorkerGatewayToolInvokeResult,
  WorkerGatewayToolUpdateFrame,
  WorkerToolSurface,
} from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import type { WorkerInferenceContext } from "../../../packages/gateway-protocol/src/schema/worker-inference.js";
import type { selectNativePromptRoutes } from "../../agents/harness/prompt-tool-policy.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";

export type WorkerGatewayToolSink = { send(frame: WorkerGatewayToolUpdateFrame): void };

export type WorkerGatewayToolRuntime = {
  applyPromptToolsAllow(toolsAllow?: string[]): string[];
  getInheritedToolNames(authorized: (name: string) => boolean): readonly string[];
  isToolCallable(name: string): boolean;
  filterCallableToolNames(names: ReadonlySet<string>): ReadonlySet<string>;
  recordPlacementToolPolicyDenial(toolId: string, toolCallId: string): void;
  getSurface(identity: WorkerConnectionIdentity): Promise<WorkerToolSurface>;
  getPromptProjection(identity: WorkerConnectionIdentity): Promise<{
    tools: NonNullable<WorkerInferenceContext["tools"]>;
    promptRoutes?: ReturnType<typeof selectNativePromptRoutes>;
    toolSchemaDirectoryPrompt?: string;
    runGrantedToolDirectory?: string;
  }>;
  invoke(
    identity: WorkerConnectionIdentity,
    request: WorkerGatewayToolInvokeParams,
    sink: WorkerGatewayToolSink,
    connectionSignal?: AbortSignal,
  ): Promise<WorkerGatewayToolInvokeResult>;
  cancel(request: WorkerGatewayToolCancelParams): { cancelled: boolean };
  abort(): void;
  close(): Promise<void>;
};

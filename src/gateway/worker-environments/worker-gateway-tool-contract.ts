import type {
  WorkerGatewayToolCancelParams,
  WorkerGatewayToolInvokeParams,
  WorkerGatewayToolInvokeResult,
  WorkerGatewayToolUpdateFrame,
  WorkerToolSurface,
} from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import type { WorkerInferenceContext } from "../../../packages/gateway-protocol/src/schema/worker-inference.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";

export type WorkerGatewayToolSink = { send(frame: WorkerGatewayToolUpdateFrame): void };

export type WorkerGatewayToolRuntime = {
  applyPromptToolsAllow(toolsAllow?: string[]): string[];
  getInheritedToolNames(authorized: (name: string) => boolean): readonly string[];
  /** Whether this turn may call the named prepared tool; a listed tool can still be refused. */
  isToolCallable(name: string): boolean;
  filterCallableToolNames(names: ReadonlySet<string>): ReadonlySet<string>;
  recordPlacementToolPolicyDenial(toolId: string, toolCallId: string): void;
  getSurface(identity: WorkerConnectionIdentity): Promise<WorkerToolSurface>;
  getPromptProjection(identity: WorkerConnectionIdentity): Promise<{
    tools: NonNullable<WorkerInferenceContext["tools"]>;
    toolSchemaDirectoryPrompt?: string;
    /** Run-granted deferred tools, listed in the turn's context instead of the cached directory. */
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

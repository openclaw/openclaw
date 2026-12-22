import type { AdmittedRunContext } from "../agents/admitted-run-context.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import type { ConversationReadInvocationOrigin } from "../channels/plugins/conversation-read-origin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import type { McpLoopbackRequestContext } from "./mcp-grant-store.js";
type GatewayScopedToolSurface = "http" | "loopback";

export type GatewayToolResolutionParams = Omit<
  McpLoopbackRequestContext,
  | "senderIsOwner"
  | "currentMessageId"
  | "nativeCronCreatorToolAllowlist"
  | "cronCreatorCallerOrigin"
> & {
  cfg: OpenClawConfig;
  /** Workspace from the invocation owner's exact session read. */
  preparedSessionWorkspaceDir?: string;
  messageActionTurnCapability?: string;
  /** Host-minted audience from a run-bound loopback grant; ignored on other surfaces. */
  memoryAudience?: MemoryAudience;
  authProfileStore?: AuthProfileStore;
  agentDir?: string;
  onYield?: (message: string, acknowledgment?: string) => Promise<void> | void;
  currentMessageId?: string | number;
  agentTo?: string;
  agentThreadId?: string;
  senderIsOwner?: boolean;
  admittedRunContext?: AdmittedRunContext;
  sessionEventSourcePolicy?: SessionEventSourcePolicy;
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  allowGatewaySubagentBinding?: boolean;
  allowMediaInvokeCommands?: boolean;
  surface?: GatewayScopedToolSurface;
  /**
   * Liveness of the client grant this request authenticated with, supplied by
   * the loopback server. Run-contract tools re-check it before they write.
   */
  isGrantCurrent?: () => boolean;
  /** Authenticated standalone invocation lifetime supplied by its HTTP/RPC owner. */
  assertInvocationCurrent?: () => void;
  /** SQL-safe input policy, separate from invocation authority that may read state. */
  assertInputCommitAllowed?: () => void;
  excludeToolNames?: Iterable<string>;
  /** Server-minted coding tools that must be mediated through the loopback surface. */
  mediatedToolNames?: Iterable<string>;
  /** Host-projected canonical authority for native CLI tools absent from this bridge. */
  nativeCronCreatorToolAllowlist?: readonly string[];
  disablePluginTools?: boolean;
  gatewayRequestedTools?: string[];
  /** Add the CLI-only, node-forced exec tool before applying the shared policy pipeline. */
  includeNodeExecTool?: boolean;
  /** Current node inventory predicate; evaluated with the resolved exec binding. */
  nodeExecAvailable?: (node?: string) => boolean;
  pairedNodeComputerUse?: import("../agents/computer-use-node-capabilities.js").PreparedPairedComputerUse;
  skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
  /**
   * Configured MCP tools owned by the caller: a run for an exclusive CLI grant,
   * or one standalone invocation. They enter the same policy pipeline as
   * Gateway tools; core names always win collisions.
   */
  bundledTools?: readonly AnyAgentTool[];
};

import type { SessionEntryCurrentCheck } from "../../config/sessions/session-entry-current.types.js";
import type { SessionCreatedActor } from "../../config/sessions/session-entry-provenance.js";
import type { CronDeliveryChannelRead } from "../delivery-target-validation.js";
import type { CronRuntimeAuthority } from "../runtime-authority.js";
import type { CronScheduledToolPolicy } from "../scheduled-tool-policy.js";
import type { CronStreamExecApproval, CronStreamExecPolicy } from "../stream-exec-authority.js";
import type {
  CronJob,
  CronStoredJob,
  CronToolsAllowExecTarget,
  CronToolsAllowProvenance,
} from "../types.js";

export type CronAddOptions = {
  deliveryChannel?: CronDeliveryChannelRead;
  pluginCommand?: CronStoredJob["pluginCommand"];
  pluginCommandSourceDigest?: string;
  operatorSource?: NonNullable<CronStoredJob["operatorSource"]>["source"];
  directGatewayCapture?: boolean;
  operatorSourceExecutionRevision?: string;
  inferenceBinding?: null;
  sourceConversation?: CronStoredJob["sourceConversation"];
  streamSandbox?: CronStoredJob["streamSandbox"];
  streamOperatorSource?: CronStoredJob["streamOperatorSource"];
  skillLibrarySelections?: CronStoredJob["skillLibrarySelections"];
  matchesExisting?: (job: CronJob) => boolean;
  checkDeclarationMatch?: (job: CronStoredJob) => void;
  claimsDeclaration?: (job: CronStoredJob) => boolean;
  keepDeclarationFor?: { agentId: string; sessionKey: string; accountId: string };
  enabledExplicit?: boolean;
  validateJob?: (job: CronStoredJob) => void;
  onPlanRejected?: () => void;
  systemOwned?: boolean;
  createdActor?: SessionCreatedActor;
  scheduledToolPolicy?: CronScheduledToolPolicy;
  toolsAllowProvenance?: CronToolsAllowProvenance;
  toolsAllowExecTarget?: CronToolsAllowExecTarget;
  commitGuard?: () => void;
  execPolicy?: CronStreamExecPolicy;
  streamExecApproval?: CronStreamExecApproval;
  sessionEntryCurrent?: SessionEntryCurrentCheck;
  captureRuntimeAuthority?: () => CronRuntimeAuthority | undefined;
};

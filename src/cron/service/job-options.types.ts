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

export type CronSaver = {
  profileId: string;
  scopeLimit?: string[];
  accessSource?: CronStoredJob["accessSource"];
  unsigned?: boolean;
  guestLimit?: CronStoredJob["guestLimit"];
  channelRequester?: CronToolsAllowProvenance["channelRequester"];
};

export type CronAddOptions = {
  deliveryChannel?: CronDeliveryChannelRead;
  pluginCommand?: CronStoredJob["pluginCommand"];
  pluginCommandSourceDigest?: string;
  saver?: CronSaver;
  inferenceBinding?: null;
  sourceConversation?: CronStoredJob["sourceConversation"];
  streamSandbox?: CronStoredJob["streamSandbox"];
  skillLibrarySelections?: CronStoredJob["skillLibrarySelections"];
  matchesExisting?: (job: CronJob) => boolean;
  checkDeclarationMatch?: (job: CronStoredJob) => void;
  keepDeclarationFor?: { agentId: string; sessionKey: string; accountId: string };
  enabledExplicit?: boolean;
  validateJob?: (
    job: CronStoredJob,
    configuredChannels?: readonly string[],
    retainedFrom?: CronStoredJob,
    replayedFailureChannel?: string,
  ) => void | Promise<void>;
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

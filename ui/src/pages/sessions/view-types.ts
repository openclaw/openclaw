import type { GatewayAgentRow } from "../../api/types.ts";
import type { AgentSelectionCapability } from "../../app/agent-selection.ts";
import type { SessionsPageOwner } from "./sessions-page-state.ts";

type View = ReturnType<SessionsPageOwner["view"]>;
type OptionalFields =
  | "groupWriteDisabledReason"
  | "groupCreateDisabledReason"
  | "archiveDisabledReason"
  | "restoreDisabledReason"
  | "deleteArchivedDisabledReason"
  | "deleteSelectedDisabledReason";

type Command = "onDeleteSelected" | "onDeleteAllArchived" | "onAssignCategory";
export type SessionsProps = Omit<
  View,
  OptionalFields | "sessionMenu" | "commandEpoch" | Command
> & {
  [Key in Command]: (...args: Parameters<View[Key]>) => Promise<unknown> | void;
} & Partial<Pick<View, OptionalFields>> & {
    sessionMenu: { key: string } | null;
    agents: readonly GatewayAgentRow[];
    commandPending?: boolean;
    phoneLayout?: boolean;
    agentSelection?: AgentSelectionCapability;
    agentScopeId?: string | null;
  };

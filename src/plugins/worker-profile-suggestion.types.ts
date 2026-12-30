import type { CloudWorkerProfileConfig } from "../config/types.cloud-workers.js";
import type { WorkerMachineOption, WorkerOperatingSystem } from "./capability-provider.types.js";

export type SuggestedWorkerProfile = {
  id: string;
  profile: CloudWorkerProfileConfig;
  providerDisplayId?: string;
  machines?: readonly WorkerMachineOption[];
  operatingSystems?: readonly WorkerOperatingSystem[];
  unavailableReason?: string;
  checking?: boolean;
  resolveSelection?: (selection: { os?: string; machine?: string }) => {
    profile: CloudWorkerProfileConfig;
    nodeRuntimeTarget?: { platform: string; arch?: string };
  };
};

export type WorkerProfileSuggestionDiscovery = (params: {
  refresh?: boolean;
}) => Promise<SuggestedWorkerProfile | undefined>;

export type WorkerProfileSuggestionsDiscovery = (params: {
  refresh?: boolean;
  id?: string;
  checkTimeoutMs?: number;
  profiles: Readonly<Record<string, CloudWorkerProfileConfig>>;
}) => Promise<readonly SuggestedWorkerProfile[]>;

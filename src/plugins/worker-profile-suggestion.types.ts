import type { CloudWorkerProfileConfig } from "../config/types.cloud-workers.js";

export type SuggestedWorkerProfile = {
  id: string;
  profile: CloudWorkerProfileConfig;
  providerDisplayId?: string;
};

export type WorkerProfileSuggestionDiscovery = (params: {
  refresh?: boolean;
}) => Promise<SuggestedWorkerProfile | undefined>;

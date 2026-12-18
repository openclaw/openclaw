export type MemoryCommandOptions = {
  agent?: string;
  json?: boolean;
  deep?: boolean;
  index?: boolean;
  force?: boolean;
  verbose?: boolean;
};

export type MemorySearchCommandOptions = MemoryCommandOptions & {
  query?: string;
  maxResults?: number;
  minScore?: number;
};

export type MemoryResetCommandOptions = { agent?: string; yes?: boolean };

export type MemoryForgetCommandOptions = MemoryCommandOptions & {
  session?: string[];
  hookSource?: string[];
  participant?: string[];
  since?: string;
  dryRun?: boolean;
};

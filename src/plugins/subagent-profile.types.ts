export type PluginSubagentProfile = {
  id: string;
  description: string;
  instructionsFile: string;
  outputSchema?: Record<string, unknown>;
  tools?: { deny: string[] };
};

export type RegisteredSubagentProfile = {
  pluginId: string;
  id: string;
  description: string;
  instructionsFile: string;
  instructionsSha256: string;
  instructions: string;
  outputSchema?: Record<string, unknown>;
  deny: string[];
};

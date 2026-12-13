export type PluginRequesterModelCatalog = {
  revision: string;
  state: "prepared" | "pending";
  models: {
    id: string;
    provider: string;
    name: string;
    family?: string;
    thinkingLevels?: string[];
    fastModes?: (boolean | "auto")[];
  }[];
  selectionPolicy?: { restricted: true; defaultModel: string | null };
};

export type PluginRequesterModels = {
  list: () => Promise<PluginRequesterModelCatalog>;
};

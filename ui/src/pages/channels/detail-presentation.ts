export type ChannelDetailPresentation = {
  pluginId: string;
  titleKey: string;
  subtitleKey: string;
  extraFacts?: ("credential" | "audience" | "baseUrl" | "mode")[];
  runningWhenStatusMissing?: "unknown";
  accounts?: {
    minimumCount: number;
    titleSource: "botUsername" | "name";
    showConfigured: boolean;
    status: "running" | "runningOrConfigured";
  };
};

const presentations = import.meta.glob<ChannelDetailPresentation>(
  "../../../../extensions/*/control-ui.channel-detail.json",
  { eager: true, import: "default" },
);

export const channelDetailPresentations = new Map(
  Object.values(presentations).map((presentation) => [presentation.pluginId, presentation]),
);

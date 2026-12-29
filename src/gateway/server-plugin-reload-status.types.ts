export type GatewayPluginReloadStatus = Readonly<{
  phase: "reloading" | "recovering" | "failed";
  pluginIds: string[];
  deadlineAtMs?: number;
  reason?: string;
}>;

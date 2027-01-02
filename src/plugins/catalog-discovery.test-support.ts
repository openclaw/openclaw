import type { ClawHubPluginDetail } from "../infra/clawhub-plugin-catalog.js";

export function createRemotePluginCatalogFixture() {
  return {
    packageName: "@alice/memory-plus",
    displayName: "Memory Plus",
    family: "code-plugin" as const,
    isOfficial: false,
    categories: ["memory"],
    runtimeId: "memory-plus",
  };
}

export function createRetiredQqBotDetailFixture(
  registry = "https://clawhub.ai",
): ClawHubPluginDetail {
  return {
    ...createRemotePluginCatalogFixture(),
    packageName: "@openclaw/qqbot",
    displayName: "QQ Bot",
    isOfficial: true,
    runtimeId: "qqbot",
    registry,
    tags: {},
    selectedRelease: { version: "2026.7.1" },
    downloadability: { status: "downloadable" },
    metadata: { manifest: "missing", readme: "missing", security: "missing" },
    topics: [],
    configFields: [],
    mcpServers: [],
    skills: [],
    versions: [],
  };
}

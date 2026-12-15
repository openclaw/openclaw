import type { JSX } from "@solidjs/web";
import type { ArtifactSummary } from "../../../../../packages/gateway-protocol/src/schema/artifacts.js";
import type { SessionWorkspaceArtifacts } from "./chat-session-workspace-types.ts";

export type ChatOutputsDashboard = {
  title: string;
  onOpen: () => void;
};

type ChatOutputsData = {
  artifacts: readonly ArtifactSummary[] | null;
  artifactRead?: SessionWorkspaceArtifacts;
  artifactsError: string | null;
  dashboard: ChatOutputsDashboard | null | undefined;
  dashboardError: string | null;
  dashboardRead?: Promise<void>;
};

export type ChatOutputsProps = ChatOutputsData & {
  onOpenArtifact: (artifactId: ArtifactSummary["id"]) => void;
  onRetryArtifacts?: () => void;
  onRetryDashboard?: () => void;
  getArtifactName?: (artifact: ArtifactSummary) => string;
  renderArtifactIcon: (artifact: ArtifactSummary) => JSX.Element;
};

export type ChatOutputsDesktopProps = ChatOutputsProps & {
  onViewAll: () => void;
  renderViewAllIcon: () => JSX.Element;
};

export function getChatOutputsCount(data: ChatOutputsData): number | null {
  if (data.artifacts === null || data.dashboard === undefined) {
    return null;
  }
  return data.artifacts.length + (data.dashboard === null ? 0 : 1);
}

export function hasChatDesktopOutputs(data: ChatOutputsData): boolean {
  return Boolean(
    data.artifacts?.length || data.dashboard || data.artifactsError || data.dashboardError,
  );
}

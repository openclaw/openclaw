import type {
  ProjectRecord,
  ProjectRecent,
} from "../../../../packages/gateway-protocol/src/index.js";
import { foldSearchCase } from "../../../../src/shared/search-case.js";
import { t } from "../../i18n/index.ts";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { pathDisplayName } from "../../lib/path-display.ts";

registerNewSessionSetupEnglish();

/** Detects pasted clone URLs; the Gateway remains authoritative for host validation. */
export function projectCloneInput(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-") || /\s/u.test(trimmed)) {
    return null;
  }
  return /^(?:https:\/\/|ssh:\/\/git@|git@[^:]+:)/iu.test(trimmed) ? trimmed : null;
}

export type DraftRemoteProject = Readonly<{
  sourceId?: string;
  identity: string;
  cloneUrl: string;
  defaultBranch?: string;
  projectId?: string;
}>;

export function resolveProjectChip(params: {
  folder: string;
  workspace: string;
  projectId: string;
  selectedRemoteProject: DraftRemoteProject | null;
  projects: readonly ProjectRecord[];
  recents: readonly ProjectRecent[];
  projectQuery: string;
  freshWorkspace?: boolean;
}): Readonly<{
  label: string;
  recents: readonly Exclude<ProjectRecent, { kind: "project" }>[];
  showWorkspace: boolean;
}> {
  const folder = params.folder.trim();
  const selectedProject = params.projects.find((project) => project.id === params.projectId);
  const normalizedQuery = foldSearchCase(params.projectQuery.trim()).normalize("NFC");
  // Recent holds five rows; the workspace row takes one when present.
  const recentLimit = params.workspace ? 4 : 5;
  return {
    label: params.freshWorkspace
      ? t("newSession.newWorkspace")
      : selectedProject
        ? (selectedProject.repositoryIdentity ?? selectedProject.displayName)
        : params.selectedRemoteProject?.identity
          ? params.selectedRemoteProject.identity
          : folder
            ? pathDisplayName(folder)
            : pathDisplayName(params.workspace) || t("newSession.folderPlaceholder"),
    recents: normalizedQuery
      ? []
      : params.recents.filter((recent) => recent.kind !== "project").slice(0, recentLimit),
    showWorkspace:
      !normalizedQuery ||
      foldSearchCase(pathDisplayName(params.workspace)).normalize("NFC").includes(normalizedQuery),
  };
}

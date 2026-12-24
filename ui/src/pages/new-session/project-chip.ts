import type {
  ProjectRecord,
  ProjectRecent,
} from "../../../../packages/gateway-protocol/src/index.js";
import { t } from "../../i18n/index.ts";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { pathDisplayName } from "../../lib/path-display.ts";
import { projectSearch } from "../../lib/project-search.ts";
import { isAbsolutePath } from "./path.ts";

registerNewSessionSetupEnglish();

export function projectCloneInput(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-") || /\s/u.test(trimmed)) {
    return null;
  }
  return /^(?:https:\/\/|ssh:\/\/git@|git@[^:]+:)/iu.test(trimmed) ? trimmed : null;
}

export function isRemoteProjectQuery(query: string) {
  return query.length >= 2 && !isAbsolutePath(query) && !projectCloneInput(query);
}

export function remoteFolderPath(
  place: { deviceFolder?: { path: string }; folder: string; terminalOnNode: boolean },
  nativeTerminal: boolean,
): string | undefined {
  return nativeTerminal && place.terminalOnNode ? place.folder : place.deviceFolder?.path;
}

export type DraftRemoteProject = Readonly<{
  identity: string;
  cloneUrl: string;
  defaultBranch?: string;
  projectId?: string;
}>;

type RecentPlace = Exclude<ProjectRecent, { kind: "project" }>;

export function resolveProjectChip(params: {
  folder: string;
  workspace: string;
  selectedProject?: ProjectRecord;
  selectedRemoteProject: DraftRemoteProject | null;
  recents: readonly ProjectRecent[];
  projectQuery: string;
  freshWorkspace?: boolean;
}): Readonly<{
  label: string;
  recentItems: (compare?: (a: RecentPlace, b: RecentPlace) => number) => RecentPlace[];
  search: ReturnType<typeof projectSearch>;
}> {
  const folder = params.folder.trim();
  const selectedProject = params.selectedProject;
  const query = params.projectQuery.trim();
  const search = projectSearch(query);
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
    search,
    recentItems(compare) {
      const places = params.recents.filter((row) => row.kind !== "project");
      let workspace = places.find(
        (row) => row.kind === "folder" && row.folder === params.workspace,
      );
      if (params.workspace && !workspace) {
        workspace = {
          kind: "folder",
          folder: params.workspace,
          displayName: pathDisplayName(params.workspace),
        };
        places.unshift(workspace);
      }
      if (compare) {
        places.sort(compare);
      }
      if (query) {
        return places.filter((row) =>
          search.matches(row.displayName, row.kind === "folder" ? row.folder : row.url),
        );
      }
      const preview = places.slice(0, 5);
      if (workspace && !preview.includes(workspace)) {
        preview[4] = workspace;
      }
      return preview;
    },
  };
}

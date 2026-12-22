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

export type DraftRemoteProject = Readonly<{
  identity: string;
  cloneUrl: string;
  defaultBranch?: string;
  projectId?: string;
}>;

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
  recents: readonly Exclude<ProjectRecent, { kind: "project" }>[];
  showWorkspace: boolean;
  search: ReturnType<typeof projectSearch>;
}> {
  const folder = params.folder.trim();
  const selectedProject = params.selectedProject;
  const query = params.projectQuery.trim();
  const search = projectSearch(query);
  const recents = params.recents.filter((recent) => recent.kind !== "project");
  const workspaceRecent = recents.find(
    (recent) => recent.kind === "folder" && recent.folder === params.workspace,
  );
  const showWorkspace =
    Boolean(params.workspace) && !workspaceRecent && search.matches(params.workspace);
  const visibleRecents = query
    ? recents.filter((recent) =>
        search.matches(recent.displayName, recent.kind === "folder" ? recent.folder : recent.url),
      )
    : recents.slice(0, showWorkspace ? 4 : 5);
  if (!query && workspaceRecent && !visibleRecents.includes(workspaceRecent)) {
    visibleRecents[visibleRecents.length - 1] = workspaceRecent;
  }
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
    recents: visibleRecents,
    showWorkspace,
  };
}

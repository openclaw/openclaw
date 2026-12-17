import { flush } from "solid-js";
import { i18n } from "../../../i18n/index.ts";
import { registerMemoryWikiPanelEnglish } from "../../../i18n/locales/en-memory-wiki-panel.ts";
import { en } from "../../../i18n/locales/en.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { renderMemoryWikiPanel } from "./view.tsx";

export const fullMemoryWikiPanelViewAccess: Parameters<typeof renderMemoryWikiPanel>[0]["access"] =
  {
    canOpenConfig: true,
  };

type MemoryWikiPanelProps = Parameters<typeof renderMemoryWikiPanel>[0];

export function createMemoryWikiPanelViewProps(
  viewState: MemoryWikiPanelProps["viewState"],
  overrides: Partial<MemoryWikiPanelProps> = {},
): MemoryWikiPanelProps {
  const props: MemoryWikiPanelProps = {
    access: fullMemoryWikiPanelViewAccess,
    viewState,
    selectedAgentId: "main",
    readImports: () => props.wikiImportInsights,
    readOverview: () => props.wikiOverview,
    memoryWikiEnabled: true,
    onOpenKnowledge: undefined,
    wikiImportInsightsLoading: false,
    wikiImportInsights: null,
    wikiOverviewLoading: false,
    wikiOverview: null,
    onRefreshImports: () => {},
    onRefreshWikiOverview: () => {},
    onOpenConfig: async () => {},
    onOpenWikiPage: async () => {},
    onCloseWikiPreview: () => {},
    wikiPreview: null,
    onViewStateChange: (update) => update(viewState),
    ...overrides,
  };
  return props;
}

export function installMemoryWikiPanelViewTestTranslations(): () => void {
  i18n.registerTranslation("en", { ...en, ...registerMemoryWikiPanelEnglish.catalog });
  return () => i18n.registerTranslation("en", en);
}

const mounts = new WeakMap<HTMLElement, () => void>();

export function renderMemoryWikiPanelView(props: MemoryWikiPanelProps, container: HTMLElement) {
  mounts.get(container)?.();
  const mounted = mountSolid(() => renderMemoryWikiPanel(props), { container });
  mounts.set(container, mounted.unmount);
  flush();
}

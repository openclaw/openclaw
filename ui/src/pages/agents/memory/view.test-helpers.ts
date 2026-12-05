import { flush } from "solid-js";
import { i18n } from "../../../i18n/index.ts";
import { registerDreamingEnglish } from "../../../i18n/locales/en-dreaming.ts";
import { en } from "../../../i18n/locales/en.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { MemoryWiki } from "./view.tsx";

type WikiProps = Parameters<typeof MemoryWiki>[0];

export function createWikiViewProps(
  viewState: WikiProps["viewState"],
  overrides: Partial<WikiProps> = {},
): WikiProps {
  const props: WikiProps = {
    viewState,
    selectedAgentId: "main",
    canOpenConfig: true,
    configOpening: false,
    readImports: () => props.wikiImportInsights,
    readOverview: () => props.wikiOverview,
    memoryWikiEnabled: true,
    onOpenKnowledge: undefined,
    wikiImportInsightsLoading: false,
    wikiImportInsights: null,
    wikiOverviewLoading: false,
    wikiOverview: null,
    onOpenConfig: async () => {},
    onOpenWikiPage: async () => {},
    onCloseWikiPreview: () => {},
    wikiPreview: null,
    onViewStateChange: (update) => update(viewState),
    ...overrides,
  };
  return props;
}

export function installWikiViewTestTranslations(): () => void {
  i18n.registerTranslation("en", { ...en, ...registerDreamingEnglish.catalog });
  return () => i18n.registerTranslation("en", en);
}

const mounts = new WeakMap<HTMLElement, () => void>();

export function renderWikiView(props: WikiProps, container: HTMLElement) {
  mounts.get(container)?.();
  const mounted = mountSolid(() => MemoryWiki(props), { container });
  mounts.set(container, mounted.unmount);
  flush();
}

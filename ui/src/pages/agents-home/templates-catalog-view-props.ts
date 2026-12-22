import type { TemplatePluginPresentation } from "./template-plugin-icon.tsx";
import type { TemplateAddFailure } from "./templates-add-agent.ts";
import type {
  TemplateCatalogDetail,
  TemplateCatalogEntry,
  TemplateCatalogIntegration,
} from "./templates-catalog-client.ts";

export type TemplatesCatalogViewProps = {
  basePath: string;
  modal?: boolean;
  selected: TemplateCatalogEntry | null;
  detail: TemplateCatalogDetail | null;
  readDetail: () => TemplateCatalogDetail | null;
  detailRequest: Promise<TemplateCatalogDetail | null> | undefined;
  readInstalledPluginPreview: (
    ref: string,
    version: string,
  ) => Promise<TemplatePluginPresentation | undefined>;
  readPluginPresentation: (
    item: TemplateCatalogIntegration,
  ) => TemplatePluginPresentation | null | undefined;
  addFailure: Pick<TemplateAddFailure, "entry" | "message" | "catalogShelf"> | null;
  applying: boolean;
  consentWarning: string | null;
  canAdd: boolean;
  preview?: {
    name: string;
    content: string | null;
    request: Promise<void>;
  } | null;
  readPreview?: () => void;
  onClosePreview?: () => void;
  onOpenPreview: (kind: "instruction" | "skill", name: string) => void;
  readInstruction?: (name: string) => Promise<string>;
  onBack: () => void;
  onRetryDetail: () => void;
  onConfirm: () => void | Promise<void>;
  onConfirmConsent: () => void | Promise<void>;
  onCancelConsent: () => void;
};

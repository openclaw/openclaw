import type {
  InstalledPluginIndex,
  InstalledPluginIndexRecord,
} from "./installed-plugin-index-types.js";
import type { InspectionNativeEsmRetention } from "./plugin-cache-artifacts.js";
import type {
  PluginNativeCaptureRoot,
  PluginSourceCaptureStorage,
} from "./plugin-native-root.types.js";
import type {
  PluginNativeArtifactFact,
  PluginNativeNamespaceFact,
  PluginSourceAdmissionPublication,
  PluginSourceAdmissionReceipt,
} from "./plugin-source-admission.types.js";

export type AdmissionState = {
  readonly viewKey: string;
  readonly captureStorage: PluginSourceCaptureStorage;
  readonly publicationStateDir: string;
  readonly artifactPreservingReadOnly: boolean;
  createRoot(): PluginNativeCaptureRoot;
  preparedIndexes: WeakSet<InstalledPluginIndex>;
  owners: Map<
    string,
    Pick<
      InstalledPluginIndexRecord,
      "pluginId" | "rootDir" | "installRecordHash" | "source" | "setupSource" | "sourceAdmissions"
    >
  >;
  managedRoots: Map<string, "retained-npm" | "installed">;
  receipts: Map<string, PluginSourceAdmissionReceipt>;
  receiptInventoryComplete: boolean;
  files: Map<string, PluginNativeArtifactFact>;
  namespaces: Map<string, PluginNativeNamespaceFact>;
  pins: Map<string, () => void>;
  roots: Set<PluginNativeCaptureRoot>;
  pending: Set<Promise<void>>;
  publications: Map<string, { data: PluginSourceAdmissionPublication; run(): Promise<void> }>;
  publishing: Set<string>;
  borrowers: Set<object>;
  inspectionNativeEsm?: InspectionNativeEsmRetention;
};

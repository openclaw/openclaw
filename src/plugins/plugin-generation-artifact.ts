import path from "node:path";
import {
  createPluginGenerationArtifact,
  type PluginGenerationArtifact,
} from "./plugin-generation-capture.js";
import { nativeAdmissionStateFor } from "./plugin-native-admission-state.js";
import { withPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import { createPluginSourceAdmissionPublisher } from "./plugin-source-admission-store.js";

export type { PluginGenerationArtifact } from "./plugin-generation-capture.js";

export function capturePluginGenerationArtifact(
  ...args: Parameters<typeof createPluginGenerationArtifact>
): PluginGenerationArtifact {
  const state = nativeAdmissionStateFor();
  const publisher =
    state.owners.has(path.resolve(args[0])) && !state.artifactPreservingReadOnly
      ? createPluginSourceAdmissionPublisher({ stateDir: state.publicationStateDir })
      : undefined;
  return withPluginSourceAdmissionPublisher(publisher, () =>
    createPluginGenerationArtifact(...args),
  );
}

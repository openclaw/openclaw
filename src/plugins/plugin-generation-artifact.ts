import path from "node:path";
import {
  createPluginGenerationArtifactSteps,
  type PluginGenerationArtifact,
} from "./plugin-generation-capture.js";
import { drainPluginGenerationSteps } from "./plugin-generation-steps.js";
import { nativeAdmissionStateFor } from "./plugin-native-admission-state.js";
import { withPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import { createPluginSourceAdmissionPublisher } from "./plugin-source-admission-store.js";

export type { PluginGenerationArtifact } from "./plugin-generation-capture.js";

export function capturePluginGenerationArtifact(
  ...args: Parameters<typeof createPluginGenerationArtifactSteps>
): PluginGenerationArtifact {
  return drainPluginGenerationSteps(capturePluginGenerationArtifactSteps(...args));
}

export function* capturePluginGenerationArtifactSteps(
  ...args: Parameters<typeof createPluginGenerationArtifactSteps>
): Generator<undefined, PluginGenerationArtifact, void> {
  const state = nativeAdmissionStateFor();
  const rootDir = typeof args[0] === "string" ? args[0] : args[0].rootDir;
  const publisher =
    state.owners.has(path.resolve(rootDir)) && !state.artifactPreservingReadOnly
      ? createPluginSourceAdmissionPublisher({ stateDir: state.publicationStateDir })
      : undefined;
  const steps = createPluginGenerationArtifactSteps(...args);
  // Each batch resumes in the loader's context. Keep publication scoped to this capture.
  const advance = () => withPluginSourceAdmissionPublisher(publisher, () => steps.next());
  let step = advance();
  while (!step.done) {
    try {
      yield;
    } catch (error) {
      // Propagate cancellation through the source owner's partial-copy cleanup.
      step = withPluginSourceAdmissionPublisher(publisher, () => steps.throw(error));
      continue;
    }
    step = advance();
  }
  return step.value;
}

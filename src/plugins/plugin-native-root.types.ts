import type { PluginNativeNamespaceFact } from "./plugin-source-admission.types.js";

export type PluginSourceCaptureStorage = Readonly<{
  stateDir: string;
  placement: "state" | "temporary";
}>;

export type PluginNativeCaptureRoot = {
  directory: string;
  /** Physical token-backed generation that owns this native directory. */
  generationRoot?: string;
  redirectedGeneration?: PluginNativeNamespaceFact["redirectedGeneration"];
  commit(): void | Promise<void>;
  dispose(): void;
  disposeAsync(): Promise<void>;
};

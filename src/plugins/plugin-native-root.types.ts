export type PluginSourceCaptureStorage = Readonly<{
  stateDir: string;
  placement: "state" | "temporary";
}>;

export type PluginNativeCaptureRoot = {
  directory: string;
  /** Physical token-backed generation that owns this native directory. */
  generationRoot?: string;
  commit(): void | Promise<void>;
  dispose(): void;
  disposeAsync(): Promise<void>;
};

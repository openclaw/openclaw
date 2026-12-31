export type PluginSourceCaptureStorage = Readonly<{
  stateDir: string;
  placement: "state" | "temporary";
}>;

export type PluginNativeCaptureRoot = {
  directory: string;
  commit(): void | Promise<void>;
  dispose(): void;
  disposeAsync(): Promise<void>;
};

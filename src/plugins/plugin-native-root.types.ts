export type PluginSourceCaptureStorage = Readonly<{
  stateDir: string;
  placement: "state" | "temporary";
}>;

export type PluginNativeCaptureRoot = {
  directory: string;
  commit(): void | Promise<void>;
  dispose(track?: (cleanup: Promise<void>) => void): void;
  disposeAsync(): Promise<void>;
};

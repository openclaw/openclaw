import type { NativeWorkerFailure } from "../infra/worker-native-error.js";
import type {
  PluginNativeCaptureRoot,
  PluginSourceCaptureStorage,
} from "./plugin-native-root.types.js";
import type { PluginRecoveryCaptureInput } from "./plugin-recovery-source-copy.js";
export const PLUGIN_CAPTURE_RESOURCE_PORT = "pluginCaptureResourcePort";
export type PluginCaptureResourceInput = { owner: string; role: "owner" | "execution" };
export type PluginCaptureResourceCommand =
  | {
      type: "source";
      captureId: number;
      storage: PluginSourceCaptureStorage;
      prefix: string;
      purpose?: "module-preparation";
    }
  | { type: "native"; captureId: number; storage: PluginSourceCaptureStorage }
  | { type: "recovery"; captureId: number; input: PluginRecoveryCaptureInput }
  | { type: "release-source"; captureId: number }
  | { type: "commit-native" | "release-native"; rootId: number }
  | { type: "loaded"; filename: string };
export type PluginCaptureResourceRequest = { id: number; command: PluginCaptureResourceCommand };
export type PluginCaptureResourceRoot = {
  id: number;
  directory: string;
  managedRoot?: string;
  generationRoot?: string;
  redirectedGeneration?: PluginNativeCaptureRoot["redirectedGeneration"];
};
export type PluginCaptureResourceReply =
  | {
      id: number;
      ok: true;
      root?: PluginCaptureResourceRoot;
      copiedBytes?: number;
      hashReadBytes?: number;
      capturedIdentities?: Map<string, string>;
      retainBrokerUntilProcessExit?: boolean;
    }
  | { id: number; ok: false; error: NativeWorkerFailure; sourceAcquisitionFailure?: true };
export type PluginCaptureRootAnnouncement = { captureId: number; root: PluginCaptureResourceRoot };

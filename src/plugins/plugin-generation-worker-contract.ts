import type { MessagePort } from "node:worker_threads";
import type { PluginInstallRoots } from "./install-root-context.js";
import type { BundledPluginReloadSource } from "./plugin-bundled-reload.js";
import type { PluginCaptureResourceRoot } from "./plugin-capture-native-resource.types.js";
import type { PluginGenerationMetrics } from "./plugin-generation-metrics.js";
import type { GenerationWireValue } from "./plugin-generation-worker-codec.js";
import type { AdmissionState } from "./plugin-native-admission-state.types.js";
import type { PluginSourceCaptureStorage } from "./plugin-native-root.types.js";
import type { PluginSourceSnapshotDescriptor } from "./plugin-source-snapshot.types.js";

type PluginGenerationInspection =
  | {
      kind: "dependencies";
      entries: readonly { rootDir: string; entryFile: string }[];
      dependencyRoot?: string;
    }
  | {
      kind: "sources";
      entries: readonly { pluginId: string; rootDir: string; entryFile?: string }[];
    };

export type GenerationWorkerInput = (
  | {
      operation: "capture";
      captureId: number;
      rootDir: string;
      entryFile?: string | readonly string[];
      hostRoot?: string;
      bundledReloadSource?: BundledPluginReloadSource;
      storage: PluginSourceCaptureStorage;
      installRoots: PluginInstallRoots;
      readOnly: boolean;
      retainSourceCustody?: boolean;
      independentOperationSource?: true;
      sourceCustodyId?: number;
      sourceCustodyDigest?: string;
      inspection?: PluginGenerationInspection;
      sourceSnapshot?: { descriptor: PluginSourceSnapshotDescriptor; stateDir: string };
      snapshotPublication?: { stateDir: string };
      admission: Pick<
        AdmissionState,
        "owners" | "managedRoots" | "receipts" | "files" | "namespaces"
      >;
      callbackPort?: MessagePort;
      progressSignal?: Int32Array<SharedArrayBuffer>;
    }
  | {
      operation: "call";
      captureId: number;
      handle: number;
      args: GenerationWireValue[];
      asynchronous: boolean;
    }
) & { nativeLoads?: string[] };
export type GenerationWorkerReply = (
  | { value: GenerationWireValue; resources: number; admission?: GenerationWireValue }
  | {
      error: {
        message: string;
        name: string;
        stack?: string;
        code?: string;
        artifactPath?: string;
        modulePath?: string;
      };
      sourceAcquisitionFailure?: true;
      resources: number;
    }
) & { released?: number[]; metrics?: PluginGenerationMetrics };
export type GenerationWorkerCallback =
  | { kind: "native-root-reference"; id: number; directory: string; signal: Int32Array }
  | {
      kind: "callback-result";
      id: number;
      root?: PluginCaptureResourceRoot;
      error?: string;
    }
  | { kind: "native-load"; filename: string };

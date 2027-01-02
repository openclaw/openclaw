import type {
  WorkerTaskPoolOptions as RuntimePoolOptions,
  WorkerTaskPoolOwnerOptions as RuntimeOwnerOptions,
} from "@openclaw/worker-runtime";
import type { RetainedNativeWorkerSource } from "./worker-native-lifecycle.js";
import type { NativeWorkerResourceDescriptor } from "./worker-native-lifecycle.types.js";
import type { WorkerPoolClass } from "./worker-pool-sizing.js";

export type {
  WorkerTaskInput,
  WorkerTaskOptions,
  WorkerTaskResponse,
  OwnedWorkerTaskOptions,
} from "@openclaw/worker-runtime";

export type WorkerTaskPoolOptions<Output> = RuntimePoolOptions<Output> & {
  workerClass?: WorkerPoolClass;
};

export type WorkerTaskPoolOwnerOptions = RuntimeOwnerOptions & {
  databaseAccess?: "read-only";
  dedicated?: true;
  nativeSource?: RetainedNativeWorkerSource;
  nativeResource?: NativeWorkerResourceDescriptor;
};

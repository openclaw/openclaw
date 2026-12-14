import os from "node:os";
import type { MessagePort } from "node:worker_threads";
import { resolveStateDir } from "../config/state-dir.js";
import type {
  ContainerEnvFileInput,
  ContainerEnvFileReply,
} from "./container-env-file.resource.js";
import { getNodeTrustedWritableAncestors } from "./node-filesystem-policy.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import { DEFAULT_POSIX_TMP_ROOT } from "./tmp-openclaw-dir.js";
import { decodeNativeWorkerFailure } from "./worker-native-error.js";
import { captureRetainedNativeWorkerSource } from "./worker-native-lifecycle.js";
import { nativePortIsOpen } from "./worker-native-port.js";

async function receiveStagedPath(port: MessagePort): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const onMessage = (reply: ContainerEnvFileReply) => {
    if ("error" in reply) {
      reject(decodeNativeWorkerFailure(reply.error));
    } else {
      resolve(reply.path);
    }
  };
  const onClose = () => reject(new Error("Container environment staging resource closed"));
  port.once("message", onMessage);
  port.once("close", onClose);
  port.once("messageerror", reject);
  try {
    if (!nativePortIsOpen(port)) {
      onClose();
    }
    return await promise;
  } finally {
    port.off("message", onMessage);
    port.off("close", onClose);
    port.off("messageerror", reject);
  }
}

export async function stageContainerEnvFile(content: string) {
  // The broker keeps the original descriptors through engine consumption.
  // Its independent resource does not occupy an execution worker in that interval.
  const source = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
  const resource = await source.captureIndependentResource(
    resolveRuntimeProcessEntrypointUrl("containerEnvFileResource"),
    {
      content,
      stateDir: resolveStateDir(),
      preferredDir: process.env.OPENCLAW_INTERNAL_WORKER_TMPDIR ?? DEFAULT_POSIX_TMP_ROOT,
      tmpDir: os.tmpdir(),
      trustedWritableAncestors: getNodeTrustedWritableAncestors(),
    } satisfies ContainerEnvFileInput,
  );
  let close: Promise<void> | undefined;
  const cleanup = () =>
    (close ??= resource.close().catch((error: unknown) => {
      close = undefined;
      throw error;
    }));
  source.retain(resource, cleanup);
  try {
    const path = await receiveStagedPath(resource.port);
    resource.unref();
    return { path, cleanup };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

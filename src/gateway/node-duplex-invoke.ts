import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { NODE_DUPLEX_INVOKE_IDLE_TIMEOUT_MS } from "../infra/node-commands.js";
import { createNodeDuplexEndpoint } from "../infra/node-duplex-framing.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { assertionSucceeds } from "../shared/assertion.js";
import { createDeferredCore } from "../shared/deferred.js";
import { NodeInvokeNotPendingError } from "./node-registry.invoke-stream.js";
import type { GatewayNodeInvokeStream } from "./server-methods/client-types.js";

export type GatewayNodeDuplexInvoke = (
  params: Parameters<PluginRuntime["nodes"]["invoke"]>[0],
  stream?: GatewayNodeInvokeStream,
  signal?: AbortSignal,
) => Promise<unknown>;

export async function openOwnedGatewayNodeDuplex(options: {
  params: Parameters<PluginRuntime["nodes"]["openDuplex"]>[0];
  invokeNode: GatewayNodeDuplexInvoke;
  sendInvokeInput: (invokeId: string, frame: unknown) => void;
  signal: AbortSignal;
  assertCurrent: () => void;
}): ReturnType<PluginRuntime["nodes"]["openDuplex"]> {
  const { params, invokeNode } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, options.signal]);
  let invokeId: string | undefined;
  let framedReady = false;
  const ready = createDeferredCore();
  const assertRuntimeCurrent = () => {
    try {
      signal.throwIfAborted();
      options.assertCurrent();
      params.assertCurrent?.();
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  };
  const isRuntimeCurrent = () => assertionSucceeds(assertRuntimeCurrent);
  assertRuntimeCurrent();
  const endpoint = createNodeDuplexEndpoint({
    requireReady: true,
    maxMessageBytes: params.maxMessageBytes,
    maxOutstandingDeliveryBytes: params.maxOutstandingDeliveryBytes,
    async sendFrame(frame) {
      assertRuntimeCurrent();
      if (!invokeId || !framedReady) {
        throw new Error("Node duplex command is not ready for binary messages.");
      }
      try {
        options.sendInvokeInput(invokeId, frame);
      } catch (error) {
        if (error instanceof NodeInvokeNotPendingError) {
          await invocation;
        }
        throw error;
      }
    },
    onReady() {
      if (!invokeId) {
        throw new Error("Node duplex command announced readiness before its dispatch.");
      }
      framedReady = true;
      ready.resolve();
    },
    onError: (error) => controller.abort(error),
  });
  const onAbort = () => endpoint.close();
  signal.addEventListener("abort", onAbort, { once: true });
  const invocation = invokeNode(
    params,
    {
      onProgress: (chunk) => {
        assertRuntimeCurrent();
        endpoint.receive(chunk);
      },
      onDispatchReady: (id) => {
        assertRuntimeCurrent();
        invokeId = id;
      },
      isRuntimeCurrent,
      idleTimeoutMs: resolveTimeoutMs(
        "infra.node-commands.node-duplex-invoke-idle",
        NODE_DUPLEX_INVOKE_IDLE_TIMEOUT_MS,
      ),
    },
    signal,
  );
  const closed = invocation
    .then(async (result) => {
      if (!invokeId || !framedReady) {
        throw new Error("Node command completed without opening a ready duplex invocation.");
      }
      await endpoint.drain();
      return result;
    })
    .catch((error: unknown) => {
      controller.abort(error);
      throw error;
    })
    .finally(() => {
      signal.removeEventListener("abort", onAbort);
      endpoint.close();
      controller.abort(new Error("Node duplex command has closed."));
    });
  void closed.catch(ready.reject);
  await ready.promise;
  return {
    async send(message) {
      try {
        await endpoint.send(message);
      } catch (error) {
        assertRuntimeCurrent();
        throw error;
      }
    },
    onMessage: (listener) => {
      assertRuntimeCurrent();
      return endpoint.onMessage(listener);
    },
    closed,
    close: () => controller.abort(new Error("Node duplex channel closed by its caller.")),
  };
}

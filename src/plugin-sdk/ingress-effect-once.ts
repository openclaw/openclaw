import { createClaimableDedupe, runClaimableDedupeClaimLoop } from "./persistent-dedupe.js";

const INGRESS_EFFECT_ONCE_NAMESPACE_PREFIX = "ingress-effect-once";

class IngressEffectRunFailedError extends Error {
  constructor() {
    super("ingress effect failed before its durable commit");
    this.name = "IngressEffectRunFailedError";
  }
}

export function createIngressEffectOnce(params: {
  pluginId: string;
  namespacePrefix: string;
  ttlMs: number;
  stateMaxEntries: number;
  memoryMaxSize?: number;
  onDiskError?: (error: unknown) => void;
}): {
  runOnce: <T>(params: {
    eventId: string;
    effect: string;
    run: () => Promise<T>;
  }) => Promise<{ kind: "executed"; value: T } | { kind: "replayed" }>;
} {
  const dedupe = createClaimableDedupe({
    pluginId: params.pluginId,
    namespacePrefix: INGRESS_EFFECT_ONCE_NAMESPACE_PREFIX,
    ttlMs: params.ttlMs,
    stateMaxEntries: params.stateMaxEntries,
    memoryMaxSize: params.memoryMaxSize ?? params.stateMaxEntries,
    onDiskError: (error) => {
      params.onDiskError?.(error);
      throw error;
    },
  });

  return {
    runOnce: async <T>(effectParams: {
      eventId: string;
      effect: string;
      run: () => Promise<T>;
    }): Promise<{ kind: "executed"; value: T } | { kind: "replayed" }> => {
      const key = JSON.stringify([effectParams.effect, effectParams.eventId]);
      const namespace = params.namespacePrefix;

      const claim = await runClaimableDedupeClaimLoop(
        () => dedupe.claim(key, { namespace }),
        (error) => {
          if (error instanceof IngressEffectRunFailedError) {
            return true;
          }
          throw error;
        },
      );
      if (claim.kind === "duplicate") {
        return { kind: "replayed" };
      }

      let value: T;
      try {
        value = await effectParams.run();
      } catch (error) {
        dedupe.release(key, { namespace, error: new IngressEffectRunFailedError() });
        throw error;
      }
      try {
        await dedupe.commit(key, { namespace });
      } catch (error) {
        try {
          await dedupe.forget(key, {
            namespace,
            onDiskError: (cleanupError) => {
              throw cleanupError;
            },
          });
        } catch {}
        throw error;
      }
      return { kind: "executed", value };
    },
  };
}

import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { throwIfSettledRejected } from "../infra/error-graph-internal.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  COMPUTER_EXECUTION_ID_PATTERN,
  parseComputerActResult,
  parseScreenSnapshotResult,
  type ComputerUseCapabilityDescriptor,
} from "./computer-use-contract.js";
import type {
  OpenClawPluginNodeHostCommand,
  OpenClawPluginNodeHostCommandAvailabilityContext,
  OpenClawPluginNodeHostCommandContext,
} from "./types.node-host.js";

type ComputerUseExecution = {
  snapshot(
    paramsJSON: string | null | undefined,
    signal?: AbortSignal,
    assertAuthority?: () => void,
  ): Promise<string>;
  act(
    paramsJSON: string | null | undefined,
    signal?: AbortSignal,
    assertAuthority?: () => void,
  ): Promise<string>;
  close(reason: string): Promise<void>;
};

export type ComputerUseProvider = {
  id: string;
  label: string;
  capabilities(): ComputerUseCapabilityDescriptor;
  /**
   * Opt in only when snapshot and act check assertAuthority at the final driver
   * effect, including after queueing. Unscoped snapshots must not authorize input.
   */
  supportsRevocableDesktop?: true;
  isAvailable(): boolean;
  prepare?: (context: OpenClawPluginNodeHostCommandAvailabilityContext) => Promise<void> | void;
  watchAvailability?: OpenClawPluginNodeHostCommand["watchAvailability"];
  openExecution(context: {
    executionId: string;
    sessionKey?: string;
  }): Promise<ComputerUseExecution>;
};

type ComputerUseRegistrationApi = {
  registerNodeHostCommand(command: OpenClawPluginNodeHostCommand): void;
};

export function registerComputerUseProvider(
  api: ComputerUseRegistrationApi,
  provider: ComputerUseProvider,
): void {
  const supportsRevocableDesktop = provider.supportsRevocableDesktop === true;
  let execution:
    | {
        id: string;
        promise: Promise<ComputerUseExecution>;
        viewerOnly: boolean;
        consumers: number;
      }
    | undefined;
  let closingPromise: Promise<void> | undefined;
  let pendingClose: Promise<void> | undefined;
  type Standalone = {
    closing?: Promise<void>;
    pending?: Promise<void>;
    close(reason: string): Promise<void>;
  };
  const standalone = new Set<Standalone>();
  // Acquisitions must also see failed cleanup. Retirements join only in-flight
  // closes so that a failed owner can be retried without blocking other cleanup.
  const closeBarrier = (kind: "acquire" | "retire") => {
    const scoped = kind === "acquire" ? closingPromise : pendingClose;
    if (scoped) {
      return scoped;
    }
    for (const owner of standalone) {
      const close = kind === "acquire" ? owner.closing : owner.pending;
      if (close) {
        return close;
      }
    }
    return undefined;
  };
  const hasActiveWork = () =>
    standalone.size > 0 ||
    execution !== undefined ||
    closingPromise !== undefined ||
    pendingClose !== undefined;
  const prepare = (context: OpenClawPluginNodeHostCommandAvailabilityContext) =>
    provider.prepare?.(context);

  const executionEnvelopeFromParams = (paramsJSON: string | null | undefined) => {
    let value: unknown;
    try {
      value = JSON.parse(paramsJSON ?? "{}");
    } catch {
      throw new Error("COMPUTER_INVALID_REQUEST: params must be valid JSON");
    }
    const executionId = isRecord(value) ? value.executionId : undefined;
    if (executionId === undefined) {
      return { executionId: undefined, value };
    }
    if (
      typeof executionId !== "string" ||
      !new RegExp(COMPUTER_EXECUTION_ID_PATTERN, "u").test(executionId)
    ) {
      throw new Error("COMPUTER_INVALID_REQUEST: executionId is required");
    }
    return { executionId, value };
  };
  const openExecution = (executionId: string, context?: OpenClawPluginNodeHostCommandContext) =>
    provider.openExecution(
      context?.sessionKey ? { executionId, sessionKey: context.sessionKey } : { executionId },
    );
  const getExecution = async (
    executionId: string,
    context?: OpenClawPluginNodeHostCommandContext,
    viewerOnly = false,
  ): Promise<ComputerUseExecution> => {
    for (
      let barrier = closeBarrier("acquire");
      barrier !== undefined;
      barrier = closeBarrier("acquire")
    ) {
      await barrier;
    }
    context?.signal?.throwIfAborted();
    if (execution?.viewerOnly && !viewerOnly) {
      await closeExecution(execution.id, "agent-acquired");
      return await getExecution(executionId, context);
    }
    if (execution && execution.id !== executionId) {
      throw new Error("COMPUTER_HOST_BUSY: another provider execution owns this computer");
    }
    if (!execution) {
      const opened = openExecution(executionId, context);
      opened.catch(() => {
        if (execution?.promise === opened) {
          execution = undefined;
        }
      });
      execution = { id: executionId, promise: opened, viewerOnly, consumers: 0 };
    }
    return execution.promise;
  };
  const closeCurrentExecution = (
    executionId: string | undefined,
    reason: string,
  ): Promise<void> => {
    const current = execution;
    if (!current || (executionId !== undefined && current.id !== executionId)) {
      return Promise.resolve();
    }
    if (pendingClose) {
      return pendingClose;
    }
    const close = current.promise.then(async (opened) => await opened.close(reason));
    pendingClose = close;
    closingPromise = close;
    void close.then(
      () => {
        if (execution === current) {
          execution = undefined;
        }
        pendingClose = undefined;
        closingPromise = undefined;
      },
      () => {
        pendingClose = undefined;
        if (execution !== current) {
          closingPromise = undefined;
        }
      },
    );
    return close;
  };
  const closeExecution = (executionId: string | undefined, reason: string): Promise<void> => {
    if (!closeBarrier("retire")) {
      return closeCurrentExecution(executionId, reason);
    }
    const joined = (async () => {
      for (
        let barrier = closeBarrier("retire");
        barrier !== undefined;
        barrier = closeBarrier("retire")
      ) {
        const standaloneClose = barrier !== pendingClose;
        const matchesClosingOwner = executionId === undefined || execution?.id === executionId;
        try {
          await barrier;
        } catch (error) {
          if (standaloneClose) {
            continue;
          }
          if (matchesClosingOwner) {
            throw error;
          }
          return;
        }
      }
      await closeCurrentExecution(executionId, reason);
    })();
    void joined.catch(() => {});
    return joined;
  };

  const closeAll = async (reason: string) => {
    const results = await Promise.allSettled([
      closeExecution(undefined, reason),
      ...[...standalone].map((owner) => owner.close(reason)),
    ]);
    throwIfSettledRejected(results, "computer provider shutdown failed");
  };

  const captureStandalone = async (
    paramsJSON: string | null | undefined,
    context?: OpenClawPluginNodeHostCommandContext,
  ) => {
    for (
      let barrier = closeBarrier("acquire");
      barrier !== undefined;
      barrier = closeBarrier("acquire")
    ) {
      await barrier;
    }
    context?.signal?.throwIfAborted();
    let opened: ComputerUseExecution | undefined;
    const settled = createDeferredCore();
    const owner: Standalone = {
      close(reason) {
        if (!owner.pending) {
          owner.pending = settled.promise.then(async () => {
            try {
              await opened?.close(reason);
              standalone.delete(owner);
            } finally {
              owner.pending = undefined;
            }
          });
          owner.closing = owner.pending;
        }
        return owner.pending;
      },
    };
    const assertCurrent = () => {
      context?.signal?.throwIfAborted();
      if (owner.closing) {
        throw new Error("COMPUTER_STALE_OBSERVATION: standalone capture stopped");
      }
    };
    standalone.add(owner);
    let result: string;
    try {
      opened = await openExecution(randomUUID(), context);
      assertCurrent();
      result = await opened.snapshot(paramsJSON, context?.signal);
      assertCurrent();
    } finally {
      settled.resolve();
      await owner.close("snapshot-complete");
    }
    context?.signal?.throwIfAborted();
    return result;
  };

  api.registerNodeHostCommand({
    command: "screen.snapshot",
    cap: "screen",
    dangerous: false,
    prepare,
    isAvailable: () => provider.isAvailable(),
    hasActiveWork,
    watchAvailability: (context, onChange) => {
      const stopWatching = provider.watchAvailability?.(context, onChange);
      let availabilityStop: Promise<void> | undefined;
      return async () => {
        availabilityStop ??= Promise.resolve()
          .then(() => stopWatching?.())
          .catch((error: unknown) => {
            availabilityStop = undefined;
            throw error;
          });
        const results = await Promise.allSettled([availabilityStop, closeAll("node-host-stop")]);
        throwIfSettledRejected(results, "computer provider shutdown failed");
      };
    },
    onDisconnect: async () => await closeAll("gateway-disconnect"),
    handle: async (paramsJSON, _io, context) => {
      const envelope = executionEnvelopeFromParams(paramsJSON);
      if (envelope.executionId) {
        return await (
          await getExecution(envelope.executionId, context)
        ).snapshot(paramsJSON, context?.signal);
      }
      if (!supportsRevocableDesktop) {
        return await captureStandalone(paramsJSON, context);
      }
      const existing = execution;
      const opened = await getExecution(existing?.id ?? randomUUID(), context, true);
      const owner = execution;
      if (!owner || (await owner.promise) !== opened) {
        throw new Error("COMPUTER_STALE_OBSERVATION: desktop execution changed");
      }
      owner.consumers++;
      const assertCurrent = () => {
        context?.signal?.throwIfAborted();
        if (execution !== owner || closingPromise) {
          throw new Error("COMPUTER_STALE_OBSERVATION: desktop execution changed");
        }
      };
      try {
        assertCurrent();
        const result = await opened.snapshot(paramsJSON, undefined, assertCurrent);
        assertCurrent();
        return result;
      } finally {
        owner.consumers--;
        if (execution === owner && owner.viewerOnly && owner.consumers === 0) {
          await closeExecution(owner.id, "snapshot-complete");
        }
      }
    },
  });
  const desktop: Pick<OpenClawPluginNodeHostCommand, "openDesktop"> = {
    openDesktop: async (context) => {
      context.assertCurrent();
      context.signal.throwIfAborted();
      const id = execution?.id ?? randomUUID();
      const opened = await getExecution(id, undefined, true);
      const owner = execution;
      if (!owner || owner.id !== id || (await owner.promise) !== opened) {
        throw new Error("COMPUTER_STALE_OBSERVATION: desktop execution changed");
      }
      owner.consumers++;
      let closed = false;
      const assertCurrent = (signal: AbortSignal) => {
        context.assertCurrent();
        context.signal.throwIfAborted();
        signal.throwIfAborted();
        if (closed || execution !== owner || closingPromise) {
          throw new Error("COMPUTER_STALE_OBSERVATION: desktop execution changed");
        }
      };
      return {
        snapshot: async (signal) => {
          assertCurrent(signal);
          const result: unknown = JSON.parse(
            await opened.snapshot(
              JSON.stringify({
                executionId: owner.id,
                screenIndex: 0,
                maxWidth: 1600,
                format: "jpeg",
                quality: 0.72,
              }),
              undefined,
              () => assertCurrent(signal),
            ),
          );
          assertCurrent(signal);
          return { ...parseScreenSnapshotResult(result), referenceWidth: 1600 };
        },
        act: async (params, signal) => {
          assertCurrent(signal);
          const result: unknown = JSON.parse(
            await opened.act(JSON.stringify({ ...params, executionId: owner.id }), undefined, () =>
              assertCurrent(signal),
            ),
          );
          return parseComputerActResult(result);
        },
        close: async (reason) => {
          if (!closed) {
            closed = true;
            owner.consumers--;
          }
          if (execution === owner && owner.viewerOnly && owner.consumers === 0) {
            await closeExecution(owner.id, reason);
          }
        },
      };
    },
  };
  api.registerNodeHostCommand({
    command: "computer.act",
    cap: "computer",
    dangerous: true,
    prepare,
    computerUse: () => provider.capabilities(),
    ...(supportsRevocableDesktop ? desktop : {}),
    isAvailable: () => provider.isAvailable(),
    hasActiveWork,
    handle: async (paramsJSON, _io, context) => {
      const envelope = executionEnvelopeFromParams(paramsJSON);
      if (!envelope.executionId) {
        throw new Error("COMPUTER_INVALID_REQUEST: executionId is required");
      }
      if (isRecord(envelope.value) && envelope.value.action === "__close_execution") {
        const reason = envelope.value.reason;
        await closeExecution(
          envelope.executionId,
          typeof reason === "string" && reason.trim() ? reason.slice(0, 64) : "completion",
        );
        return JSON.stringify({ ok: true });
      }
      return await (
        await getExecution(envelope.executionId, context)
      ).act(paramsJSON, context?.signal);
    },
  });
}

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  addTimerTimeoutGraceMs,
  resolveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { MCP_ELICITATION_TIMEOUT_MS } from "../agents/mcp-client-elicitation.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import type { GatewayClientRequestOptions } from "../gateway/client.js";
import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import type { ComputerDesktopSession } from "../plugins/computer-desktop.js";
import {
  parseComputerActParamsJSON,
  parseComputerActResult,
  parseScreenSnapshotResult,
} from "../plugins/computer-use-contract.js";
import { createPendingRequestRegistry } from "../shared/pending-request-registry.js";
import type { NodeHostClient } from "./client.js";
import type { NodeHostGatewayConnection } from "./connection.js";
import type { NodeInvokeRequestPayload } from "./invoke.js";

type NodeHostWorkerGatewayResponse = { generation: number } & (
  | { type: "gateway-response" | "native-desktop-response"; id: string; ok: true; result: unknown }
  | {
      type: "gateway-response" | "native-desktop-response";
      id: string;
      ok: false;
      error: { code: string; message: string };
    }
);

type NodeHostWorkerInput =
  | { type: "gateway-connection"; generation: number; connection: NodeHostGatewayConnection | null }
  | { type: "invoke"; generation: number; request: NodeInvokeRequestPayload }
  | {
      type: "desktop-consumer";
      generation: number;
      parentInvokeId: string;
      request: NodeInvokeRequestPayload;
    }
  | { type: "invoke-input"; generation: number; invokeId: string; seq: number; payloadJSON: string }
  | { type: "invoke-cancel"; generation: number; invokeId: string }
  | { type: "runner-inventory-refresh"; generation: number }
  | NodeHostWorkerGatewayResponse
  | { type: "stop" };

export function parseNodeHostWorkerInput(line: string): NodeHostWorkerInput | null {
  try {
    return JSON.parse(line) as NodeHostWorkerInput;
  } catch {
    return null;
  }
}

type DesktopConsumer = {
  signal: AbortSignal;
  opened?: Promise<ComputerDesktopSession>;
  close?: Promise<void>;
  operations: Map<string, AbortController>;
};

export class NodeHostWorkerBridgeClient implements NodeHostClient {
  private nextRequestId = 1;
  private generation = 0;
  private connected = false;
  private readonly desktopConsumers = new Map<string, DesktopConsumer>();
  private desktopCleanup: Promise<void> = Promise.resolve();

  private isCurrentConnection(generation: number): boolean {
    return this.connected && generation === this.generation;
  }

  private retireDesktopConsumers(): void {
    if (!this.desktopConsumers.size) {
      return;
    }
    const retired = [...this.desktopConsumers.values()];
    this.desktopConsumers.clear();
    this.desktopCleanup = Promise.allSettled([
      this.desktopCleanup,
      ...retired.map((consumer) => this.closeDesktopConsumer(consumer, "route-retired")),
    ]).then((results) => throwSettledAggregate(results, "native desktop consumer cleanup failed"));
    void this.desktopCleanup.catch(() => {
      this.writeMessage({
        type: "protocol-error",
        error: "native desktop consumer cleanup failed",
      });
    });
  }

  private closeDesktopConsumer(consumer: DesktopConsumer, reason: string): Promise<void> {
    if (!consumer.close) {
      for (const controller of consumer.operations.values()) {
        controller.abort();
      }
      consumer.close =
        consumer.opened?.then(
          (opened) => opened.close(reason),
          () => undefined,
        ) ?? Promise.resolve();
      // CUA can retain a rejected close for the lifetime of this process. Only
      // the Mac supervisor may replace it, after the failed worker has exited.
      void consumer.close.catch(() => this.onDesktopCleanupFailure?.());
    }
    return consumer.close;
  }

  cancelDesktopConsumerInvoke(id: string): boolean {
    for (const consumer of this.desktopConsumers.values()) {
      const controller = consumer.operations.get(id);
      if (controller) {
        controller.abort();
        return true;
      }
    }
    return false;
  }

  async handleDesktopConsumer(
    message: Extract<NodeHostWorkerInput, { type: "desktop-consumer" }>,
  ): Promise<void> {
    const { request, parentInvokeId, generation } = message;
    const consumer = this.desktopConsumers.get(parentInvokeId);
    let payloadJSON: string | undefined;
    let error: string | undefined;
    const controller = new AbortController();
    try {
      // Connection replacement retires the entire map, so membership belongs to this route.
      if (!consumer || !this.isCurrentConnection(generation)) {
        throw new Error("native desktop consumer parent is unavailable");
      }
      if (consumer.operations.has(request.id)) {
        throw new Error("duplicate native desktop consumer operation");
      }
      consumer.operations.set(request.id, controller);
      const params: unknown = JSON.parse(request.paramsJSON ?? "{}");
      if (
        request.command === "computer.act" &&
        isRecord(params) &&
        params.action === "__close_execution"
      ) {
        await this.closeDesktopConsumer(consumer, "viewer-closed");
        payloadJSON = JSON.stringify({ ok: true });
      } else {
        const signal = AbortSignal.any([controller.signal, consumer.signal]);
        signal.throwIfAborted();
        const openDesktopConsumer = this.openDesktopConsumer;
        if (consumer.close || !openDesktopConsumer) {
          throw new Error("native desktop consumer is closed or unavailable");
        }
        if (request.command !== "screen.snapshot" && request.command !== "computer.act") {
          throw new Error("unsupported native desktop consumer operation");
        }
        consumer.opened ??= this.desktopCleanup.then(() => {
          signal.throwIfAborted();
          return openDesktopConsumer(consumer.signal);
        });
        const opened = await consumer.opened;
        signal.throwIfAborted();
        const result =
          request.command === "screen.snapshot"
            ? await opened.snapshot(signal)
            : await opened.act(parseComputerActParamsJSON(request.paramsJSON), signal);
        signal.throwIfAborted();
        payloadJSON = JSON.stringify(result);
      }
    } catch {
      error = "UNAVAILABLE: native desktop consumer operation failed";
    } finally {
      if (consumer?.operations.get(request.id) === controller) {
        consumer.operations.delete(request.id);
      }
    }
    this.writeMessage({
      type: "invoke-result",
      generation,
      result: {
        id: request.id,
        ok: error === undefined,
        ...(error ? { error: { code: "UNAVAILABLE", message: error } } : { payloadJSON }),
      },
    });
  }

  private readonly invocationGeneration = new AsyncLocalStorage<number>();

  setConnection(generation: number, connected: boolean): void {
    this.retireDesktopConsumers();
    this.pending.rejectAll(new Error("node-host Gateway route changed"));
    this.generation = generation;
    this.connected = connected;
  }

  withConnection<T>(generation: number, run: () => T): T {
    return this.invocationGeneration.run(generation, run);
  }
  private readonly pending = createPendingRequestRegistry<string, unknown, undefined>();

  constructor(
    private readonly writeMessage: (message: unknown) => void,
    private readonly openDesktopConsumer?: (signal: AbortSignal) => Promise<ComputerDesktopSession>,
    private readonly onDesktopCleanupFailure?: () => void,
  ) {}

  async request<T = Record<string, unknown>>(
    method: string,
    params?: unknown,
    opts?: GatewayClientRequestOptions,
  ): Promise<T> {
    opts?.signal?.throwIfAborted();
    const generation = this.invocationGeneration.getStore() ?? this.generation;
    if (!this.isCurrentConnection(generation)) {
      throw new Error("node-host Gateway route is closed");
    }
    if (method === "node.invoke.result") {
      this.writeMessage({ type: "invoke-result", generation, result: params ?? {} });
      return {} as T;
    }
    const isMcpQuestion =
      method === "node.event" && isRecord(params) && params.event === "mcp.elicitation";
    if (method === "node.event" && !isMcpQuestion) {
      this.writeMessage({ type: "node-event", generation, event: params ?? {} });
      return {} as T;
    }

    const id = `gateway-${this.nextRequestId++}`;
    const timeoutMs = resolveTimerTimeoutMs(
      isMcpQuestion && opts?.timeoutMs === null
        ? addTimerTimeoutGraceMs(MCP_ELICITATION_TIMEOUT_MS)
        : opts?.timeoutMs,
      15_000,
    );
    const signal = opts?.signal;
    const onAbort = () => this.pending.take(id)?.reject(signal?.reason);
    const pending = this.pending.add(id, {
      value: undefined,
      timeoutMs,
      timeoutError: () => new Error(`Gateway request timed out: ${method}`),
      dispose: () => signal?.removeEventListener("abort", onAbort),
    });
    if (!pending) {
      throw new Error(`Gateway request id collision: ${id}`);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    this.writeMessage({
      type: "gateway-request",
      generation,
      id,
      method,
      params: params ?? {},
      timeoutMs,
    });
    return (await pending.promise) as T;
  }

  async openNativeDesktop(
    parentInvokeId: string,
    signal: AbortSignal,
  ): Promise<ComputerDesktopSession> {
    signal.throwIfAborted();
    const generation = this.invocationGeneration.getStore() ?? this.generation;
    if (!this.isCurrentConnection(generation)) {
      throw new Error("node-host native desktop route is closed");
    }
    let executionId: string | undefined;
    if (this.desktopConsumers.has(parentInvokeId)) {
      throw new Error("duplicate native desktop parent");
    }
    const consumer: DesktopConsumer = { signal, operations: new Map() };
    this.desktopConsumers.set(parentInvokeId, consumer);
    const request = async (command: string, params: object, requestSignal?: AbortSignal) => {
      const operationSignal =
        command === "close"
          ? requestSignal
          : AbortSignal.any(requestSignal ? [signal, requestSignal] : [signal]);
      operationSignal?.throwIfAborted();
      if (command !== "close" && closed) {
        throw new Error("native desktop session is closed");
      }
      if (!this.isCurrentConnection(generation)) {
        throw new Error("node-host native desktop route is closed");
      }
      const id = `native-desktop-${this.nextRequestId++}`;
      const onAbort = () => {
        const aborted = this.pending.take(id);
        if (!aborted) {
          return;
        }
        this.writeMessage({ type: "native-desktop-cancel", generation, parentInvokeId, id });
        aborted.reject(operationSignal?.reason);
      };
      const pending = this.pending.add(id, {
        value: undefined,
        timeoutMs: 30_000,
        timeoutError: () => new Error("native desktop request timed out"),
        onTimeout: () =>
          this.writeMessage({ type: "native-desktop-cancel", generation, parentInvokeId, id }),
        dispose: () => operationSignal?.removeEventListener("abort", onAbort),
      });
      if (!pending) {
        throw new Error("native desktop request id collision");
      }
      operationSignal?.addEventListener("abort", onAbort, { once: true });
      // A close for an unknown ID reserves a Mac execution slot until route retirement.
      executionId ??= randomUUID();
      this.writeMessage({
        type: "native-desktop",
        generation,
        id,
        parentInvokeId,
        executionId,
        command,
        params: { ...params, executionId },
      });
      return pending.promise;
    };
    signal.throwIfAborted();
    let closed = false;
    return {
      snapshot: async (captureSignal) => ({
        ...parseScreenSnapshotResult(
          await request(
            "screen.snapshot",
            { maxWidth: 1600, quality: 0.72, format: "jpeg" },
            captureSignal,
          ),
        ),
        referenceWidth: 1600,
      }),
      act: async (params, actionSignal) =>
        parseComputerActResult(await request("computer.act", params, actionSignal)),
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        try {
          if (executionId) {
            await request("close", {});
          }
        } finally {
          await this.closeDesktopConsumer(consumer, "viewer-closed");
          if (this.desktopConsumers.get(parentInvokeId) === consumer) {
            this.desktopConsumers.delete(parentInvokeId);
          }
        }
      },
    };
  }

  handleResponse(message: NodeHostWorkerGatewayResponse): boolean {
    if (message.generation !== this.generation) {
      return false;
    }
    const pending = this.pending.take(message.id);
    if (!pending) {
      return false;
    }
    if (message.ok) {
      pending.resolve(message.result);
    } else {
      pending.reject(
        new GatewayClientRequestError({ code: message.error.code, message: message.error.message }),
      );
    }
    return true;
  }

  async waitForDesktopCleanup(): Promise<void> {
    await this.desktopCleanup;
  }

  close(): void {
    this.connected = false;
    this.retireDesktopConsumers();
    this.pending.rejectAll(new Error("node-host worker stopped"));
  }
}

export async function stopNodeHostWorkerFromSignal(
  input: { close(): void },
  stop: (exitCode: number) => Promise<void>,
  exitCode: number,
): Promise<void> {
  const stopped = stop(exitCode);
  input.close();
  await stopped;
}

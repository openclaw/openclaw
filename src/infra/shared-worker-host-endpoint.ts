import { AsyncLocalStorage } from "node:async_hooks";
import { workerData, type MessagePort } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type HostedWorkerEndpoint = {
  readonly port: MessagePort;
  readonly workerData: unknown;
  readonly ready: boolean;
  close?: () => void | Promise<void>;
  fail(reason: string): void;
  trackActiveWork?: <T>(run: () => T) => T;
  admissionUpstream?: { port: MessagePort; closed: boolean };
};

export type HostedWorkerStart = (endpoint: HostedWorkerEndpoint) => void;

const endpointScope = resolveGlobalSingleton(
  Symbol.for("openclaw.sharedWorkerHostEndpoint"),
  () => new AsyncLocalStorage<HostedWorkerEndpoint>(),
);

export function isSharedWorkerHostIsolate(): boolean {
  return isRecord(workerData) && workerData.sharedWorkerHost === true;
}

export function runInHostedWorkerEndpoint<T>(endpoint: HostedWorkerEndpoint, run: () => T): T {
  return endpointScope.run(endpoint, run);
}

export function currentHostedWorkerEndpoint(): HostedWorkerEndpoint | undefined {
  return endpointScope.getStore();
}

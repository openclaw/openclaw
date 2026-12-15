import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { OperationalRunInstanceRef } from "./admitted-run-context.js";

export function runHasNoLaterTurn(run?: {
  oneShotCliRun?: boolean;
  clientCaps?: readonly string[];
}): boolean {
  return (
    run?.oneShotCliRun === true ||
    run?.clientCaps?.includes(GATEWAY_CLIENT_CAPS.ONE_SHOT_RUN) === true
  );
}

export type AcceptedSessionSpawn = {
  runId: string;
  childSessionKey: string;
  sessionUrl?: string;
  publicRead?: boolean;
  label?: string;
  expectsCompletionMessage?: boolean;
  collector?: true;
  collectedByRun?: boolean;
};

const acceptedSpawnsByRun = resolveGlobalSingleton(
  Symbol.for("openclaw.acceptedSessionSpawnsByRun"),
  () => new WeakMap<OperationalRunInstanceRef, Map<string, AcceptedSessionSpawn>>(),
);

export function listUncollectedRunSubagents(
  instance?: OperationalRunInstanceRef,
): AcceptedSessionSpawn[] {
  const receipts = instance ? acceptedSpawnsByRun.get(instance) : undefined;
  return [...(receipts?.values() ?? [])].filter((spawn) => spawn.collector && spawn.collectedByRun);
}

export function mergeAcceptedSessionSpawnsForRun(
  instance: OperationalRunInstanceRef,
  accepted: readonly AcceptedSessionSpawn[] = [],
): AcceptedSessionSpawn[] {
  let receipts = acceptedSpawnsByRun.get(instance);
  if (!receipts && accepted.length > 0) {
    receipts = new Map();
    acceptedSpawnsByRun.set(instance, receipts);
  }
  for (const spawn of accepted) {
    receipts?.set(spawn.runId, receipts.get(spawn.runId) ?? spawn);
  }
  return receipts ? [...receipts.values()] : [];
}

export function retireAcceptedSessionSpawnCompletionForRun(
  instance: OperationalRunInstanceRef,
  spawn: Pick<AcceptedSessionSpawn, "runId" | "childSessionKey">,
): void {
  const receipts = acceptedSpawnsByRun.get(instance);
  const accepted = receipts?.get(spawn.runId);
  if (
    receipts &&
    accepted?.childSessionKey === spawn.childSessionKey &&
    accepted.expectsCompletionMessage === true
  ) {
    receipts.set(spawn.runId, { ...accepted, expectsCompletionMessage: false });
  }
}

export function retireAcceptedSessionSpawnCollectionForRun(
  instance: OperationalRunInstanceRef,
  runIds: readonly string[],
): void {
  const receipts = acceptedSpawnsByRun.get(instance);
  for (const runId of runIds) {
    const accepted = receipts?.get(runId);
    if (receipts && accepted?.collector) {
      const { collector: _collected, ...settled } = accepted;
      receipts.set(runId, settled);
    }
  }
}

export function normalizeAcceptedSessionSpawnResult(result: unknown): AcceptedSessionSpawn | null {
  const details = asOptionalRecord(asOptionalRecord(result)?.details);
  if (!details || details.status !== "accepted") {
    return null;
  }
  const runId = normalizeOptionalString(details.runId);
  const childSessionKey = normalizeOptionalString(details.childSessionKey);
  if (!runId || !childSessionKey) {
    return null;
  }
  const sessionUrl = normalizeOptionalString(details.sessionUrl);
  const url = sessionUrl ? URL.parse(sessionUrl) : null;
  const label = normalizeOptionalString(details.label);
  return {
    runId,
    childSessionKey,
    ...(url?.protocol === "http:" || url?.protocol === "https:" ? { sessionUrl } : {}),
    ...(label ? { label } : {}),
    ...(details.publicRead === true ? { publicRead: true } : {}),
    expectsCompletionMessage: details.expectsCompletionMessage === true,
  };
}

export function hasAcceptedSessionSpawn(
  acceptedSessionSpawns?: readonly AcceptedSessionSpawn[],
): boolean {
  return Boolean(acceptedSessionSpawns?.length);
}

export function hasCompletionMessageSessionSpawn(
  acceptedSessionSpawns?: readonly AcceptedSessionSpawn[],
): boolean {
  return acceptedSessionSpawns?.some((spawn) => spawn.expectsCompletionMessage === true) === true;
}

export function hasOwedSessionSpawn(acceptedSessionSpawns?: readonly AcceptedSessionSpawn[]) {
  return (
    acceptedSessionSpawns?.some(
      (spawn) => spawn.expectsCompletionMessage === true || spawn.collector === true,
    ) === true
  );
}

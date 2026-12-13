import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { readWorkAccessStopOwner } from "../gateway/work-access-stop-owner.js";
import {
  cancelExecRequestOwners,
  captureExecRequestSourceAssertion,
  currentExecRequestDependencyOwners,
  currentExecRequestOwners,
  getExecRequestAccessLossLineage,
  execRequestAbortSignal,
  type ExecRequestAccessLossLineage,
  type ExecRequestOwner,
} from "../infra/exec-request-context.js";
import { withTimeout } from "../infra/fs-safe.js";
import { isPluginJsonValue, type PluginJsonValue } from "./host-hook-json.js";
import type { PluginInstanceHandle } from "./plugin-instance-scope.js";
import type { PluginWorkAccessPolicy } from "./work-access-policy.types.js";

function freezeFacts(value: PluginJsonValue, depth = 0): void {
  if (depth > 8) {
    throw new TypeError("Work-access facts exceed depth 8");
  }
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      freezeFacts(child, depth + 1);
    }
    Object.freeze(value);
  }
}

export function bindPluginWorkAccessPolicy<Facts extends PluginJsonValue>(
  policy: PluginWorkAccessPolicy<Facts>,
  instance: PluginInstanceHandle | undefined,
  resolveGatewayContext: GatewayContextResolver,
): void {
  if (!instance) {
    throw new Error("Work-access policy requires a plugin instance");
  }
  const lineages = new Set<WeakRef<ExecRequestAccessLossLineage>>();
  let sweep = lineages.values();
  const registration = {
    lineages,
    registerLineage: (lineage: ExecRequestAccessLossLineage) => {
      lineages.add(new WeakRef(lineage));
      for (let checked = 0; checked < 32; checked++) {
        const next = sweep.next();
        if (next.done) {
          sweep = lineages.values();
          break;
        }
        if (!next.value.deref()) {
          lineages.delete(next.value);
        }
      }
    },
  };
  const selectOwners = (losesAccess: (facts: Readonly<Facts>) => boolean) => {
    const selected = new Set<ExecRequestOwner>();
    let predicateFailed = false;
    for (const ref of lineages) {
      const lineage = ref.deref();
      if (!lineage) {
        lineages.delete(ref);
        continue;
      }
      let lost = false;
      for (const facts of lineage.facts.get(registration)?.values() ?? []) {
        try {
          // SAFETY: this registration is the only writer and stores validated clones of its own Facts.
          const result = losesAccess(facts as Readonly<Facts>);
          if (typeof result !== "boolean") {
            throw new TypeError("Work-access predicate must return a boolean");
          }
          lost ||= result;
        } catch {
          predicateFailed = true;
          lost = true;
        }
      }
      if (!lost) {
        continue;
      }
      for (const ownerRef of lineage.owners) {
        const owner = ownerRef.deref();
        if (owner) {
          selected.add(owner);
        } else {
          lineage.owners.delete(ownerRef);
        }
      }
    }
    return { owners: [...selected], predicateFailed };
  };
  instance.lifecycle.onDispose(async () => {
    const { owners } = selectOwners(() => true);
    if (!owners.length) {
      return;
    }
    const context = resolveGatewayContext();
    const stop = context && readWorkAccessStopOwner(context);
    if (!stop) {
      cancelExecRequestOwners(owners);
      throw new Error("Work-access retirement Stop owner is unavailable");
    }
    const result = await stop({ owners, stopReason: "plugin-retired" });
    if (result.status === "unconfirmed") {
      throw new Error("Work-access retirement termination is unconfirmed");
    }
  });
  instance.run(() =>
    policy.bindLifetime({
      version: 1,
      attach: (facts) =>
        instance.run(() => {
          const context = resolveGatewayContext();
          if (!context || !readWorkAccessStopOwner(context)) {
            throw new Error("Work-access Stop owner is unavailable; start a new admitted request");
          }
          const owners = currentExecRequestOwners();
          const dependencyOwners = currentExecRequestDependencyOwners();
          if (!owners?.length || !dependencyOwners?.length) {
            throw new Error("Work-access custody is unavailable; start a new admitted request");
          }
          const signal = execRequestAbortSignal(owners, instance.lifecycle.signal)!;
          const assertSourceCurrent = captureExecRequestSourceAssertion();
          const assertActive = () => {
            signal.throwIfAborted();
            assertSourceCurrent?.();
          };
          assertActive();
          if (!isPluginJsonValue(facts)) {
            throw new TypeError("Work-access facts must be bounded JSON");
          }
          const encoded = JSON.stringify(facts);
          if (Buffer.byteLength(encoded) > 4096) {
            throw new TypeError("Work-access facts exceed 4096 bytes");
          }
          const snapshot: PluginJsonValue = JSON.parse(encoded);
          freezeFacts(snapshot);
          const selected = new Set(
            dependencyOwners.map((owner) => getExecRequestAccessLossLineage(owner)),
          );
          for (const lineage of selected) {
            const values = lineage.facts.get(registration);
            if (values && !values.has(encoded) && values.size >= 64) {
              throw new Error("Work-access dependency limit reached; start a new request");
            }
          }
          for (const lineage of selected) {
            let values = lineage.facts.get(registration);
            if (!values) {
              values = new Map();
              lineage.facts.set(registration, values);
              registration.registerLineage(lineage);
            }
            values.set(encoded, snapshot);
          }
          return Object.freeze({ signal, assertActive });
        }),
      stopLostAccess: (losesAccess, reason) =>
        instance.run(() => {
          if (reason !== "access-removed" && reason !== "access-reduced") {
            throw new TypeError("Invalid work-access Stop reason");
          }
          const context = resolveGatewayContext();
          const stop = context && readWorkAccessStopOwner(context);
          if (!context || !stop) {
            throw new Error("Work-access Stop owner is unavailable");
          }
          const { owners, predicateFailed } = selectOwners(losesAccess);
          const release = instance.retainWork();
          const stopping = stop({ owners, stopReason: reason });
          void stopping.then(release, release);
          if (predicateFailed) {
            context.logGateway.warn("Work-access predicate failed for plugin " + instance.pluginId);
          }
          return withTimeout(stopping, 30_000, "Work-access Stop deadline elapsed")
            .then((result) => (predicateFailed ? { status: "unconfirmed" as const } : result))
            .catch((error: unknown) => {
              context.logGateway.warn("Work-access termination is unconfirmed: " + String(error));
              return { status: "unconfirmed" as const };
            });
        }),
    }),
  );
}

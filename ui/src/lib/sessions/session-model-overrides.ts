import type { GatewaySessionRow } from "../../api/types.ts";
import type { SessionPatch, SessionPatchOptions } from "./patch.ts";
import type { SessionMutationsHost } from "./session-mutations-host.ts";
import type { SessionConnectionScope } from "./session-types.ts";

type Host = Pick<
  SessionMutationsHost,
  "connection" | "readState" | "publish" | "publishedRow" | "notifyPendingChange"
>;

export function createSessionModelOverrides(host: Host) {
  const pendingModelPatches = new Map<
    string,
    {
      token: symbol;
      previous: { value: string | null | undefined; created: boolean };
      revision: number;
    }
  >();
  const pendingCreatedModelOverrides = new Set<string>();

  const setModelOverride = (key: string, value: string | null | undefined, created = false) => {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      return false;
    }
    if (created) {
      pendingCreatedModelOverrides.add(normalizedKey);
    } else {
      pendingCreatedModelOverrides.delete(normalizedKey);
    }
    const pendingModelPatch = pendingModelPatches.get(normalizedKey);
    if (pendingModelPatch) {
      pendingModelPatch.revision += 1;
    }
    const state = host.readState();
    const normalizedValue = typeof value === "string" ? value.trim() : value;
    const hasOverride = Object.hasOwn(state.modelOverrides, normalizedKey);
    if (
      normalizedValue === undefined
        ? !hasOverride
        : hasOverride && state.modelOverrides[normalizedKey] === normalizedValue
    ) {
      return false;
    }
    const modelOverrides = { ...state.modelOverrides };
    if (normalizedValue === undefined) {
      delete modelOverrides[normalizedKey];
    } else {
      modelOverrides[normalizedKey] = normalizedValue;
    }
    host.publish({ ...state, modelOverrides });
    return true;
  };

  const retireModelOverride = (key: string) => {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      return;
    }
    const wasPending = pendingModelPatches.delete(normalizedKey);
    if (!setModelOverride(normalizedKey, undefined) && wasPending) {
      host.notifyPendingChange();
    }
  };

  const preparePatch = (
    key: string,
    patchParams: SessionPatch,
    options: SessionPatchOptions,
    scope: SessionConnectionScope,
  ) => {
    const normalizedKey = key.trim();
    const managesModelOverride = Object.hasOwn(patchParams, "model");
    const ownsModelOverride = () => options.ownsModelOverride?.() !== false;
    let modelPatchRevision = 0;
    let modelPatchToken: symbol | undefined;
    const startModelPatch = () => {
      if (!managesModelOverride || modelPatchToken || !ownsModelOverride()) {
        return;
      }
      const pendingModelPatch = pendingModelPatches.get(normalizedKey);
      modelPatchToken = Symbol("session-model-patch");
      pendingModelPatches.set(normalizedKey, {
        token: modelPatchToken,
        previous: pendingModelPatch?.previous ?? {
          value: host.readState().modelOverrides[normalizedKey],
          created: pendingCreatedModelOverrides.has(normalizedKey),
        },
        revision: 0,
      });
      const published = setModelOverride(key, patchParams.model);
      modelPatchRevision = pendingModelPatches.get(normalizedKey)?.revision ?? 0;
      if (!published) {
        host.notifyPendingChange();
      }
    };
    const settleModelOverride = (completed: boolean) => {
      if (!modelPatchToken) {
        return;
      }
      const pendingModelPatch = pendingModelPatches.get(normalizedKey);
      if (pendingModelPatch?.token !== modelPatchToken) {
        return;
      }
      pendingModelPatches.delete(normalizedKey);
      if (pendingModelPatch.revision !== modelPatchRevision) {
        host.notifyPendingChange();
        return;
      }
      let published: boolean;
      if (host.connection.isCurrent(scope) && ownsModelOverride()) {
        if (completed && !options.deferListRefresh) {
          published = setModelOverride(key, undefined);
        } else {
          const previous = pendingModelPatch.previous;
          const created =
            !completed &&
            previous.created &&
            host.publishedRow(normalizedKey)?.modelOverrideSource === undefined;
          published = setModelOverride(
            key,
            completed
              ? patchParams.model
              : previous.created && !created
                ? undefined
                : previous.value,
            created,
          );
        }
      } else {
        published = setModelOverride(key, undefined);
      }
      if (!published) {
        host.notifyPendingChange();
      }
    };
    return { start: startModelPatch, settle: settleModelOverride };
  };

  return {
    isPending: (key: string) => pendingModelPatches.has(key.trim()),
    set: setModelOverride,
    retire: retireModelOverride,
    preparePatch,
    settleCreated(row: GatewaySessionRow) {
      if (row.modelOverrideSource !== undefined && pendingCreatedModelOverrides.has(row.key)) {
        setModelOverride(row.key, undefined);
      }
    },
    clear() {
      pendingCreatedModelOverrides.clear();
      pendingModelPatches.clear();
    },
  };
}

import { randomUUID } from "node:crypto";
import type {
  OpenAsyncKeyedStoreOptions,
  PluginStateActionAuthority,
  PluginStateKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";

const INITIAL_REVISION = "initial";
const OPERATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

type Refresh = {
  operationId: string;
  expectedRevision: string;
  candidateRevision: string;
};

type Binding = {
  revision: string;
  pending?: Refresh;
  committed?: Refresh;
};

const initial: Binding = { revision: INITIAL_REVISION };

export function nativeBindingResource(resource: string, revision: string): string {
  return revision === INITIAL_REVISION
    ? resource
    : `${resource.replace(":harness:", ":harness:acpx-binding:")}:${revision}`;
}

export function createNativeSessionBindings(state: {
  openKeyedStoreV2(
    options: OpenAsyncKeyedStoreOptions,
    authority?: PluginStateActionAuthority,
  ): Pick<PluginStateKeyedStore<Binding, 2>, "lookup" | "observe" | "compareAndApply">;
}) {
  const options = {
    namespace: "native-session-bindings",
    maxEntries: 100_000,
    overflowPolicy: "reject-new" as const,
  };

  async function read(resource: string): Promise<Binding> {
    return (await state.openKeyedStoreV2(options).lookup(resource)) ?? initial;
  }

  async function reserve(
    resource: string,
    request: Pick<Refresh, "operationId" | "expectedRevision">,
    assertCurrent: () => void,
  ) {
    if (!OPERATION_ID.test(request.operationId)) {
      throw new Error("Invalid native session refresh operation ID.");
    }
    const store = state.openKeyedStoreV2(options, { assertCurrent });
    const observed = await store.observe(resource);
    assertCurrent();
    const current = observed.value ?? initial;
    const sameRequest = (refresh?: Refresh) =>
      refresh?.operationId === request.operationId &&
      refresh.expectedRevision === request.expectedRevision;
    if (sameRequest(current.committed) || sameRequest(current.pending)) {
      return current;
    }
    if (current.revision !== request.expectedRevision) {
      throw new Error("Native session binding changed. Read the current revision before retrying.");
    }
    if (current.pending) {
      throw new Error("A native session refresh is already pending.");
    }
    const next: Binding = {
      ...current,
      pending: { ...request, candidateRevision: randomUUID() },
    };
    const result = await store.compareAndApply(resource, observed.comparison, {
      operation: "update",
      action: "set",
      value: next,
    });
    if (result.status === "conflict") {
      throw new Error("Native session binding changed. Read the current revision before retrying.");
    }
    return next;
  }

  async function publish(resource: string, refresh: Refresh, assertCurrent: () => void) {
    const store = state.openKeyedStoreV2(options, { assertCurrent });
    const observed = await store.observe(resource);
    assertCurrent();
    const current = observed.value ?? initial;
    if (current.committed?.candidateRevision === refresh.candidateRevision) {
      return;
    }
    if (
      current.revision !== refresh.expectedRevision ||
      current.pending?.candidateRevision !== refresh.candidateRevision
    ) {
      throw new Error("Native session refresh was superseded before publication.");
    }
    const result = await store.compareAndApply(resource, observed.comparison, {
      operation: "update",
      action: "set",
      value: { revision: refresh.candidateRevision, committed: refresh },
    });
    if (result.status === "conflict") {
      throw new Error("Native session refresh was superseded before publication.");
    }
  }

  async function abandon(resource: string, refresh: Refresh, assertCurrent: () => void) {
    const store = state.openKeyedStoreV2(options, { assertCurrent });
    const observed = await store.observe(resource);
    assertCurrent();
    const current = observed.value;
    if (!current || current.pending?.candidateRevision !== refresh.candidateRevision) {
      return false;
    }
    const result = await store.compareAndApply(resource, observed.comparison, {
      operation: "update",
      action: "set",
      value: {
        revision: current.revision,
        ...(current.committed ? { committed: current.committed } : {}),
      },
    });
    return result.status === "applied";
  }

  return { read, reserve, publish, abandon };
}

export type NativeSessionBindings = ReturnType<typeof createNativeSessionBindings>;

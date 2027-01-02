import {
  action,
  affects,
  createMemo,
  createOptimisticStore,
  createSignal,
  onSettled,
  refresh,
} from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ModelDefaultsSaveField } from "./config-mutation.ts";
import type { ModelProvidersData } from "./load.ts";
import { showProfileActionError } from "./profiles-view.tsx";

type ModelProviderMutationScope = {
  client: GatewayBrowserClient | null;
  connectionEpoch: number;
  agentId: string;
  agentEpoch: number;
};

export function createModelProviderMutationPresentation(deps: {
  readScope: () => ModelProviderMutationScope;
  isCurrent: (scope: ModelProviderMutationScope) => boolean;
  readAuthStatus: () => ModelProvidersData["authStatus"];
  readConfigObject: () => Record<string, unknown> | null;
}) {
  let lifetime = Promise.withResolvers<void>();
  const scope = createMemo(deps.readScope, {
    equals: (previous, next) =>
      previous.client === next.client &&
      previous.connectionEpoch === next.connectionEpoch &&
      previous.agentId === next.agentId &&
      previous.agentEpoch === next.agentEpoch,
  });
  const authStatus = createMemo(deps.readAuthStatus);
  const configObject = createMemo(deps.readConfigObject);
  const presentation = createMemo(() => {
    const owner = scope();
    const [saving, setSaving] = createOptimisticStore<Record<string, boolean>>({});
    const [defaultsSaving, setDefaultsSaving] = createSignal<{
      field: ModelDefaultsSaveField;
      retired: Promise<void>;
    } | null>(null);
    const [defaultsSaved, setDefaultsSaved] = createSignal(false);
    return {
      owner,
      defaultsSaving,
      setDefaultsSaving,
      defaultsSaved,
      setDefaultsSaved,
      saving,
      setSaving,
    };
  });
  const isCurrent = (view: ReturnType<typeof presentation>, retired: Promise<void>) =>
    deps.isCurrent(view.owner) && retired === lifetime.promise;
  const currentDefaultsSave = () => {
    const view = presentation();
    const saving = view.defaultsSaving();
    return saving && isCurrent(view, saving.retired) ? saving : null;
  };
  const present = action(function* (
    view: ReturnType<typeof presentation>,
    kind: "apiKey" | ModelDefaultsSaveField,
    pending: Promise<unknown>,
    retired: Promise<void>,
    presented: Promise<void>,
  ) {
    if (isCurrent(view, retired)) {
      if (kind === "apiKey") {
        affects(authStatus);
      } else {
        affects(configObject);
      }
    }
    yield Promise.race([pending, retired, presented]);
    if (isCurrent(view, retired)) {
      yield refresh(kind === "apiKey" ? authStatus : configObject);
    }
  });

  const presentLogout = action(function* (
    view: ReturnType<typeof presentation>,
    cardId: string,
    completion: Promise<void>,
    retired: Promise<void>,
  ) {
    if (isCurrent(view, retired)) {
      view.setSaving((saving) => {
        saving[cardId] = true;
      });
      affects(authStatus);
    }
    yield Promise.race([completion, retired]);
    if (isCurrent(view, retired)) {
      yield refresh(authStatus);
    }
  });

  return {
    async logoutStarted(receipt: { cardId: string; completion: Promise<void> }) {
      const view = presentation();
      const retired = lifetime.promise;
      await new Promise<void>((resolve) => {
        onSettled(resolve);
      });
      try {
        await presentLogout(view, receipt.cardId, receipt.completion, retired);
      } catch (error) {
        if (isCurrent(view, retired)) {
          showProfileActionError(error);
        }
      }
    },
    logoutSaving: () => presentation().saving,
    authStatus,
    configObject,
    retire() {
      presentation().setDefaultsSaving(null);
      lifetime.resolve();
      lifetime = Promise.withResolvers<void>();
    },
    async run<T>(
      kind: "apiKey" | ModelDefaultsSaveField,
      operation: (onAdmitted: () => void, onPresented: () => void) => Promise<T>,
      reportError: (error: unknown) => void,
    ): Promise<T | undefined> {
      const view = presentation();
      const retired = lifetime.promise;
      const defaultsSave = kind === "apiKey" ? null : { field: kind, retired };
      const presented = Promise.withResolvers<void>();
      try {
        const pending = operation(() => {
          if (defaultsSave && isCurrent(view, retired)) {
            view.setDefaultsSaving(defaultsSave);
            view.setDefaultsSaved(false);
          }
        }, presented.resolve);
        await new Promise<void>((resolve) => {
          onSettled(resolve);
        });
        await present(view, kind, pending, retired, presented.promise);
        const result = await pending;
        if (defaultsSave && isCurrent(view, retired) && view.defaultsSaving() === defaultsSave) {
          view.setDefaultsSaved(result === true);
        }
        return result;
      } catch (error) {
        if (isCurrent(view, retired)) {
          reportError(error);
        }
        return undefined;
      } finally {
        if (defaultsSave && isCurrent(view, retired) && view.defaultsSaving() === defaultsSave) {
          view.setDefaultsSaving(null);
        }
      }
    },
    defaultsSaving: () => currentDefaultsSave() !== null,
    defaultsSavingField: () => currentDefaultsSave()?.field ?? null,
    defaultsSaved: () => presentation().defaultsSaved(),
  };
}

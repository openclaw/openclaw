import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createDeferred, createMemo, createSignal, onSettled, refresh } from "solid-js";
import { invalidateUserPreferences, saveUserPreferences } from "../../../app/user-prefs-cache.ts";
import { loadUserPreferences } from "../../../app/user-prefs-request.ts";
import { registerModelFavoritesEnglish } from "../../../i18n/locales/en-model-favorites.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { projectAgentSelection, projectGateway } from "../../../lib/reactive/application.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { parseAgentSessionKey } from "../../../lib/sessions/session-key.ts";
import { loadModelPickerFavoritesTab } from "./model-provider-order.ts";

registerEnglishCatalog(registerModelFavoritesEnglish);

type FavoriteScope = NonNullable<
  ReturnType<ReturnType<typeof createChatModelFavoritesScope>["scope"]>
>;
type FavoriteFailure = {
  kind: "unavailable" | "savedNotRefreshed" | "notRefreshed" | "saveFailed";
};
type FavoriteSnapshot =
  | { keys: readonly string[]; raw: unknown; ready: true; scope: FavoriteScope; error?: never }
  | { keys: readonly string[]; ready: false; scope?: FavoriteScope; error?: FavoriteFailure };
type FavoriteAttempt = { scope: FavoriteScope } & (
  | { phase: "saving"; keys: readonly string[] }
  | { phase: "reconciling" | "failed"; error: FavoriteFailure }
);
const empty = { keys: [], ready: false } satisfies FavoriteSnapshot;

/** Favorites live in users.prefs; the picker presents its scoped read and write outcome. */
export function createChatModelFavoritesScope(sessionKey: () => string) {
  const context = useOptionalApplication();
  const gateway = context && projectGateway(context.gateway);
  const selection = context && projectAgentSelection(context.agentSelection);
  const scope = createMemo(
    () => {
      const snapshot = gateway?.read().snapshot;
      const agentId =
        parseAgentSessionKey(sessionKey())?.agentId ?? selection?.read().state.selectedId;
      return snapshot?.client && snapshot.selfUser?.id && agentId && snapshot.phase === "connected"
        ? {
            client: snapshot.client,
            generation: snapshot.client.connectionGeneration,
            profileId: snapshot.selfUser.id,
            key: `ui.modelFavorites:${agentId}`,
          }
        : undefined;
    },
    {
      equals: (a, b) =>
        a?.client === b?.client &&
        a?.generation === b?.generation &&
        a?.profileId === b?.profileId &&
        a?.key === b?.key,
    },
  );
  return { context, scope };
}

export function createChatModelFavorites(owner: ReturnType<typeof createChatModelFavoritesScope>) {
  const { context, scope } = owner;
  let disposed = false;
  let inFlight:
    | { scope: FavoriteScope; acknowledgedKeys?: readonly string[]; refusal?: FavoriteFailure }
    | undefined;
  const current = (target: FavoriteScope) => {
    const snapshot = context?.gateway.snapshot;
    return (
      !disposed &&
      scope() === target &&
      snapshot?.client === target.client &&
      snapshot.client.connectionGeneration === target.generation &&
      snapshot.selfUser?.id === target.profileId &&
      snapshot.phase === "connected" &&
      canCallGatewayMethod(snapshot, "users.prefs.set", "operator.write")
    );
  };
  const readPreferences = createDeferred(
    async (previous?: FavoriteSnapshot): Promise<FavoriteSnapshot> => {
      const target = scope();
      if (!target) {
        return empty;
      }
      const failedRead = (): FavoriteSnapshot => {
        const write = inFlight?.scope === target ? inFlight : undefined;
        const prior = previous?.scope === target ? previous : undefined;
        return {
          ready: false,
          scope: target,
          keys: write?.acknowledgedKeys ?? prior?.keys ?? empty.keys,
          error: write?.refusal ?? {
            kind:
              write?.acknowledgedKeys !== undefined || prior?.error?.kind === "savedNotRefreshed"
                ? "savedNotRefreshed"
                : prior?.ready || (prior?.error && prior.error.kind !== "unavailable")
                  ? "notRefreshed"
                  : "unavailable",
          },
        };
      };
      try {
        const result = await loadUserPreferences(target.client, target.profileId, {
          keys: [target.key],
        });
        if (result.status !== "ok") {
          return failedRead();
        }
        const raw = result.entries[target.key] ?? null;
        if (raw !== null && (!Array.isArray(raw) || !raw.every((key) => typeof key === "string"))) {
          return failedRead();
        }
        // Older preferences included the runtime. Preserve raw for compare-and-set;
        // reading only projects membership and never migrates storage on its own.
        const keys = [
          ...new Set(
            (raw ?? []).map((entry: string) => {
              try {
                const parsed: unknown = JSON.parse(entry);
                if (Array.isArray(parsed) && typeof parsed[0] === "string") {
                  return parsed[0];
                }
              } catch {
                // Plain model refs are already the canonical identity.
              }
              return entry;
            }),
          ),
        ];
        return { keys, raw, ready: true, scope: target };
      } catch {
        return failedRead();
      }
    },
    { loadingValue: empty },
  );
  const snapshot = (): FavoriteSnapshot => {
    const observed = readPreferences();
    return observed.scope === scope() ? observed : empty;
  };
  const [attempt, setAttempt] = createSignal<FavoriteAttempt>();
  const activeAttempt = createMemo(() => {
    const write = attempt();
    return write?.scope === scope() ? write : undefined;
  });
  async function saveOrder(
    observed: Extract<FavoriteSnapshot, { ready: true }>,
    keys: readonly string[],
  ) {
    const target = observed.scope;
    const refuse = () => {
      if (inFlight?.scope === target) {
        const error: FavoriteFailure = { kind: "saveFailed" };
        inFlight.refusal = error;
        setAttempt({ scope: target, phase: "reconciling", error });
      }
    };
    try {
      const result = await saveUserPreferences(target.client, {
        entries: { [target.key]: keys.length ? keys : null },
        expectedEntries: { [target.key]: observed.raw },
      });
      if (!current(target)) {
        return;
      }
      if (result.status === "ok") {
        if (inFlight?.scope === target) {
          inFlight.acknowledgedKeys = keys;
        }
      } else {
        refuse();
      }
    } catch {
      refuse();
    } finally {
      try {
        if (current(target)) {
          await refresh(readPreferences);
        }
      } finally {
        if (inFlight?.scope === target) {
          inFlight = undefined;
        }
        setAttempt((write) => {
          if (write?.scope !== target) {
            return write;
          }
          return write.phase === "reconciling"
            ? { scope: target, phase: "failed", error: write.error }
            : undefined;
        });
      }
    }
  }
  function change(update: (keys: readonly string[]) => readonly string[]) {
    const target = scope();
    const observed = snapshot();
    if (
      !target ||
      !current(target) ||
      !observed.ready ||
      observed.scope !== target ||
      inFlight?.scope === target
    ) {
      return;
    }
    const keys = update(observed.keys);
    if (keys === observed.keys) {
      return;
    }
    inFlight = { scope: target };
    setAttempt({ scope: target, phase: "saving", keys });
    void saveOrder(observed, keys).catch(() => {});
  }
  onSettled(() => {
    const stop = context?.gateway.subscribeEvents((event) => {
      if (event.event !== "users.prefs.changed") {
        return;
      }
      const payload = asOptionalRecord(event.payload);
      const target = scope();
      // Delivery is already scoped to the authenticated profile and its aliases.
      if (target && Array.isArray(payload?.keys) && payload.keys.includes(target.key)) {
        invalidateUserPreferences(target.client);
        void refresh(readPreferences);
      }
    });
    return () => {
      disposed = true;
      stop?.();
    };
  });
  return {
    snapshot,
    keys: () => {
      const write = activeAttempt();
      return write?.phase === "saving" ? write.keys : snapshot().keys;
    },
    saving: () => activeAttempt()?.phase === "saving",
    error: () => {
      const write = activeAttempt();
      return write?.phase === "saving" ? undefined : (snapshot().error ?? write?.error);
    },
    available: () => Boolean(scope()),
    disabled: () => {
      const observed = snapshot();
      const write = activeAttempt();
      return (
        (write !== undefined && write.phase !== "failed") ||
        !observed.ready ||
        !current(observed.scope)
      );
    },
    toggle(key: string) {
      change((keys) =>
        keys.includes(key) ? keys.filter((entry) => entry !== key) : [...keys, key],
      );
    },
    move(key: string, destination: string, side: "before" | "after") {
      change((keys) => {
        const from = keys.indexOf(key);
        const to = keys.indexOf(destination);
        if (from < 0 || to < 0 || from === to) {
          return keys;
        }
        // Move in the full preference so refs absent from the catalog are retained.
        const index = to - Number(from < to) + Number(side === "after");
        if (index === from) {
          return keys;
        }
        const next = [...keys];
        next.splice(from, 1);
        next.splice(index, 0, key);
        return next;
      });
    },
    retry() {
      const target = scope();
      if (target) {
        setAttempt((write) =>
          write?.scope === target && write.phase === "failed" ? undefined : write,
        );
        invalidateUserPreferences(target.client);
      }
      void refresh(readPreferences);
    },
  };
}

/** Presentation order and the remembered tab are fixed until dismissal; membership and save outcomes stay live. */
export function createChatModelFavoritesOpening(
  favorites: ReturnType<typeof createChatModelFavorites>,
  readScope: ReturnType<typeof createChatModelFavoritesScope>["scope"],
  isOpen: () => boolean,
  selected: () => string,
) {
  return createMemo<{
    scope: ReturnType<typeof readScope>;
    open: boolean;
    ready: boolean;
    keys: readonly string[];
    selected: string;
    favoritesTab: boolean;
  }>((previous) => {
    const scope = readScope();
    const open = isOpen();
    if (open && previous?.open && previous.ready && previous.scope === scope) {
      return previous;
    }
    const snapshot = favorites.snapshot();
    return {
      scope,
      open,
      ready: snapshot.ready,
      keys: snapshot.keys,
      selected: selected(),
      favoritesTab: loadModelPickerFavoritesTab(),
    };
  });
}

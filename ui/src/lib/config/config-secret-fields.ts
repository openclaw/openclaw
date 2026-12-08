import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isSecretRefShape } from "../../../../src/config/redact-snapshot.secret-ref.js";
import { registerListener } from "../../../../src/shared/listeners.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ConfigSnapshot } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { copyWithPathPatch, REDACTED_SENTINEL } from "../config-form-utils.ts";
import { listen } from "../reactive/listener.ts";
import {
  prepareCredentialDraft,
  isNewStoredCredential,
  type CredentialDraft,
  type StoreCredentialRef,
} from "../secrets-store/credential-draft.ts";
import { showToast } from "../toast.ts";
import type { ConfigPatchAck } from "./config-draft-model.ts";
import { buildSecretFieldPatch, secretRowMatchesSavedList } from "./config-secret-field-patch.ts";
import { resolveEditableSnapshotConfig } from "./config-state-model.ts";
import {
  isStoredSecretReference,
  storedSecretSource,
  type StoredSecretSource,
} from "./stored-secret-source.ts";

type ConfigPath = Array<string | number>;

const fieldKey = (path: ConfigPath) => JSON.stringify(path);

const MISSING = Symbol("missing");

/** The saved value at a path, or MISSING when the snapshot can't say. */
function savedValue(snapshot: ConfigSnapshot | null | undefined, path: ConfigPath): unknown {
  let node: unknown = resolveEditableSnapshotConfig(snapshot);
  if (node === null) {
    return MISSING;
  }
  for (const segment of path) {
    // A SecretRef's parts are a reference too; none of them is a value to type over.
    if (isRecord(node) && isSecretRefShape(node)) {
      return REDACTED_SENTINEL;
    }
    node =
      isRecord(node) || Array.isArray(node)
        ? (node as Record<string, unknown>)[segment]
        : undefined;
  }
  return isRecord(node) && isSecretRefShape(node) ? REDACTED_SENTINEL : node;
}

/**
 * Whether a held edit may still go out. Only a stored secret proven to be plain text in the file is
 * written over. A reference, or a ${VAR} the field wasn't showing when typing began, can arrive
 * from elsewhere while the edit is held; Save never writes over either. Undefined means the
 * snapshot can't tell yet, and the edit waits.
 */
function canWriteOver(
  snapshot: ConfigSnapshot | null | undefined,
  path: ConfigPath,
  baseline: unknown,
): boolean | undefined {
  const saved = savedValue(snapshot, path);
  if (saved === MISSING) {
    return undefined;
  }
  if (saved === REDACTED_SENTINEL) {
    return storedSecretSource(snapshot, path).kind === "literal";
  }
  return !(typeof saved === "string" && saved.includes("${") && saved !== baseline);
}

/** What a form may do with the stored secret at a path. */
export type StoredSecretSources = {
  credentialClient?: () => Pick<GatewayBrowserClient, "request"> | null;
  isReference?: (path: ConfigPath) => boolean;
  source: (path: ConfigPath) => StoredSecretSource;
};

export type ConfigSecretFields = StoredSecretSources & {
  saveWithForm?: boolean;
  /** A native collection edit carries form-owned intent with its existing row identity. */
  remapChildren?: (
    path: ConfigPath,
    keys: ReadonlyMap<string | number, string | number>,
    edit: () => boolean,
  ) => boolean;
  read: (path: ConfigPath) => CredentialDraft | undefined;
  hold: (path: ConfigPath, text: CredentialDraft, label: string) => void;
  release: (path: ConfigPath) => void;
  save: (path: ConfigPath, value: unknown) => Promise<{ ok: true } | { ok: false; error: string }>;
  subscribe: (listener: () => void) => () => void;
};

type SecretFieldsContext = Pick<
  ApplicationContext,
  "runtimeConfig" | "gateway" | "router" | "navigate"
>;

/**
 * Unsaved secret fields stay here, outside the config draft, so no autosave can carry them.
 * They survive the field unmounting, and a field Save is the only way they reach the Gateway.
 */
function createConfigSecretFields(context: SecretFieldsContext) {
  const runtime = context.runtimeConfig;
  const entries = new Map<
    string,
    {
      path: ConfigPath;
      /** The saved value the field showed when typing began. */
      baseline: unknown;
      label: string;
      saveWithForm?: boolean;
      text: CredentialDraft;
      routeId: string;
      pathname: string;
      search: string;
    }
  >();
  const listeners = new Set<() => void>();
  let scope: number | undefined;
  let wired = false;
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const currentScope = () => gatewayPresentationScope(context.gateway).key;
  // A different Gateway never inherits a secret typed for the previous one.
  // The edit is dropped, never carried over, and the person is told which field lost it.
  const syncScope = () => {
    if (entries.size > 0 && scope !== currentScope()) {
      const dropped = [...entries.values()];
      entries.clear();
      notify();
      for (const entry of dropped) {
        showToast({
          severity: "error",
          message: t("configForm.secretDroppedOnConnectionChange", { field: entry.label }),
          durationMs: 12_000,
        });
      }
    }
  };
  // A stored secret's source can change with the saved config, so fields re-read it.
  let seenSnapshot = runtime.state.configSnapshot;
  runtime.subscribe(() => {
    if (runtime.state.configSnapshot !== seenSnapshot) {
      seenSnapshot = runtime.state.configSnapshot;
      notify();
    }
  });
  // Draft rows that moved or vanished would put the value on another saved row.
  const rowsMatch = (path: ConfigPath) => {
    const base = resolveEditableSnapshotConfig(runtime.state.configSnapshot);
    return !base || secretRowMatchesSavedList({ base, draft: runtime.state.configForm, path });
  };
  const writable = (path: ConfigPath) =>
    canWriteOver(runtime.state.configSnapshot, path, entries.get(fieldKey(path))?.baseline);
  // An edit over something that turned into a reference is dropped, so the field shows that instead.
  const dropUnwritable = () => {
    let dropped = false;
    for (const [key, entry] of entries) {
      if (writable(entry.path) === false) {
        entries.delete(key);
        dropped = true;
      }
    }
    if (dropped) {
      notify();
    }
  };
  const noteLeft = (pathname: string) => {
    const left = [...entries.values()].find(
      (entry) => !entry.saveWithForm && entry.pathname !== pathname,
    );
    if (left) {
      showToast({
        severity: undefined,
        actionPrimary: true,
        message: t("configForm.secretUnsavedOnLeave", { field: left.label }),
        actionLabel: t("configForm.secretReview"),
        onAction: () =>
          // SAFETY: The route id was read from the router's own match for this location.
          context.navigate(left.routeId as Parameters<SecretFieldsContext["navigate"]>[0], {
            pathname: left.pathname,
            search: left.search,
          }),
        durationMs: 12_000,
      });
    }
  };
  const wire = () => {
    if (wired) {
      return;
    }
    wired = true;
    listen(window, "beforeunload", (event) => {
      if (entries.size > 0) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
    runtime.subscribe(() => {
      syncScope();
      dropUnwritable();
    });
    let pathname = context.router.getState().location.pathname;
    context.router.subscribe((state) => {
      if (state.location.pathname !== pathname) {
        pathname = state.location.pathname;
        noteLeft(pathname);
      }
    });
  };
  const prepare = async (
    client: Pick<GatewayBrowserClient, "request">,
    path: ConfigPath,
    value: unknown,
    onStored: (reference: StoreCredentialRef, fieldPath: ConfigPath, prepared: unknown) => void,
    saveScope = currentScope(),
  ): Promise<unknown> => {
    syncScope();
    let preparedValue = value;
    for (const entry of entries.values()) {
      if (!path.every((segment, index) => entry.path[index] === segment)) {
        continue;
      }
      const relative = entry.path.slice(path.length);
      const fieldValue = relative.reduce<unknown>(
        (node, segment) =>
          isRecord(node) || Array.isArray(node) ? Reflect.get(node, segment) : undefined,
        preparedValue,
      );
      // Only explicit held intent can create an entry. A form draft carries its valid string,
      // while an individual field Save may carry that same held object inside a new group.
      if (
        !isNewStoredCredential(entry.text) ||
        (fieldValue !== entry.text && (!entry.saveWithForm || fieldValue !== entry.text.value))
      ) {
        continue;
      }
      const draft = entry.text;
      await prepareCredentialDraft(client, draft, (reference) => {
        const patched = copyWithPathPatch(preparedValue, relative, reference);
        if (!patched.ok) {
          throw new Error(t("configForm.draftRejected"));
        }
        preparedValue = patched.value;
        if (
          saveScope === currentScope() &&
          entries.get(fieldKey(entry.path)) === entry &&
          entry.text === draft
        ) {
          entry.text = reference;
          notify();
        }
        onStored(reference, entry.path, preparedValue);
      });
      if (saveScope !== currentScope()) {
        throw new Error(t("secretsStore.credential.targetChanged"));
      }
    }
    return preparedValue;
  };
  const write = (
    path: ConfigPath,
    value: unknown,
    saveScope: number,
    onStored: (reference: StoreCredentialRef, fieldPath: ConfigPath, prepared: unknown) => void,
  ) =>
    runtime.runExternalMutation<ConfigPatchAck>(
      async (client) => {
        const preparedValue = await prepare(client, path, value, onStored, saveScope);
        if (!rowsMatch(path) || writable(path) === false) {
          throw new Error(t("configForm.draftRejected"));
        }
        const snapshot = runtime.state.configSnapshot;
        const base = resolveEditableSnapshotConfig(snapshot);
        if (!base || !snapshot?.hash) {
          throw new Error("Configuration is unavailable; refresh and try again.");
        }
        const { patch, replacePaths } = buildSecretFieldPatch({
          base,
          draft: runtime.state.configForm,
          path,
          value: preparedValue,
        });
        return client.request<ConfigPatchAck>("config.patch", {
          baseHash: snapshot.hash,
          raw: JSON.stringify(patch),
          sessionKey: runtime.state.applySessionKey,
          note: `settings: update ${path.map(String).join(".")}`,
          ...(replacePaths.length > 0 ? { replacePaths } : {}),
        });
      },
      {
        // Checked against the snapshot the patch is built from, right before it goes out.
        canDispatch: () =>
          saveScope === currentScope() && writable(path) !== false && rowsMatch(path),
        configWriteAck: (ack) => ack,
      },
    );
  const refuse = (path: ConfigPath) => {
    dropUnwritable();
    if (entries.delete(fieldKey(path))) {
      notify();
    }
    // The field now shows what's saved there, which says why nothing was written.
    return { ok: false as const, error: "" };
  };
  return {
    prepare,
    remapChildren(
      path: ConfigPath,
      keys: ReadonlyMap<string | number, string | number>,
      edit: () => boolean,
    ): boolean {
      syncScope();
      const affected = [...entries].filter(
        ([, entry]) =>
          entry.saveWithForm &&
          entry.path.length > path.length &&
          path.every((segment, index) => entry.path[index] === segment) &&
          keys.get(entry.path[path.length]!) !== entry.path[path.length],
      );
      if (affected.length === 0) {
        return edit();
      }
      const moved: string[] = [];
      for (const [key] of affected) {
        entries.delete(key);
      }
      for (const [, entry] of affected) {
        const next = keys.get(entry.path[path.length]!);
        if (next !== undefined) {
          const nextPath = [...path, next, ...entry.path.slice(path.length + 1)];
          const key = fieldKey(nextPath);
          entries.set(key, { ...entry, path: nextPath });
          moved.push(key);
        }
      }
      // Publish the new ownership before synchronous row rendering; rejected edits restore it.
      const accepted = edit();
      if (!accepted) {
        for (const key of moved) {
          entries.delete(key);
        }
        for (const [key, entry] of affected) {
          entries.set(key, entry);
        }
      }
      notify();
      return accepted;
    },
    releaseWithin(path: ConfigPath) {
      for (const [key, entry] of entries) {
        if (path.every((segment, index) => entry.path[index] === segment)) {
          entries.delete(key);
        }
      }
      notify();
    },
    credentialClient: () => {
      const snapshot = context.gateway.snapshot;
      return snapshot.phase === "connected" && hasOperatorAdminAccess(snapshot.hello?.auth ?? null)
        ? snapshot.client
        : null;
    },
    isReference: (path: ConfigPath) => isStoredSecretReference(runtime.state.configSnapshot, path),
    source: (path: ConfigPath) => storedSecretSource(runtime.state.configSnapshot, path),
    read(path: ConfigPath) {
      syncScope();
      return entries.get(fieldKey(path))?.text;
    },
    hold(path: ConfigPath, text: CredentialDraft, label: string, saveWithForm?: boolean) {
      wire();
      syncScope();
      scope = currentScope();
      const key = fieldKey(path);
      const held = entries.get(key);
      const { location, matches } = context.router.getState();
      entries.set(key, {
        path: [...path],
        baseline: held ? held.baseline : savedValue(runtime.state.configSnapshot, path),
        label,
        saveWithForm,
        text,
        routeId: matches[0]?.routeId ?? "",
        pathname: location.pathname,
        search: location.search,
      });
      notify();
    },
    release(path: ConfigPath) {
      if (entries.delete(fieldKey(path))) {
        notify();
      }
    },
    async save(
      path: ConfigPath,
      value: unknown,
    ): Promise<{ ok: true } | { ok: false; error: string }> {
      syncScope();
      const saveScope = currentScope();
      if (writable(path) === false) {
        return refuse(path);
      }
      if (!rowsMatch(path)) {
        return { ok: false, error: t("configForm.draftRejected") };
      }
      let credential = value;
      const stored: string[] = [];
      const onStored = (
        reference: StoreCredentialRef,
        _fieldPath: ConfigPath,
        prepared: unknown,
      ) => {
        stored.push(reference.id);
        if (saveScope === currentScope()) {
          credential = prepared;
        }
      };
      let result = await write(path, credential, saveScope, onStored);
      if (!result.ok && result.reason === "conflict" && saveScope === currentScope()) {
        // Only this field goes out, so the latest saved config can safely take it.
        await runtime.refresh({ background: true });
        if (saveScope !== currentScope()) {
          return { ok: false, error: "" };
        }
        result =
          writable(path) === false ? result : await write(path, credential, saveScope, onStored);
      }
      if (saveScope !== currentScope()) {
        return { ok: false, error: "" };
      }
      if (!result.ok && writable(path) === false) {
        return refuse(path);
      }
      if (!result.ok && !rowsMatch(path)) {
        return { ok: false, error: t("configForm.draftRejected") };
      }
      return result.ok
        ? { ok: true }
        : {
            ok: false,
            error: [
              ...stored.map((name) => t("secretsStore.credential.created", { name })),
              result.error,
            ]
              .filter(Boolean)
              .join(" "),
          };
    },
    subscribe: (listener: () => void) => registerListener(listeners, listener),
  };
}

type ConfigSecretFieldOwner = ReturnType<typeof createConfigSecretFields>;
const owners = new WeakMap<object, ConfigSecretFieldOwner>();

export function configSecretFields(context: SecretFieldsContext): ConfigSecretFieldOwner {
  let owner = owners.get(context.runtimeConfig);
  if (!owner) {
    owner = createConfigSecretFields(context);
    owners.set(context.runtimeConfig, owner);
  }
  return owner;
}

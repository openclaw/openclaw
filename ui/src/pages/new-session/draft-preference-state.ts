import { USER_PREFS_ENTRY_LIMIT } from "../../../../packages/gateway-protocol/src/schema/user-profile-constants.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { invalidateUserPreferences, saveUserPreferences } from "../../app/user-prefs-cache.ts";
import { t } from "../../i18n/index.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import type { DraftPreferenceOptions } from "./draft-gateway-contract.ts";
import { isNewSessionCatalogTarget, type NewSessionRouteData } from "./location.ts";
import type { SavedModelPatch } from "./model-selection.ts";
import {
  decodeIdentityPreferences,
  encodeIdentityPreferences,
  loadBrowserPreferences,
  loadNewSessionPreference,
  PREFS_MIGRATION_KEY,
  replaceBrowserPreference,
  resolveNewSessionFolderPreference,
  type NewSessionPreference,
} from "./preferences.ts";

export type SubmittedWorktreePreference = NewSessionPreference & {
  selectedBaseRef?: string;
};

type DraftPreferenceSnapshot = Readonly<{
  source: ApplicationContext["gateway"] | null;
  client: ApplicationContext["gateway"]["snapshot"]["client"];
  gatewayUrl: string;
  recoveryScope: string;
  bootId: string;
  connected: boolean;
  connectionEpoch: number;
  data: NewSessionRouteData | undefined;
  pendingPlacementSessionKey: string;
  agentsHydrated: boolean;
}>;

type PreferenceScope = Pick<
  DraftPreferenceSnapshot,
  "source" | "client" | "connected" | "recoveryScope" | "connectionEpoch"
> & { profileId: string | undefined };

type PreferenceWrites = {
  agents: Map<string, { write: Promise<void> }>;
  revision: object;
  listeners: Set<(agentId: string, preference: NewSessionPreference, consumed: boolean) => void>;
};

export class DraftPreferenceState {
  private static readonly preferenceWriters = new WeakMap<
    ApplicationContext["gateway"],
    PreferenceWrites
  >();
  private preferenceScope: PreferenceScope | undefined;
  private preferenceModeValue: "local" | "loading" | "remote" = "local";
  private identityPreferences: Record<string, NewSessionPreference> = {};
  private preferenceLoad: Promise<void> = Promise.resolve();
  private preferenceLoadRevision = 0;
  private stopPreferencePublication: (() => void) | undefined;

  constructor(
    private readonly read: () => DraftPreferenceSnapshot,
    private readonly callbacks: DraftPreferenceOptions & {
      changed: () => void;
      onAdoptAgentDefaults: () => void;
      onExternalPreferencesChanged?: () => void;
    },
  ) {}

  static forChat(context: ApplicationContext): DraftPreferenceState {
    return new DraftPreferenceState(
      () => {
        const gateway = context.gateway;
        const snapshot = gateway.snapshot;
        return {
          source: gateway,
          client: snapshot.client,
          gatewayUrl: gateway.connection.gatewayUrl,
          recoveryScope: snapshot.hello?.auth?.recoveryScope ?? "",
          bootId: snapshot.hello?.server?.bootId ?? "",
          connected: snapshot.phase === "connected",
          connectionEpoch: 0,
          data: undefined,
          pendingPlacementSessionKey: "",
          agentsHydrated: true,
        };
      },
      { changed: () => {}, onAdoptAgentDefaults: () => {} },
    );
  }

  get loading(): boolean {
    return this.preferenceModeValue === "loading";
  }

  synchronize() {
    const state = this.read();
    const gateway = state.source;
    if (!gateway) {
      return;
    }
    const scope: PreferenceScope = { ...state, profileId: gateway.snapshot.selfUser?.id };
    const keys = [
      "source",
      "client",
      "connected",
      "recoveryScope",
      "connectionEpoch",
      "profileId",
    ] as const;
    if (this.preferenceScope && keys.every((key) => scope[key] === this.preferenceScope?.[key])) {
      return;
    }
    this.disconnect();
    this.preferenceScope = scope;
    this.identityPreferences = {};
    const { client, connected, recoveryScope, profileId } = scope;
    if (connected) {
      const listeners = this.preferenceWrites(gateway).listeners;
      const listener = (agentId: string, preference: NewSessionPreference, consumed: boolean) => {
        const snapshot = gateway.snapshot;
        if (
          this.preferenceScope !== scope ||
          snapshot.client !== client ||
          snapshot.hello?.auth?.recoveryScope !== recoveryScope ||
          snapshot.selfUser?.id !== profileId
        ) {
          return;
        }
        this.identityPreferences = { ...this.identityPreferences, [agentId]: preference };
        if (consumed) {
          this.adoptPreferences();
        } else {
          this.callbacks.changed();
        }
      };
      listeners.add(listener);
      this.stopPreferencePublication = () => listeners.delete(listener);
    }
    const remote =
      connected &&
      client &&
      profileId &&
      isGatewayMethodAdvertised(gateway.snapshot, "users.prefs.get") === true &&
      isGatewayMethodAdvertised(gateway.snapshot, "users.prefs.set") === true;
    this.preferenceModeValue = remote ? "loading" : "local";
    const loadRevision = ++this.preferenceLoadRevision;
    this.preferenceLoad = remote
      ? this.loadIdentityPreferences({
          client,
          profileId,
          gatewayUrl: state.gatewayUrl,
          scope,
          loadRevision,
          externalChange: false,
        })
      : Promise.resolve();
  }

  refreshRemote(): boolean {
    const scope = this.preferenceScope;
    const state = this.read();
    if (
      !scope?.client ||
      !scope.connected ||
      !scope.profileId ||
      this.preferenceModeValue === "local"
    ) {
      return false;
    }
    const loadRevision = ++this.preferenceLoadRevision;
    invalidateUserPreferences(scope.client);
    this.preferenceLoad = this.loadIdentityPreferences({
      client: scope.client,
      profileId: scope.profileId,
      gatewayUrl: state.gatewayUrl,
      scope,
      loadRevision,
      externalChange: this.preferenceModeValue === "remote",
    });
    return true;
  }

  disconnect() {
    this.preferenceLoadRevision += 1;
    this.stopPreferencePublication?.();
    this.stopPreferencePublication = undefined;
    this.preferenceScope = undefined;
  }

  private adoptPreferences() {
    if (this.read().agentsHydrated) {
      this.callbacks.onAdoptAgentDefaults();
    }
    this.callbacks.changed();
  }

  readPreference(agentId: string): NewSessionPreference | null {
    const snapshot = this.read();
    if (
      isNewSessionCatalogTarget(snapshot.data) ||
      snapshot.data?.group ||
      snapshot.pendingPlacementSessionKey
    ) {
      return null;
    }
    const ordinary =
      this.preferenceModeValue === "remote"
        ? (this.identityPreferences[normalizeAgentId(agentId)] ?? null)
        : loadNewSessionPreference(snapshot.gatewayUrl, agentId);
    if (this.callbacks.preferenceScope !== "palette") {
      return ordinary;
    }
    const palette = this.callbacks.readPalettePreference?.();
    return {
      ...ordinary,
      ...(palette?.agentId === normalizeAgentId(agentId) ? palette.selection : {}),
      worktreeName: "",
    };
  }

  private preferenceWrites(source: ApplicationContext["gateway"]): PreferenceWrites {
    let writes = DraftPreferenceState.preferenceWriters.get(source);
    if (!writes) {
      writes = { agents: new Map(), revision: {}, listeners: new Set() };
      DraftPreferenceState.preferenceWriters.set(source, writes);
    }
    return writes;
  }

  capturePreferenceConsumption(
    agentId: string,
    workspace: string,
    expected: SubmittedWorktreePreference,
  ) {
    return this.preparePreferenceWrite(agentId, workspace, { worktreeName: "" }, expected);
  }

  persistPreference(
    agentId: string,
    workspace: string | undefined,
    patch: NewSessionPreference,
    patchSaved?: SavedModelPatch,
  ) {
    return this.preparePreferenceWrite(agentId, workspace, patch, undefined, patchSaved)?.();
  }

  private preparePreferenceWrite(
    agentIdValue: string,
    workspace: string | undefined,
    patch: NewSessionPreference,
    expected?: SubmittedWorktreePreference,
    patchSaved?: SavedModelPatch,
  ): ((consume?: () => void) => void | Promise<void>) | undefined {
    const { source, client, gatewayUrl, recoveryScope, bootId, data, pendingPlacementSessionKey } =
      this.read();
    const accepted = expected !== undefined;
    const persist =
      !isNewSessionCatalogTarget(data) && !data?.group && (accepted || !pendingPlacementSessionKey);
    if ((!persist && !accepted) || !source) {
      return undefined;
    }
    const scope = this.preferenceScope;
    const profileId = source.snapshot.selfUser?.id;
    const preferenceLoad = this.preferenceLoad;
    const agentId = normalizeAgentId(agentIdValue);
    const writes = this.preferenceWrites(source);
    let writer = writes.agents.get(agentId);
    if (!writer) {
      writer = { write: Promise.resolve() };
      writes.agents.set(agentId, writer);
    }
    const ownsConnection = () =>
      Boolean(
        client &&
        source.snapshot.client === client &&
        source.snapshot.phase === "connected" &&
        source.connection.gatewayUrl === gatewayUrl &&
        client.recoveryScope === recoveryScope &&
        (source.snapshot.hello?.auth?.recoveryScope ?? "") === recoveryScope &&
        source.snapshot.hello?.server?.bootId === bootId &&
        source.snapshot.selfUser?.id === profileId,
      );
    const nextPatch = accepted
      ? patch
      : { ...(workspace === undefined ? {} : { workspace }), ...patch };
    const matchSubmitted = (current: NewSessionPreference | null | undefined) => {
      if (!expected) {
        return "match";
      }
      if (
        !current ||
        current.worktreeName !== expected.worktreeName ||
        current.worktree !== true ||
        (current.workspace ?? workspace) !== workspace ||
        resolveNewSessionFolderPreference(current, workspace ?? "").folder !== expected.folder ||
        (current.projectId ?? "") !== (expected.projectId ?? "")
      ) {
        return "superseded";
      }
      if (expected.selectedBaseRef !== undefined) {
        return (current.baseRef ?? "") === expected.selectedBaseRef ? "match" : "superseded";
      }
      if (!current.baseRef && expected.baseRef) {
        return "unconfirmed";
      }
      return (current.baseRef ?? "") === (expected.baseRef ?? "") ? "match" : "superseded";
    };
    return async (consume) => {
      if (accepted && !ownsConnection()) {
        return;
      }
      consume?.();
      if (!persist) {
        return;
      }
      const isCurrent = () => ownsConnection() && (accepted || this.preferenceScope === scope);
      const queued = this.preferenceModeValue !== "local";
      const write = async () => {
        if (queued) {
          await preferenceLoad;
          if (!client || !isCurrent()) {
            return undefined;
          }
        }
        try {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            let current: Record<string, unknown> | undefined;
            if (this.preferenceModeValue !== "local") {
              if (!client || !profileId || !isCurrent()) {
                return undefined;
              }
              const { loadUserPreferences } = await import("../../app/user-prefs-request.ts");
              const result = await loadUserPreferences(client, profileId);
              if (!isCurrent()) {
                return undefined;
              }
              if (result.status !== "ok") {
                return false;
              }
              current = result.entries;
            }
            const preference = current
              ? decodeIdentityPreferences(current)[agentId]
              : loadNewSessionPreference(gatewayUrl, agentId);
            const match = matchSubmitted(preference);
            if (match !== "match") {
              return match === "superseded";
            }
            const change = patchSaved ? patchSaved(preference) : nextPatch;
            if (!change) {
              return true;
            }
            let next = { ...preference, ...change };
            if (current && client) {
              const entries = encodeIdentityPreferences({ [agentId]: next });
              const result = await saveUserPreferences(client, {
                entries,
                expectedEntries: Object.fromEntries(
                  Object.keys(entries).map((key) => [key, current[key] ?? null]),
                ),
              });
              if (!ownsConnection() || (result.status !== "ok" && !isCurrent())) {
                return undefined;
              }
              if (result.status === "conflict") {
                continue;
              }
              if (result.status !== "ok") {
                return false;
              }
              replaceBrowserPreference(gatewayUrl, agentId, next);
            } else {
              if (!replaceBrowserPreference(gatewayUrl, agentId, next)) {
                return false;
              }
              next = loadNewSessionPreference(gatewayUrl, agentId) ?? {};
            }
            writes.revision = {};
            for (const listener of writes.listeners) {
              listener(agentId, next, accepted);
            }
            if (current && this.preferenceScope === scope) {
              this.identityPreferences = { ...this.identityPreferences, [agentId]: next };
              if (this.callbacks.preferenceScope === "palette") {
                this.adoptPreferences();
              } else {
                this.callbacks.changed();
              }
            }
            return true;
          }
          return false;
        } catch {
          return false;
        }
      };
      const pending = queued ? writer.write.then(write, write) : write();
      writer.write = pending.then((confirmed) => {
        if (confirmed === false && isCurrent()) {
          showToast({
            severity: "error",
            message: t(
              accepted
                ? "newSession.worktreeNameClearUnconfirmed"
                : "newSession.preferenceSaveUnconfirmed",
            ),
          });
        }
      });
      return writer.write;
    };
  }

  private async loadIdentityPreferences(params: {
    client: NonNullable<ApplicationContext["gateway"]["snapshot"]["client"]>;
    gatewayUrl: string;
    scope: PreferenceScope;
    profileId: string;
    loadRevision: number;
    externalChange: boolean;
  }): Promise<void> {
    const source = this.read().source;
    const writes = source ? this.preferenceWrites(source) : undefined;
    const revision = writes?.revision;
    const isCurrentLoad = () =>
      this.preferenceScope === params.scope && this.preferenceLoadRevision === params.loadRevision;
    let conflicts = 0;
    try {
      const { loadUserPreferences } = await import("../../app/user-prefs-request.ts");
      const readEntries = async () => {
        const result = await loadUserPreferences(params.client, params.profileId);
        if (result.status !== "ok") {
          throw new Error("User preferences unavailable");
        }
        return result.entries;
      };
      if (!isCurrentLoad()) {
        return;
      }
      let entries = await readEntries();
      const browserPreferences = loadBrowserPreferences(params.gatewayUrl);
      while (isCurrentLoad()) {
        if (writes?.revision !== revision) {
          return this.loadIdentityPreferences(params);
        }
        let preferences = decodeIdentityPreferences(entries);
        if (!params.externalChange && entries[PREFS_MIGRATION_KEY] !== true && conflicts < 3) {
          const missing = Object.fromEntries(
            Object.entries(browserPreferences).filter(
              ([agentId]) => !Object.hasOwn(preferences, agentId),
            ),
          );
          const imports = Object.entries(encodeIdentityPreferences(missing));
          const batch = Object.fromEntries(imports.slice(0, USER_PREFS_ENTRY_LIMIT - 1));
          if (imports.length < USER_PREFS_ENTRY_LIMIT) {
            batch[PREFS_MIGRATION_KEY] = true;
          }
          const response = await saveUserPreferences(params.client, {
            entries: batch,
            expectedEntries: {
              ...Object.fromEntries(Object.keys(batch).map((key) => [key, entries[key] ?? null])),
              [PREFS_MIGRATION_KEY]: entries[PREFS_MIGRATION_KEY] ?? null,
            },
          }).catch(() => null);
          if (!isCurrentLoad()) {
            return;
          }
          if (response?.status === "conflict") {
            conflicts += 1;
            entries = await readEntries();
            continue;
          }
          if (response?.status === "ok") {
            entries = { ...entries, ...batch };
            continue;
          }
          if (conflicts === 0) {
            preferences = { ...browserPreferences, ...preferences };
          }
        }
        if (writes?.revision !== revision) {
          return this.loadIdentityPreferences(params);
        }
        if (
          params.externalChange &&
          JSON.stringify(preferences) === JSON.stringify(this.identityPreferences)
        ) {
          return;
        }
        this.identityPreferences = preferences;
        this.preferenceModeValue = "remote";
        for (const [agentId, preference] of Object.entries(preferences)) {
          replaceBrowserPreference(params.gatewayUrl, agentId, preference);
        }
        if (params.externalChange) {
          if (this.read().agentsHydrated) {
            this.callbacks.onExternalPreferencesChanged?.();
          }
          this.callbacks.changed();
        } else {
          this.adoptPreferences();
        }
        return;
      }
    } catch {
      if (isCurrentLoad()) {
        if (!params.externalChange) {
          this.preferenceModeValue = conflicts > 0 ? "remote" : "local";
        }
        this.callbacks.changed();
      }
    }
  }
}

export function rememberChatAccessProgram(
  owner: { accessPreferences?: DraftPreferenceState },
  context: ApplicationContext,
  agentId: string,
  program: NonNullable<NewSessionPreference["cyberAccessProgram"]>,
) {
  const preferences = (owner.accessPreferences ??= DraftPreferenceState.forChat(context));
  preferences.synchronize();
  return preferences.persistPreference(agentId, undefined, { cyberAccessProgram: program });
}

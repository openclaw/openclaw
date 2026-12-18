import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import {
  clearBootRecords,
  retirePendingBootRecord,
  bootRecordOwner,
  sameBootRecordOwner,
  subscribeBootRecordChanges,
  readOfflineStorageScope,
  persistBootRecord,
  resolveBootRecordAuth,
  type BootRecord,
} from "./boot-record.ts";
import type { ApplicationContext } from "./context.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { clearWarmBootState } from "./warm-boot-retirement.ts";

export function subscribeWarmBootConnection(
  gateway: ApplicationGateway,
  record: BootRecord | null,
  onRejected: () => void,
): () => void {
  const bootConnectionRevision = gateway.connectionRevision;
  let pendingBootProfileId = record?.profileId;
  let retainedScope = record?.recoveryScope;
  let admittedOwner = record ? bootRecordOwner(record) : undefined;
  const stopRetirement = subscribeBootRecordChanges(
    ({ scope, external, replacement, retiredOwner }) => {
      if (scope === undefined || scope === gatewayCredentialScope(gateway.connection.gatewayUrl)) {
        const snapshot = gateway.snapshot;
        const liveScope = snapshot.hello?.auth?.recoveryScope;
        const owner =
          liveScope ?? readOfflineStorageScope({ client: snapshot.client }) ?? retainedScope;
        const capturedOwner = admittedOwner;
        const currentOwner = owner ? { recoveryScope: owner } : capturedOwner;
        if (sameBootRecordOwner(replacement, currentOwner)) {
          if (!sameBootRecordOwner(replacement, capturedOwner)) {
            admittedOwner = undefined;
          }
          return;
        }
        if (
          !currentOwner ||
          (retiredOwner &&
            !sameBootRecordOwner(retiredOwner, currentOwner) &&
            !sameBootRecordOwner(retiredOwner, capturedOwner))
        ) {
          return;
        }
        pendingBootProfileId = undefined;
        admittedOwner = undefined;
        if (
          external ||
          !liveScope ||
          (retainedScope !== undefined && liveScope === retainedScope)
        ) {
          retirePendingBootRecord(
            gatewayCredentialScope(gateway.connection.gatewayUrl),
            currentOwner,
          );
          gateway.snapshot.client?.retireOfflineRecoveryScope?.();
        }
        onRejected();
        if (external) {
          gateway.stop();
        }
      }
    },
  );
  const stopConnection = gateway.subscribe((snapshot) => {
    if (gateway.connectionRevision !== bootConnectionRevision) {
      if (admittedOwner) {
        onRejected();
      }
      pendingBootProfileId = undefined;
      admittedOwner = undefined;
    }
    if (
      pendingBootProfileId !== undefined &&
      (snapshot.lastErrorAuthReason ||
        (snapshot.lastErrorCode !== null && snapshot.lastErrorCode !== "GATEWAY_BUSY"))
    ) {
      onRejected();
      if (admittedOwner) {
        clearBootRecords(gatewayCredentialScope(gateway.connection.gatewayUrl), admittedOwner);
      }
      pendingBootProfileId = undefined;
    }
    if (snapshot.phase !== "connected" || pendingBootProfileId === undefined) {
      return;
    }
    const scopeMismatch =
      retainedScope !== undefined && snapshot.hello?.auth?.recoveryScope !== retainedScope;
    const profileMismatch =
      retainedScope === undefined && pendingBootProfileId !== (snapshot.selfUser?.id ?? null);
    pendingBootProfileId = undefined;
    if (profileMismatch || scopeMismatch) {
      onRejected();
      if (admittedOwner) {
        void clearWarmBootState(
          gatewayCredentialScope(gateway.connection.gatewayUrl),
          admittedOwner,
        );
      }
    }
    retainedScope = snapshot.hello?.auth?.recoveryScope;
  });
  return () => {
    stopRetirement();
    stopConnection();
  };
}

export function subscribeBootRecordPersistence(
  {
    gateway,
    agents,
    sessions,
    theme,
  }: Pick<ApplicationContext, "gateway" | "agents" | "sessions" | "theme">,
  initialRecord: BootRecord | null,
) {
  type RecordInputs = Omit<BootRecord, "savedAt" | "groups" | "sectionOrder"> & {
    groups: readonly BootRecord["groups"][number][];
    sectionOrder: readonly string[];
  };
  let lastInputs: RecordInputs | undefined;
  const connectionRevision = gateway.connectionRevision;
  let routingDefaults = initialRecord
    ? {
        gatewayScope: initialRecord.scope,
        recoveryScope: initialRecord.recoveryScope,
        agents: initialRecord.agents,
      }
    : null;
  const persistLiveBootRecord = () => {
    if (gateway.snapshot.phase !== "connected" || gateway.snapshot.client?.offlineRecoveryRetired) {
      lastInputs = undefined;
      return;
    }
    const scope = gatewayCredentialScope(gateway.connection.gatewayUrl);
    const auth = resolveBootRecordAuth(gateway.snapshot.hello?.auth, gateway.connection.token);
    if (!auth) {
      lastInputs = undefined;
      return;
    }
    const agentsList = agents.state.agentsList;
    if (agentsList) {
      routingDefaults = {
        gatewayScope: scope,
        recoveryScope: gateway.snapshot.hello?.auth?.recoveryScope,
        agents: agentsList,
      };
    }
    if (
      agentsList &&
      sessions.groupsStatus() === "ready" &&
      gateway.snapshot.selfUser !== undefined
    ) {
      const palette = theme.appliedPalette?.catalogTheme;
      const inputs: RecordInputs = {
        version: 2,
        theme: palette,
        themeDeviceCredential:
          palette && auth.authMethod === "token"
            ? resolveBootRecordAuth({
                method: "device-token",
                deviceToken: gateway.snapshot.hello?.auth?.deviceToken,
              })?.credential
            : undefined,
        recoveryScope: gateway.snapshot.client?.recoveryScopeReady
          ? gateway.snapshot.client.recoveryScope
          : gateway.snapshot.hello?.auth?.recoveryScope,
        ...auth,
        scope,
        profileId: gateway.snapshot.selfUser?.id ?? null,
        agents: agentsList,
        groups: sessions.state.groupSettings,
        sectionOrder: sessions.state.sectionOrder,
      };
      if (
        lastInputs?.scope === inputs.scope &&
        lastInputs.recoveryScope === inputs.recoveryScope &&
        lastInputs.authMethod === inputs.authMethod &&
        lastInputs.credential === inputs.credential &&
        lastInputs.profileId === inputs.profileId &&
        lastInputs.agents === inputs.agents &&
        lastInputs.groups === inputs.groups &&
        lastInputs.sectionOrder === inputs.sectionOrder &&
        lastInputs.theme === inputs.theme &&
        lastInputs.themeDeviceCredential === inputs.themeDeviceCredential
      ) {
        return;
      }
      lastInputs = inputs;
      persistBootRecord({
        ...inputs,
        savedAt: Date.now(),
        groups: [...inputs.groups],
        sectionOrder: [...inputs.sectionOrder],
      });
    } else {
      lastInputs = undefined;
    }
  };
  const stops = [gateway, agents, sessions, theme].map((capability) =>
    capability.subscribe(persistLiveBootRecord),
  );
  const readOfflineAgents = () => {
    const account = readOfflineStorageScope({ client: gateway.snapshot.client });
    return gateway.connectionRevision === connectionRevision &&
      gateway.snapshot.phase !== "connected" &&
      account &&
      routingDefaults?.recoveryScope === account &&
      routingDefaults.gatewayScope === gatewayCredentialScope(gateway.connection.gatewayUrl)
      ? routingDefaults.agents
      : null;
  };
  return {
    readSessionDefaults: () => {
      const roster = readOfflineAgents();
      return roster ? { mainKey: roster.mainKey, scope: roster.scope } : null;
    },
    readAgentIdentity: (agentId: string) => {
      const agent = readOfflineAgents()?.agents.find((entry) => entry.id === agentId);
      return agent
        ? { agentId, name: agent.identity?.name || agent.name, emoji: agent.identity?.emoji }
        : null;
    },
    dispose: () => stops.forEach((stop) => stop()),
  };
}

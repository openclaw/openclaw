import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { sessionCapRequiresHomeConfirmation } from "../lib/sessions/home-session.ts";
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
import { clearWarmBootSnapshots, clearWarmBootState } from "./warm-boot-retirement.ts";

function canConfirmBootOwner(snapshot: ApplicationGateway["snapshot"]) {
  return (
    snapshot.phase === "connected" &&
    !snapshot.client?.offlineRecoveryRetired &&
    (snapshot.client?.recoveryScopeReady !== false || Boolean(snapshot.hello?.auth?.recoveryScope))
  );
}

export function subscribeWarmBootConnection(
  gateway: ApplicationGateway,
  record: BootRecord | null,
  onRejected: () => void,
): () => void {
  let connectionRevision = gateway.connectionRevision;
  let pendingBoot = Boolean(record);
  let confirmedProfileId = record?.profileId;
  let profileScope = record?.recoveryScope;
  let retainedScope = profileScope;
  let admittedOwner = record ? bootRecordOwner(record) : undefined;
  let retiringOwner: typeof admittedOwner;
  const stopRetirement = subscribeBootRecordChanges(
    ({ scope, external, replacement, retiredOwner }) => {
      if (!external && sameBootRecordOwner(retiringOwner, retiredOwner)) {
        return;
      }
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
        pendingBoot = false;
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
    if (gateway.connectionRevision !== connectionRevision) {
      if (admittedOwner) {
        onRejected();
      }
      connectionRevision = gateway.connectionRevision;
      pendingBoot = false;
      confirmedProfileId = undefined;
      profileScope = undefined;
      retainedScope = undefined;
      admittedOwner = undefined;
    }
    if (
      pendingBoot &&
      (snapshot.lastErrorAuthReason ||
        (snapshot.lastErrorCode !== null && snapshot.lastErrorCode !== "GATEWAY_BUSY"))
    ) {
      onRejected();
      if (admittedOwner) {
        clearBootRecords(gatewayCredentialScope(gateway.connection.gatewayUrl), admittedOwner);
      }
      pendingBoot = false;
    }
    if (!canConfirmBootOwner(snapshot)) {
      return;
    }
    const liveScope =
      snapshot.hello?.auth?.recoveryScope ?? (snapshot.client?.recoveryScope || undefined);
    const profileId = snapshot.selfUser === undefined ? undefined : (snapshot.selfUser?.id ?? null);
    const scopeMismatch = retainedScope !== undefined && liveScope !== retainedScope;
    const profileMismatch =
      confirmedProfileId !== undefined &&
      profileId !== undefined &&
      confirmedProfileId !== profileId;
    const previousScope = scopeMismatch ? retainedScope : profileScope;
    pendingBoot = false;
    retainedScope = liveScope;
    if (scopeMismatch || profileId !== undefined) {
      confirmedProfileId = profileId;
      profileScope = liveScope;
    }
    if (profileMismatch || scopeMismatch) {
      onRejected();
      const scope = gatewayCredentialScope(gateway.connection.gatewayUrl);
      if (previousScope) {
        const previous = { recoveryScope: previousScope };
        if (!scopeMismatch) {
          retirePendingBootRecord(scope, previous);
          void clearWarmBootSnapshots(scope, previousScope);
          return;
        }
        retiringOwner = previous;
        void clearWarmBootState(scope, previous);
      }
      if (admittedOwner && !admittedOwner.recoveryScope) {
        retiringOwner = admittedOwner;
        clearBootRecords(scope, admittedOwner);
      }
      retiringOwner = undefined;
      admittedOwner = undefined;
    }
  });
  return () => {
    stopRetirement();
    stopConnection();
  };
}

export function subscribeBootRecordPersistence(
  { gateway, agents, sessions }: Pick<ApplicationContext, "gateway" | "agents" | "sessions">,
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
        sessionCap: initialRecord.sessionCap,
        agents: initialRecord.agents,
      }
    : null;
  const persistLiveBootRecord = () => {
    if (!canConfirmBootOwner(gateway.snapshot)) {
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
        sessionCap: gateway.snapshot.hello?.auth?.sessionCap,
        agents: agentsList,
      };
    }
    if (
      agentsList &&
      sessions.groupsStatus() === "ready" &&
      gateway.snapshot.selfUser !== undefined
    ) {
      const inputs: RecordInputs = {
        version: 2,
        recoveryScope: gateway.snapshot.client?.recoveryScopeReady
          ? gateway.snapshot.client.recoveryScope
          : gateway.snapshot.hello?.auth?.recoveryScope,
        ...auth,
        scope,
        profileId: gateway.snapshot.selfUser?.id ?? null,
        sessionCap: gateway.snapshot.hello?.auth?.sessionCap,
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
        lastInputs.sessionCap === inputs.sessionCap &&
        lastInputs.agents === inputs.agents &&
        lastInputs.groups === inputs.groups &&
        lastInputs.sectionOrder === inputs.sectionOrder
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
  const stops = [gateway, agents, sessions].map((capability) =>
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
      return roster
        ? {
            mainKey: roster.mainKey,
            scope: roster.scope,
            homeRequiresConfirmation: sessionCapRequiresHomeConfirmation(
              routingDefaults?.sessionCap,
            ),
          }
        : null;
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

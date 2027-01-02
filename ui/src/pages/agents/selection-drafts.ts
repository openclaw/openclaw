import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import {
  isAgentFileDirty,
  retainAgentFileDrafts,
  type AgentFilesState,
  type RetainedAgentFileDrafts,
} from "./files.ts";
import {
  resetIdentityDraft,
  type AgentIdentityDraft,
  type AgentIdentityOutcome,
} from "./identity-actions.ts";

type Selection = {
  selectedId: string | null;
  profileId: string | null;
};

export type RetainedIdentitySave = {
  client: GatewayBrowserClient;
  snapshot: ApplicationGatewaySnapshot | null;
  promise: Promise<void>;
};

type RetainedIdentityWork = {
  scope: {
    gateway: ApplicationContext["gateway"];
    connectionRevision: number;
    gatewayUrl: string;
  };
  profileId: string | null;
  identities: Map<string, { profileId: string | null; draft: AgentIdentityDraft }>;
  saves: Map<string, RetainedIdentitySave>;
};

const retainedIdentityWork = new WeakMap<ApplicationContext, RetainedIdentityWork>();

export function createAgentSelectionDrafts(
  host: AgentFilesState & {
    agentsSelectedId: string | null;
    agentFileActive: string | null;
    identityDraft: AgentIdentityDraft;
    identitySaving: boolean;
    identityOutcome: Promise<AgentIdentityOutcome> | null;
  },
  resetSelection: () => void,
) {
  const retainedFiles = new Map<string, RetainedAgentFileDrafts>();
  let lifetime: RetainedIdentityWork | null = null;
  let ownerProfileId: string | null = null;

  function bindContext(context: ApplicationContext): Map<string, RetainedIdentitySave> {
    const gateway = context.gateway;
    const scope = {
      gateway,
      connectionRevision: gateway.connectionRevision ?? 0,
      gatewayUrl: gateway.connection?.gatewayUrl ?? "",
    };
    let next = retainedIdentityWork.get(context);
    if (
      !next ||
      next.scope.gateway !== scope.gateway ||
      next.scope.connectionRevision !== scope.connectionRevision ||
      next.scope.gatewayUrl !== scope.gatewayUrl
    ) {
      next = { scope, profileId: null, identities: new Map(), saves: new Map() };
      retainedIdentityWork.set(context, next);
    }
    if (lifetime && lifetime !== next) {
      resetIdentityDraft(host);
    }
    lifetime = next;
    ownerProfileId = next.profileId;
    return next.saves;
  }

  function retainCurrentIdentity() {
    if (
      lifetime &&
      host.agentsSelectedId &&
      Object.values(host.identityDraft).some((value) => value !== null)
    ) {
      lifetime.identities.set(host.agentsSelectedId, {
        profileId: ownerProfileId,
        draft: host.identityDraft,
      });
    }
  }

  function observeGateway(snapshot: Pick<ApplicationGatewaySnapshot, "phase" | "selfUser">) {
    if (snapshot.phase !== "connected") {
      return;
    }
    const profileId = snapshot.selfUser?.id ?? null;
    if (profileId !== ownerProfileId) {
      lifetime?.identities.clear();
      lifetime?.saves.clear();
      resetIdentityDraft(host);
      ownerProfileId = profileId;
      if (lifetime) {
        lifetime.profileId = profileId;
      }
    }
  }

  function restoreIdentity(selectedId: string | null, profileId: string | null): boolean {
    if (!selectedId) {
      return false;
    }
    const retained = lifetime?.identities.get(selectedId);
    if (!retained) {
      return false;
    }
    if (retained.profileId !== profileId) {
      if (profileId !== null) {
        lifetime?.identities.delete(selectedId);
      }
      return false;
    }
    lifetime?.identities.delete(selectedId);
    host.identityDraft = retained.draft;
    return true;
  }

  function select(selection: Selection): boolean {
    const { selectedId, profileId } = selection;
    if (selectedId === host.agentsSelectedId) {
      return restoreIdentity(selectedId, profileId);
    }
    if (host.agentsSelectedId) {
      const files = retainAgentFileDrafts(host);
      if (files) {
        retainedFiles.set(host.agentsSelectedId, files);
      }
      retainCurrentIdentity();
    }
    host.agentsSelectedId = selectedId;
    resetSelection();
    const restoredIdentity = restoreIdentity(selectedId, profileId);
    const files = selectedId ? retainedFiles.get(selectedId) : undefined;
    if (files && selectedId) {
      retainedFiles.delete(selectedId);
      host.agentFileEditors = files.editors;
      host.agentFileActive = files.active;
      host.agentFileConflict = files.conflict;
    }
    return restoredIdentity;
  }

  function fileDrafts() {
    const current = [host.agentsSelectedId, { editors: host.agentFileEditors }] as const;
    return [current, ...retainedFiles].flatMap(([id, { editors }]) =>
      Object.entries(editors).flatMap(([name, file]): [string, string][] =>
        id && isAgentFileDirty(file) ? [[`${id} / ${name}`, file.draft ?? ""]] : [],
      ),
    );
  }

  function clear() {
    retainedFiles.clear();
    lifetime?.identities.clear();
    lifetime?.saves.clear();
  }
  return { bindContext, retainCurrentIdentity, observeGateway, fileDrafts, select, clear };
}

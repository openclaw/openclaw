import type { ApplicationContext } from "../../app/context-types.ts";
import type { profileDirectory } from "../profile-directory.ts";
import type { SessionPullRequestSnapshotStore } from "../session-pull-requests.ts";
import { readRuntimeConfig } from "./domain-capabilities.ts";
import { createSharedOwnerProjection } from "./shared-owner-projection.ts";

export const sharedRuntimeConfigProjection = createSharedOwnerProjection(readRuntimeConfig);

export const sharedAgentsProjection = createSharedOwnerProjection(
  (agents: ApplicationContext["agents"]) => agents.state,
);

export const sharedAgentIdentityProjection = createSharedOwnerProjection(
  (identities: ApplicationContext["agentIdentity"]) => identities,
);

export const sharedProfileDirectoryProjection = createSharedOwnerProjection(
  (directory: ReturnType<typeof profileDirectory>) => directory,
);

export const sharedPluginsProjection = createSharedOwnerProjection(
  (plugins: ApplicationContext["plugins"]) => plugins,
);

export const sharedSessionsRevision = createSharedOwnerProjection(
  (_sessions: ApplicationContext["sessions"]) => undefined,
);

export const sharedSessionPullRequestsProjection = createSharedOwnerProjection(
  (store: SessionPullRequestSnapshotStore) => store,
);

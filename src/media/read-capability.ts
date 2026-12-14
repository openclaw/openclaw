import path from "node:path";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveEffectiveToolPolicy } from "../agents/agent-tools.policy.js";
import { resolvePathFromInput } from "../agents/path-policy.js";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import {
  isInternalOwnerRequester,
  resolveRequesterConversationToolPolicy,
} from "../agents/requester-tool-policy.js";
import { resolveManagedMediaRoot } from "../agents/sandbox-paths.js";
import { resolveSenderToolPolicy } from "../agents/sender-tool-policy.js";
import { resolveEffectiveToolFsRootExpansionAllowed } from "../agents/tool-fs-policy.js";
import { isToolAllowedByPolicies } from "../agents/tool-policy-match.js";
import { captureAgentWorkspaceOutboundMedia } from "../agents/workspace-access.js";
import { resolveWorkspaceRoot } from "../agents/workspace-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OpenResult } from "../infra/fs-safe.js";
import { isPathInside } from "../infra/path-guards.js";
import { parseSessionDeliveryRoute } from "../routing/session-key.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { resolveConfigDir } from "../utils.js";
import { createBoundedOutboundMediaReadFile, readOutboundMediaFile } from "./bounded-read-file.js";
import {
  resolveOutboundMediaAccessForConfig,
  type OutboundMediaAccess,
  type OutboundMediaReadFile,
} from "./load-options.js";
import { openLocalMediaFile, readLocalMediaFile } from "./local-media-access.js";
import {
  getAgentScopedMediaLocalRoots,
  getAgentScopedMediaLocalRootsForSources,
} from "./local-roots.js";

/** Internal host access; native descriptors are not part of the plugin SDK. */
export type HostOutboundMediaAccess = OutboundMediaAccess & {
  /** A native descriptor, or undefined when a transport reader owns this path. */
  openFile?: (filePath: string, options: { maxBytes: number }) => Promise<OpenResult | undefined>;
};

/** Channel segment of a channel-scoped session key (`agent:<id>:<channel>:<peer>`). */
function sessionKeyChannel(sessionKey: string | undefined): string | undefined {
  const rest = parseAgentSessionKey(sessionKey)?.rest;
  return rest?.split(":")[0]?.trim().toLowerCase() || undefined;
}

type OutboundHostMediaPolicyContext = {
  sessionKey?: string;
  messageProvider?: string;
  requesterOrigin?: RequesterOrigin;
  groupChannel?: string | null;
  groupSpace?: string | null;
  accountId?: string | null;
  requesterSenderId?: string | null;
  requesterSenderName?: string | null;
  requesterSenderUsername?: string | null;
  requesterSenderE164?: string | null;
  /** Owner authority on an internal surface; tools already skip the sender overlay there. */
  senderIsOwner?: boolean;
  /**
   * Surface the caller authenticated the requester on. Session-scoped staging omits the
   * provider, and a main-session key has no channel segment to reconstruct it from.
   */
  requesterSurface?: string;
};

function getManagedMediaLocalRoots(mediaSources?: readonly string[]): readonly string[] {
  const roots = new Set([path.join(resolveConfigDir(), "media", "outbound")]);
  for (const source of mediaSources ?? []) {
    const managedRoot = resolveManagedMediaRoot(source);
    if (managedRoot) {
      roots.add(managedRoot);
    }
  }
  return Array.from(roots);
}

function appendWorkspaceDirToLocalRoots(
  roots: readonly string[],
  workspaceDir?: string,
): readonly string[] {
  if (!workspaceDir) {
    return roots;
  }
  const resolvedWorkspaceDir = path.resolve(workspaceDir);
  if (roots.some((root) => path.resolve(root) === resolvedWorkspaceDir)) {
    return roots;
  }
  return [...roots, resolvedWorkspaceDir];
}

function workspaceOwnsMediaPath(access: OutboundMediaAccess | undefined, filePath: string) {
  return (
    access?.readFile &&
    access.localRoots?.some((root) => isPathInside(path.resolve(root), path.resolve(filePath)))
  );
}

type AgentScopedOutboundMediaAccessParams = {
  cfg: OpenClawConfig;
  agentId?: string;
  mediaSources?: readonly string[];
  workspaceDir?: string;
  sessionWorkspaceDir?: string;
  workspaceOnly?: boolean;
  /** False when local execution paths belong to another host. */
  allowHostWorkspace?: boolean;
  mediaAccess?: OutboundMediaAccess;
  localRoots?: readonly string[];
  /** Workspace-bounded transport reader; sender policy remains owned by this resolver. */
  workspaceMediaAccess?: OutboundMediaAccess;
  mediaReadFile?: OutboundMediaReadFile;
  /** Native reads must also stay in this source's admitted workspace. */
  sourceRoot?: string;
} & OutboundHostMediaPolicyContext;

/** Resolves roots and optional host read capability for outbound media in an agent context. */
export function resolveAgentScopedOutboundMediaAccess(
  params: AgentScopedOutboundMediaAccessParams,
): OutboundMediaAccess {
  return resolveAgentScopedMediaAccess(params, false);
}

/** Adds a bounded native opener for host-owned media staging. */
export function resolveAgentScopedHostOutboundMediaAccess(
  params: AgentScopedOutboundMediaAccessParams,
): HostOutboundMediaAccess {
  return resolveAgentScopedMediaAccess(params, true);
}

function resolveAgentScopedMediaAccess(
  params: AgentScopedOutboundMediaAccessParams,
  includeHostOpener: boolean,
): HostOutboundMediaAccess {
  if (params.allowHostWorkspace === false) {
    return {
      ...resolveOutboundMediaAccessForConfig(params.cfg),
      localRoots: getManagedMediaLocalRoots(params.mediaSources),
    };
  }
  if (params.mediaAccess) {
    return {
      ...resolveOutboundMediaAccessForConfig(params.cfg),
      ...params.mediaAccess,
      localRoots: Array.from(
        new Set([
          ...(params.mediaAccess.localRoots ?? []),
          ...getManagedMediaLocalRoots(params.mediaSources),
        ]),
      ),
    };
  }
  const resolvedWorkspaceDir =
    params.workspaceDir ??
    params.workspaceMediaAccess?.workspaceDir ??
    (params.agentId ? resolveAgentWorkspaceDir(params.cfg, params.agentId) : undefined);
  const requesterPolicyParams = {
    config: params.cfg,
    agentId: params.agentId,
    requesterOrigin: params.requesterOrigin,
    sessionKey: params.sessionKey,
    messageProvider: params.messageProvider,
    accountId: params.accountId,
    groupChannel: params.groupChannel,
    groupSpace: params.groupSpace,
    senderId: params.requesterSenderId,
    senderName: params.requesterSenderName,
    senderUsername: params.requesterSenderUsername,
    senderE164: params.requesterSenderE164,
  };
  const requester = params.requesterOrigin ?? requesterPolicyParams;
  const senderPolicy = resolveSenderToolPolicy({
    config: params.cfg,
    agentId: params.agentId,
    sessionKey: requester.sessionKey,
    messageProvider: requester.messageProvider ?? undefined,
    senderId: requester.senderId,
    senderName: requester.senderName,
    senderUsername: requester.senderUsername,
    senderE164: requester.senderE164,
  });
  const { globalPolicy, agentPolicy } = resolveEffectiveToolPolicy({
    config: params.cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
  });
  // Denied readers must lose workspace roots as well as callbacks: loaders can
  // otherwise fall back to native reads from those roots.
  // An owner turn on an internal surface already skips the sender overlay for tools
  // (senderPolicyMode "never"); its reply media must read under the same authority.
  // Prefer the surface the caller authenticated. Session-scoped staging omits the
  // provider, so fall back to the route the sender policy resolver prefers.
  const requesterProvider =
    params.requesterSurface ??
    parseSessionDeliveryRoute(requester.sessionKey)?.channel ??
    requester.messageProvider ??
    sessionKeyChannel(requester.sessionKey);
  const senderOverlayApplies = !isInternalOwnerRequester({
    messageProvider: requesterProvider,
    senderIsOwner: params.senderIsOwner,
  });
  const groupPolicy = resolveRequesterConversationToolPolicy({
    ...requesterPolicyParams,
    // The owner turn's tools resolve conversation policy with the same sender mode:
    // skip the room's toolsBySender overlay while its ordinary tools policy still
    // applies. Dropping only the standalone sender policy cannot undo a deny that
    // already entered the group policy.
    senderPolicyMode: senderOverlayApplies ? "always" : "never",
  });
  const mediaReadAllowed = isToolAllowedByPolicies("read", [
    globalPolicy,
    agentPolicy,
    groupPolicy,
    ...(senderOverlayApplies ? [senderPolicy] : []),
  ]);
  const registeredMedia = resolvedWorkspaceDir
    ? captureAgentWorkspaceOutboundMedia(resolvedWorkspaceDir)
    : undefined;
  const managedLocalRoots = getManagedMediaLocalRoots(params.mediaSources);
  const configuredHostLocalRoots =
    params.localRoots ??
    (registeredMedia
      ? getAgentScopedMediaLocalRoots(params.cfg, params.agentId, params.sessionWorkspaceDir)
      : getAgentScopedMediaLocalRootsForSources({
          cfg: params.cfg,
          agentId: params.agentId,
          mediaSources: params.mediaSources,
          sessionWorkspaceDir: params.sessionWorkspaceDir,
          workspaceOnly: params.workspaceOnly,
        }));
  // The remote reader intercepts these namespaces. Native host reads also exclude
  // their opened real paths, so granted ancestor roots can still serve sibling files.
  const registeredRoots =
    registeredMedia && resolvedWorkspaceDir
      ? [path.resolve(resolvedWorkspaceDir), ...registeredMedia.localRoots]
      : [];
  const hostLocalRoots = registeredMedia
    ? configuredHostLocalRoots.filter(
        (root) => !registeredRoots.some((remoteRoot) => isPathInside(remoteRoot, root)),
      )
    : configuredHostLocalRoots;
  const workspaceLocalRoots = [
    ...(params.workspaceMediaAccess?.localRoots ?? []),
    ...(registeredMedia?.localRoots ?? []),
  ];
  const baseLocalRoots = mediaReadAllowed
    ? workspaceLocalRoots.length > 0
      ? Array.from(
          new Set([...hostLocalRoots, ...workspaceLocalRoots].map((root) => path.resolve(root))),
        )
      : hostLocalRoots
    : managedLocalRoots;
  const localRoots =
    mediaReadAllowed && !registeredMedia
      ? appendWorkspaceDirToLocalRoots(baseLocalRoots, resolvedWorkspaceDir)
      : baseLocalRoots;
  let hostReadFile = params.mediaReadFile;
  if (!hostReadFile && mediaReadAllowed && resolveEffectiveToolFsRootExpansionAllowed(params)) {
    const workspaceRoot = resolveWorkspaceRoot(resolvedWorkspaceDir);
    hostReadFile = createBoundedOutboundMediaReadFile(async (filePath, options) => {
      const resolvedPath = resolvePathFromInput(filePath, workspaceRoot);
      return await readLocalMediaFile(resolvedPath, localRoots, {
        maxBytes: options?.maxBytes ?? Number.MAX_SAFE_INTEGER,
        excludedRoots: registeredRoots,
        sourceRoot: params.sourceRoot,
      });
    });
  }
  const createWorkspaceAwareMediaReadFile = (
    workspaceMediaAccess: OutboundMediaAccess | undefined,
    fallbackReadFile: OutboundMediaReadFile | undefined,
  ): OutboundMediaReadFile | undefined => {
    const workspaceReadFile = workspaceMediaAccess?.readFile;
    const readRoots = workspaceMediaAccess?.localRoots ?? [];
    if (!workspaceReadFile || readRoots.length === 0) {
      return fallbackReadFile;
    }
    return createBoundedOutboundMediaReadFile(async (filePath, options) => {
      const selectedReadFile = workspaceOwnsMediaPath(workspaceMediaAccess, filePath)
        ? workspaceReadFile
        : fallbackReadFile;
      const maxBytes = options?.maxBytes ?? Number.MAX_SAFE_INTEGER;
      if (selectedReadFile) {
        return await readOutboundMediaFile(selectedReadFile, filePath, { maxBytes });
      }
      return await readLocalMediaFile(filePath, localRoots, {
        maxBytes,
        excludedRoots: registeredRoots,
        sourceRoot: params.sourceRoot,
      });
    });
  };
  const registeredReadFile =
    mediaReadAllowed && registeredMedia
      ? createWorkspaceAwareMediaReadFile(
          {
            localRoots: registeredRoots,
            readFile: createBoundedOutboundMediaReadFile((filePath, options) =>
              registeredMedia.readFile(filePath, options?.maxBytes ?? Number.MAX_SAFE_INTEGER),
            ),
          },
          hostReadFile,
        )
      : hostReadFile;
  // An explicit sandbox capability owns its declared roots for this turn, even
  // when an rw sandbox uses the same host path as the registered agent workspace.
  const readFile = mediaReadAllowed
    ? createWorkspaceAwareMediaReadFile(params.workspaceMediaAccess, registeredReadFile)
    : undefined;
  const mediaAccess: OutboundMediaAccess = {
    ...resolveOutboundMediaAccessForConfig(params.cfg),
    ...(localRoots.length ? { localRoots } : {}),
    ...(readFile ? { readFile } : {}),
    ...(resolvedWorkspaceDir ? { workspaceDir: resolvedWorkspaceDir } : {}),
  };
  if (!includeHostOpener) {
    return mediaAccess;
  }
  const openFile: HostOutboundMediaAccess["openFile"] = async (filePath, options) => {
    // Paths owned by a transport or caller reader stay on that buffered reader: a native
    // copy must never read a stale local mirror of a sandbox or remotely owned workspace.
    if (
      (mediaReadAllowed &&
        (workspaceOwnsMediaPath(params.workspaceMediaAccess, filePath) || params.mediaReadFile)) ||
      (registeredMedia &&
        registeredRoots.some((root) => isPathInside(root, path.resolve(filePath))))
    ) {
      return undefined;
    }
    return await openLocalMediaFile(filePath, localRoots, {
      ...options,
      excludedRoots: registeredRoots,
      sourceRoot: params.sourceRoot,
    });
  };
  return { ...mediaAccess, openFile };
}

import { toUSVString } from "node:util";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { ChatAccountSelection } from "../../../packages/gateway-protocol/src/schema/users.js";
import { resolveAuthProfileDisplayName } from "../../agents/auth-profiles/identity.js";
import { CLAUDE_CLI_PROFILE_ID } from "../../agents/auth-profiles/profile-ids.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveAgentHarnessPolicy } from "../../agents/harness/policy.js";
import { PreparedModelRuntimePublicationSupersededError } from "../../agents/prepared-model-runtime.errors.js";
import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { resolveSessionRuntimeOverrideForProvider } from "../../agents/session-runtime-compat.js";
import { resolveSessionAuthProfileOverrideSource } from "../../config/sessions/auth-profile-override-provenance.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveUsageProviderId } from "../../infra/provider-usage.shared.js";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { captureOpenClawStateReadContext } from "../../state/openclaw-state-worker-context.js";
import {
  isUserModelAuthProfileId,
  parseUserModelAuthProfileId,
} from "../../state/user-model-account-id.js";
import { readUserModelAccountSelectionAsync } from "../../state/user-model-account-operations.js";
import type { UserModelAccount } from "../../state/user-model-accounts.js";
import {
  captureUserProfileAuthorityRead,
  captureUserProfileModelAccountLinksAuthority,
  readUserProfileVersion,
} from "../../state/user-profile-events.js";
import { resolveClaudeCliStatusAuth } from "../../status/status-model-auth.js";
import type { ChatMetadataSessionEntry } from "./chat-metadata-contract.js";

type ChatAccountSelectionAgent = {
  agentId: string;
  agentDir: string;
  metadataSnapshot?: PluginMetadataSnapshot;
};

const CLAUDE_LOGIN_ENV_KEYS = new Set(["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]);

async function usesNativeClaudeLogin(params: {
  cfg: OpenClawConfig;
  authStore: AuthProfileStore;
  sessionEntry?: ChatMetadataSessionEntry;
  agent: ChatAccountSelectionAgent;
}): Promise<boolean> {
  const { cfg, sessionEntry, agent } = params;
  if (sessionEntry?.execHost === "node" || process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR?.trim()) {
    return false;
  }
  const ref = resolveSessionModelRef(cfg, sessionEntry, agent.agentId);
  if (!ref || resolveUsageProviderId(ref.provider) !== "anthropic") {
    return false;
  }
  const runtime =
    resolveSessionRuntimeOverrideForProvider({
      provider: ref.provider,
      entry: sessionEntry,
      cfg,
    }) ??
    resolveAgentHarnessPolicy({
      provider: ref.provider,
      modelId: ref.model,
      config: cfg,
      agentId: agent.agentId,
    }).runtime;
  if (normalizeOptionalLowercaseString(runtime) !== "claude-cli") {
    return false;
  }
  const savedClaudeAccount = Object.entries(params.authStore.profiles).some(
    ([profileId, profile]) =>
      profileId !== CLAUDE_CLI_PROFILE_ID &&
      resolveUsageProviderId(profile.provider) === "anthropic",
  );
  const skillSelectsClaudeLogin = Object.values(cfg.skills?.entries ?? {}).some((skill) =>
    Object.entries(skill?.env ?? {}).some(
      ([key, value]) => Boolean(value) && CLAUDE_LOGIN_ENV_KEYS.has(key.trim()),
    ),
  );
  if (savedClaudeAccount || skillSelectsClaudeLogin) {
    return false;
  }
  const auth = await resolveClaudeCliStatusAuth(
    {
      cfg,
      agentId: agent.agentId,
      agentDir: agent.agentDir,
      sessionEntry,
      metadataSnapshot: agent.metadataSnapshot,
      authStore: params.authStore,
    },
    ref.provider,
    ref.model,
  );
  return auth.authProfileId === CLAUDE_CLI_PROFILE_ID;
}

export async function prepareChatAccountSelection(params: {
  cfg?: OpenClawConfig;
  authStore: AuthProfileStore;
  sessionEntry?: ChatMetadataSessionEntry;
  requesterProfileId?: string;
  agent?: ChatAccountSelectionAgent;
}): Promise<() => ChatAccountSelection> {
  const requesterProfileId = params.requesterProfileId;
  const authProfileId = params.sessionEntry?.authProfileOverride?.trim();
  const nativeClaudeLogin =
    !authProfileId && params.cfg && params.agent
      ? await usesNativeClaudeLogin({
          cfg: params.cfg,
          authStore: params.authStore,
          sessionEntry: params.sessionEntry,
          agent: params.agent,
        })
      : false;
  let personal: UserModelAccount | undefined;
  let ownerDisplayName: string | null | undefined;
  let isCurrent: (() => boolean) | undefined;
  if (authProfileId && isUserModelAuthProfileId(authProfileId)) {
    const { admission } = captureOpenClawStateReadContext();
    const linksCurrent = requesterProfileId
      ? captureUserProfileModelAccountLinksAuthority(admission, requesterProfileId)
      : undefined;
    const authority = await captureUserProfileAuthorityRead(admission);
    const displayVersion = readUserProfileVersion();
    const selection = await readUserModelAccountSelectionAsync(
      { profileId: requesterProfileId, authProfileId },
      { path: admission.databasePath },
    );
    personal = selection?.personal;
    ownerDisplayName = selection?.owner?.displayName;
    const locator = parseUserModelAuthProfileId(authProfileId);
    const identityCurrent = authority.bind(
      [requesterProfileId, locator?.ownerProfileId, selection?.owner?.profileId].filter(
        (id): id is string => id !== undefined,
      ),
    );
    isCurrent = () => {
      if (admission.identity.key.startsWith("file:")) {
        assertExistingDatabaseIdentity(
          admission.databasePath,
          admission.identity.key,
          admission.identity.birthtime,
        );
      }
      return (
        Boolean(identityCurrent?.()) &&
        linksCurrent?.() !== false &&
        readUserProfileVersion() === displayVersion
      );
    };
  }
  return () => {
    if (
      isCurrent?.() === false ||
      params.sessionEntry?.authProfileOverride?.trim() !== authProfileId
    ) {
      throw new PreparedModelRuntimePublicationSupersededError(
        "Personal account changed while preparing its metadata. Retry the request.",
      );
    }
    return resolveChatAccountSelection({
      ...params,
      personal,
      ownerDisplayName,
      nativeClaudeLogin,
    });
  };
}

export function resolveChatAccountSelection(params: {
  cfg?: OpenClawConfig;
  authStore: AuthProfileStore;
  sessionEntry?: ChatMetadataSessionEntry;
  personal?: UserModelAccount;
  ownerDisplayName?: string | null;
  nativeClaudeLogin?: boolean;
}): ChatAccountSelection {
  const authProfileId = params.sessionEntry?.authProfileOverride?.trim();
  if (!authProfileId) {
    return params.nativeClaudeLogin
      ? { kind: "native", label: "Claude Code sign-in", authProfileId: CLAUDE_CLI_PROFILE_ID }
      : { kind: "automatic", label: "Automatic account selection" };
  }
  const source = resolveSessionAuthProfileOverrideSource(params.sessionEntry);
  if (!isUserModelAuthProfileId(authProfileId)) {
    const name = resolveAuthProfileDisplayName({
      cfg: params.cfg,
      store: params.authStore,
      profileId: authProfileId,
    });
    return {
      kind: "shared",
      authProfileId,
      label: truncateUtf16Safe(toUSVString(name || authProfileId), 256),
      source,
    };
  }
  const personal = params.personal;
  if (personal) {
    return { kind: "personal", authProfileId, label: personal.label, source };
  }
  const rawDisplayName = params.ownerDisplayName?.trim();
  const displayName = rawDisplayName ? toUSVString(rawDisplayName) : undefined;
  return {
    kind: "personal",
    label: displayName ? truncateUtf16Safe(`${displayName}'s account`, 256) : "Personal account",
    source,
  };
}

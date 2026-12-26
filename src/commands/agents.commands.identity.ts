import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  listAgentIds,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import {
  type AgentIdentityFile,
  loadAgentIdentityFromFile,
  loadAgentIdentityFromWorkspaceAsync,
} from "../agents/identity-file.js";
import { DEFAULT_IDENTITY_FILENAME } from "../agents/workspace.js";
import { formatCliCommand, formatRecoveryCommand } from "../cli/command-format.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { replaceConfigFile } from "../config/config.js";
import { applyImplicitAgentRosterDefaults } from "../config/implicit-agent-roster.js";
import { logConfigUpdated } from "../config/logging.js";
import type { IdentityConfig } from "../config/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { expandHomePrefix, resolveFilesystemPath } from "../infra/home-dir.js";
import { normalizeAgentId, normalizeAgentIdSelectorStrict } from "../routing/session-key.js";
import { defaultRuntime as runtime, writeRuntimeJson } from "../runtime.js";
import { shortenHomePath } from "../utils.js";
import { applyAgentConfig, listAgentEntries } from "./agents.config.js";
import { requireValidConfigForWrite } from "./config-validation.js";

const normalizeWorkspacePath = (input: string) => resolveFilesystemPath(expandHomePrefix(input));

export async function agentsSetIdentityCommand(opts: {
  agent?: string;
  workspace?: string;
  identityFile?: string;
  name?: string;
  emoji?: string;
  theme?: string;
  avatar?: string;
  fromIdentity?: boolean;
  json?: boolean;
}) {
  const writeSnapshot = await requireValidConfigForWrite(runtime);
  if (!writeSnapshot) {
    return;
  }
  const cfg = applyImplicitAgentRosterDefaults(
    writeSnapshot.snapshot.sourceConfig,
  ) as OpenClawConfig;

  const nameRaw = normalizeOptionalString(opts.name);
  const emojiRaw = normalizeOptionalString(opts.emoji);
  const themeRaw = normalizeOptionalString(opts.theme);
  const avatarRaw = normalizeOptionalString(opts.avatar);
  const hasExplicitIdentity = Boolean(nameRaw || emojiRaw || themeRaw || avatarRaw);

  const identityFileRaw = readNonBlankString(opts.identityFile);
  const workspaceRaw = readNonBlankString(opts.workspace);
  if (opts.identityFile !== undefined && !identityFileRaw) {
    throwExpectedCliError("--identity-file must not be blank");
  }
  if (opts.workspace !== undefined && !workspaceRaw) {
    throwExpectedCliError("--workspace must not be blank");
  }
  const wantsIdentityFile = Boolean(opts.fromIdentity || identityFileRaw || !hasExplicitIdentity);
  const normalizedAgent =
    opts.agent === undefined ? null : normalizeAgentIdSelectorStrict(opts.agent);
  if (normalizedAgent && !normalizedAgent.ok) {
    throwExpectedCliError(
      `Agent "${opts.agent}" not found. Create it with \`${formatRecoveryCommand("openclaw agents add")}\`.`,
    );
  }
  let agentId = normalizedAgent?.value;

  let identityFilePath: string | undefined;
  let workspaceDir: string | undefined;
  let workspaceLocatorDir: string | undefined;

  if (workspaceRaw) {
    workspaceLocatorDir = normalizeWorkspacePath(workspaceRaw);
  }
  if (identityFileRaw) {
    identityFilePath = normalizeWorkspacePath(identityFileRaw);
    workspaceDir = path.dirname(identityFilePath);
  } else if (workspaceLocatorDir) {
    workspaceDir = workspaceLocatorDir;
  } else if (agentId && wantsIdentityFile) {
    workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  } else if (wantsIdentityFile || !agentId) {
    workspaceDir = path.resolve(process.cwd());
  }

  if (!agentId) {
    // --workspace selects the target agent when supplied; the identity file's
    // parent only locates the source data, never the roster match.
    const resolvedWorkspace = expectDefined(workspaceLocatorDir ?? workspaceDir, "agent workspace");
    const list = listAgentEntries(cfg);
    const ids =
      list.length > 0
        ? list.map((entry) => normalizeAgentId(entry.id))
        : [resolveDefaultAgentId(cfg)];
    const normalizedTarget = normalizeWorkspacePath(resolvedWorkspace);
    const matches = ids.filter(
      (id) => normalizeWorkspacePath(resolveAgentWorkspaceDir(cfg, id)) === normalizedTarget,
    );
    if (matches.length === 0) {
      throwExpectedCliError(
        `No agent workspace matches ${shortenHomePath(resolvedWorkspace)}. Pass --agent to target a specific agent.`,
      );
    }
    if (matches.length > 1) {
      throwExpectedCliError(
        `Multiple agents match ${shortenHomePath(resolvedWorkspace)}: ${matches.join(", ")}. Pass --agent to choose one.`,
      );
    }
    agentId = matches[0];
  }

  const resolvedAgentId = expectDefined(agentId, "agent id");
  const resolvedAgentIds = listAgentIds(cfg).map((id) => normalizeAgentId(id));
  if (!resolvedAgentIds.includes(resolvedAgentId)) {
    throwExpectedCliError(
      `Agent "${resolvedAgentId}" not found. Create it with \`${formatRecoveryCommand("openclaw agents add")}\`.`,
    );
  }
  let identityFromFile: AgentIdentityFile | null = null;
  if (wantsIdentityFile) {
    if (identityFilePath) {
      try {
        identityFromFile = await loadAgentIdentityFromFile(identityFilePath);
      } catch (error) {
        throwExpectedCliError(formatErrorMessage(error));
      }
    } else if (workspaceDir) {
      identityFromFile = await loadAgentIdentityFromWorkspaceAsync(workspaceDir);
    }
    if (!identityFromFile) {
      const targetPath =
        identityFilePath ??
        (workspaceDir ? path.join(workspaceDir, DEFAULT_IDENTITY_FILENAME) : "IDENTITY.md");
      throwExpectedCliError(`No identity data found in ${shortenHomePath(targetPath)}.`);
    }
  }

  const fileTheme = identityFromFile?.theme ?? identityFromFile?.creature ?? identityFromFile?.vibe;
  const incomingIdentity: IdentityConfig = {
    ...(nameRaw || identityFromFile?.name ? { name: nameRaw ?? identityFromFile?.name } : {}),
    ...(emojiRaw || identityFromFile?.emoji ? { emoji: emojiRaw ?? identityFromFile?.emoji } : {}),
    ...(themeRaw || fileTheme ? { theme: themeRaw ?? fileTheme } : {}),
    ...(avatarRaw || identityFromFile?.avatar
      ? { avatar: avatarRaw ?? identityFromFile?.avatar }
      : {}),
  };

  const nextConfig = applyAgentConfig(cfg, {
    agentId: resolvedAgentId,
    identity: incomingIdentity,
  });
  const unchanged = isDeepStrictEqual(nextConfig, writeSnapshot.snapshot.sourceConfig);
  const committed = unchanged
    ? { nextConfig }
    : await replaceConfigFile({
        ...writeSnapshot,
        sourceConfig: nextConfig,
        writeOptions: { ...writeSnapshot.writeOptions, allowConfigSizeDrop: true },
      });

  const committedEntry = expectDefined(
    listAgentEntries(committed.nextConfig).find(
      (entry) => normalizeAgentId(entry.id) === resolvedAgentId,
    ),
    "committed agent config",
  );
  const committedIdentity = expectDefined(committedEntry.identity, "committed agent identity");
  const storedWorkspaceDir = resolveAgentWorkspaceDir(committed.nextConfig, resolvedAgentId);
  const identitySourceDir = identityFromFile ? workspaceDir : undefined;
  const locatorDiffers =
    workspaceLocatorDir !== undefined &&
    normalizeWorkspacePath(workspaceLocatorDir) !== normalizeWorkspacePath(storedWorkspaceDir);
  const identitySourceDiffers =
    identitySourceDir !== undefined &&
    normalizeWorkspacePath(identitySourceDir) !== normalizeWorkspacePath(storedWorkspaceDir);

  if (opts.json) {
    writeRuntimeJson(runtime, {
      agentId: resolvedAgentId,
      identity: committedIdentity,
      workspace: workspaceDir ?? null,
      storedWorkspace: storedWorkspaceDir,
      identityFile: identityFilePath ?? null,
    });
    return;
  }

  if (!unchanged) {
    logConfigUpdated(runtime);
  }
  runtime.log(`Agent: ${sanitizeTerminalText(resolvedAgentId)}`);
  for (const [field, label] of [
    ["name", "Name"],
    ["theme", "Theme"],
    ["emoji", "Emoji"],
    ["avatar", "Avatar"],
  ] as const) {
    const value = committedIdentity[field];
    if (value) {
      runtime.log(`${label}: ${sanitizeTerminalText(value)}`);
    }
  }
  runtime.log(`Workspace: ${sanitizeTerminalText(shortenHomePath(storedWorkspaceDir))}`);
  if (locatorDiffers && workspaceLocatorDir) {
    runtime.log(`Workspace locator: ${sanitizeTerminalText(shortenHomePath(workspaceLocatorDir))}`);
    runtime.log(
      `Stored workspace unchanged. Relocate with ${formatCliCommand(`openclaw config set agents.entries.${resolvedAgentId}.workspace ${quoteCliArg(workspaceLocatorDir)}`)}.`,
    );
  } else if (identitySourceDiffers && identitySourceDir) {
    runtime.log(`Identity source: ${sanitizeTerminalText(shortenHomePath(identitySourceDir))}`);
  }
}

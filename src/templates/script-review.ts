import { resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { getAgentWorkspaceAccess } from "../agents/workspace-access.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { sessionEntryCommitGuardOptions } from "../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { root } from "../infra/fs-safe.js";
import { digestTemplateBytes, digestTemplateValue } from "./digest.js";
import {
  type TemplateSourceIdentity,
  TEMPLATE_SCRIPTS,
  templateSourceDirectory,
} from "./manifest-contract.js";
import { MAX_MANAGED_FILE_BYTES } from "./source-limits.js";

function scriptScope(config: OpenClawConfig, agentId: string) {
  return {
    agentId,
    sessionKey: resolveAgentMainSessionKey({ cfg: config, agentId }),
    storePath: resolveSessionStorePathCore(config.session?.store, { agentId }),
  };
}

export async function rememberTemplateScripts(
  config: OpenClawConfig,
  agentId: string,
  workspace: string,
  source: TemplateSourceIdentity,
  assertCurrent: () => void,
) {
  const files = source.scripts;
  if (!files) {
    return;
  }
  await patchSessionEntryCore(
    scriptScope(config, agentId),
    (entry) => {
      if (!entry) {
        throw new Error("This agent no longer has a conversation.");
      }
      return { templateScripts: { workspace, integrity: source.integrity, files } };
    },
    {
      preserveActivity: true,
      requireWriteSuccess: true,
      ...sessionEntryCommitGuardOptions(assertCurrent),
    },
  );
}

export async function readTemplateScripts(
  config: OpenClawConfig,
  agentId: string,
  workspace: string,
) {
  const entry = await readSessionEntryReadOnlyInWorker(scriptScope(config, agentId));
  const receipt = entry?.templateScripts;
  return receipt?.workspace === workspace ? { ...receipt, sessionId: entry?.sessionId } : undefined;
}

export async function reviewTemplateScript(
  config: OpenClawConfig,
  agentId: string,
  path: string,
  enable?: { reviewToken: string; assertCurrent: () => void },
) {
  const workspace = resolveAgentWorkspaceDir(config, agentId);
  const receipt = await readTemplateScripts(config, agentId, workspace);
  const file = receipt?.files.find((f) => f.path === path);
  if (
    !receipt ||
    !file ||
    !/^sha256:[a-f0-9]{64}$/.test(receipt.integrity) ||
    getAgentWorkspaceAccess(workspace)
  ) {
    throw new Error("This script is unavailable.");
  }
  const options = {
    mutationSymlinks: "reject",
    symlinks: "reject",
    hardlinks: "reject",
    maxBytes: MAX_MANAGED_FILE_BYTES,
  } as const;
  const source = await root(resolveStateDir(), options);
  const { buffer } = await source.read(
    `${templateSourceDirectory(receipt.integrity.slice(7), true)}/${TEMPLATE_SCRIPTS}/${path}`,
  );
  if (digestTemplateBytes(buffer) !== file.digest || buffer.includes(0)) {
    throw new Error("This script changed.");
  }
  const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  const target = await root(workspace, options);
  const reviewToken = digestTemplateValue([
    agentId,
    receipt.sessionId,
    workspace,
    receipt.integrity,
    file,
  ]);
  if (await target.exists(path)) {
    const existing = await target.read(path);
    if (digestTemplateBytes(existing.buffer) !== file.digest) {
      throw new Error("A different file already exists.");
    }
    return { enabled: true, content };
  }
  if (!enable) {
    return { enabled: false, content, reviewToken };
  }
  if (enable.reviewToken !== reviewToken) {
    throw new Error("Review this script again.");
  }
  await target.write(path, buffer, {
    mkdir: true,
    overwrite: false,
    mode: 0o700,
    assertBeforeMutation: enable.assertCurrent,
  });
  return { enabled: true };
}

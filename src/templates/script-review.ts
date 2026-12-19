import { isUtf8 } from "node:buffer";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { getAgentWorkspaceAccess } from "../agents/workspace-access.js";
import { resolveStateDir } from "../config/paths.js";
import { createSessionWorkerExecutionSource } from "../config/sessions/session-worker-execution-source.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { root } from "../infra/fs-safe.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../state/openclaw-agent-write-admission.js";
import { readTemplateMainSession } from "./add-checkpoint.js";
import { snapshotTemplateDependencyDirectory } from "./dependency-directory.js";
import { digestTemplateBytes, digestTemplateValue } from "./digest.js";
import { TEMPLATE_SCRIPTS, templateSourceDirectory } from "./manifest-contract.js";
import { occupiedTemplatePath } from "./path-containment.js";
import type { TemplateScriptReceipt } from "./script-review.kernel.js";
import { MAX_MANAGED_FILE_BYTES } from "./source-limits.js";

export async function rememberTemplateScripts(
  agentId: string,
  workspace: string,
  receipt: TemplateScriptReceipt,
  assertCurrent: () => void,
) {
  const options = { agentId };
  const source = createSessionWorkerExecutionSource(
    assertCurrent,
    "The agent changed during setup.",
  );
  const execution = await captureOpenClawAgentDatabaseExecutionAsync(options, {}, "inherit");
  try {
    await runOpenClawAgentWorkerWrite(options, async () => {
      await execution.prepare(source);
      const saved = await execution.runExisting(source, (worker) =>
        worker.execute({
          type: "templateScripts.save",
          input: { workspace, receipt },
        }),
      );
      if (!saved) {
        throw new Error("Couldn’t save the agent’s optional scripts.");
      }
    });
  } finally {
    await execution.release();
  }
}

export async function readTemplateScripts(
  config: OpenClawConfig,
  agentId: string,
  workspace: string,
) {
  const execution = await captureOpenClawAgentDatabaseExecutionAsync({ agentId });
  try {
    const source = createSessionWorkerExecutionSource(
      () => execution.assertCurrent(),
      "The agent changed while reading scripts.",
    );
    const receipt = await execution.runExisting(source, (worker) =>
      worker.execute({
        type: "templateScripts.read",
        input: workspace,
      }),
    );
    if (!receipt) {
      return undefined;
    }
    const session = await readTemplateMainSession(config, agentId, () => execution.assertCurrent());
    if (session?.initializationPending || session?.templateSetup?.dependenciesPending) {
      return undefined;
    }
    const optionalScripts = new Map(receipt.files.map(({ path, digest }) => [path, digest]));
    const installed = new Map<string, string | undefined>();
    const files = [];
    for (const file of receipt.files) {
      const { skill } = file;
      if (skill) {
        if (!installed.has(skill.path)) {
          const snapshot = await snapshotTemplateDependencyDirectory({
            rootDir: workspace,
            path: skill.path,
            optionalScripts,
          }).catch(() => undefined);
          installed.set(skill.path, snapshot?.digest);
        }
        if (installed.get(skill.path) !== skill.digest) {
          continue;
        }
      }
      files.push(file);
    }
    return { ...receipt, files };
  } finally {
    await execution.release();
  }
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
  if (!receipt || !file || getAgentWorkspaceAccess(workspace)) {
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
    `${templateSourceDirectory(receipt.integrity.slice(7), true)}/${TEMPLATE_SCRIPTS}/${file.sourcePath ?? path}`,
  );
  if (digestTemplateBytes(buffer) !== file.digest) {
    throw new Error("This script changed.");
  }
  if (!isUtf8(buffer) || buffer.includes(0)) {
    return { unavailable: true };
  }
  const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  const target = await root(workspace, options);
  const reviewToken = digestTemplateValue([agentId, workspace, receipt.integrity, file]);
  const occupied = await occupiedTemplatePath(target, path);
  if (occupied) {
    if (occupied !== path) {
      return { conflict: true, blockingPath: occupied };
    }
    const stat = await target.stat(path);
    if (!stat.isFile || stat.size !== buffer.byteLength) {
      return { conflict: true };
    }
    const existing = await target.read(path);
    if (digestTemplateBytes(existing.buffer) !== file.digest) {
      return { conflict: true };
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

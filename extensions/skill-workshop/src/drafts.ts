import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { root } from "openclaw/plugin-sdk/file-access-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import {
  listSkillCopyFiles,
  MAX_SKILL_SUPPORT_FILE_BYTES,
  readSkillCopyFile,
  readSkillFile,
  SKILL_FILE,
  splitSkillFrontmatter,
} from "openclaw/plugin-sdk/skill-authoring-runtime";
import {
  pathExists,
  removePathWithinRoot,
  type WorkshopChange,
} from "openclaw/plugin-sdk/skill-workshop-host-runtime";
import { resolveSkillWorkshopConfig } from "./config.js";
import {
  enforceWorkshopSkillMarkdownBytes,
  EXISTING_SKILL_NAME_PATTERN,
  NEW_SKILL_NAME_PATTERN,
  normalizeWorkshopFilePath,
  resolveSkillPaths,
  validateWorkshopSkillFile,
  WorkshopWriteError,
  publishSkillOverlay,
  type WorkshopMutationContext,
} from "./library.js";
import { prepareSkillMutation } from "./skill-mutation.js";
import { ignoreMissingPath } from "./skill-versions.js";
import {
  resolveWorkshopDraftsDir,
  resolveWorkshopSkillsDir,
  WORKSHOP_DRAFTS_DIR,
} from "./skills-root.js";

const REASON_FILE = ".reason";
const MARKDOWN_BUDGET_FILE = ".markdown-budget";
const DRAFT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{5,120}$/u;
const MAX_DRAFTS = 50;
const draftMutations = new KeyedAsyncQueue();

export type WorkshopDraft = {
  id: string;
  skillName: string;
  description: string;
  reason?: string;
  createdAtMs: number;
  files: string[];
  enforceMarkdownBudget?: boolean;
};

function resolveDraftDir(config: OpenClawConfig, agentId: string, id: string): string {
  if (!DRAFT_ID_PATTERN.test(id)) {
    throw new WorkshopWriteError(`Invalid draft id "${id}". Call action=list to see drafts.`);
  }
  return path.join(resolveWorkshopDraftsDir(config, agentId), id);
}

async function readDraft(
  config: OpenClawConfig,
  agentId: string,
  draftsDir: string,
  id: string,
): Promise<WorkshopDraft | undefined> {
  const draftDir = path.join(draftsDir, id);
  const copy = { config, agentId, copyDir: `${WORKSHOP_DRAFTS_DIR}/${id}` };
  const content = await readSkillCopyFile({ ...copy, filePath: SKILL_FILE }).catch(() => null);
  if (content === null) {
    return undefined;
  }
  const { frontmatter } = splitSkillFrontmatter(content);
  const reason = (
    await fs.readFile(path.join(draftDir, REASON_FILE), "utf8").catch(() => "")
  ).trim();
  const enforceMarkdownBudget = await pathExists(path.join(draftDir, MARKDOWN_BUDGET_FILE));
  const { files, updatedAtMs } = await listSkillCopyFiles(copy);
  return {
    id,
    skillName: frontmatter.name?.trim() || id,
    description: frontmatter.description?.trim() ?? "",
    ...(reason ? { reason } : {}),
    createdAtMs: updatedAtMs,
    files,
    ...(enforceMarkdownBudget ? { enforceMarkdownBudget: true } : {}),
  };
}

export async function listWorkshopDrafts(
  config: OpenClawConfig,
  agentId: string,
): Promise<WorkshopDraft[]> {
  const draftsDir = resolveWorkshopDraftsDir(config, agentId);
  const entries = await fs
    .readdir(draftsDir, { withFileTypes: true })
    .catch((error: unknown) => ignoreMissingPath(error) ?? []);
  const drafts: WorkshopDraft[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && DRAFT_ID_PATTERN.test(entry.name)) {
      const draft = await readDraft(config, agentId, draftsDir, entry.name);
      if (draft) {
        drafts.push(draft);
      }
    }
  }
  return drafts.toSorted((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
}

export function draftRevision(bytes: string | Buffer | undefined) {
  return bytes === undefined
    ? "absent"
    : createHash("sha256").update(bytes).digest("hex").slice(0, 24);
}


const SKILL_FILE_READ_LIMIT = 1024 * 1024;

async function readSkillLintBaseline(
  config: OpenClawConfig,
  agentId: string,
  skillName: string,
  filePath: string,
): Promise<string | undefined> {
  const stat = await fs
    .lstat(path.join(resolveWorkshopSkillsDir(config, agentId), skillName, filePath))
    .catch(() => undefined);
  if (!stat) {
    return undefined;
  }
  if (stat.isSymbolicLink()) {
    return (await readSkillFile({ config, agentId, skillName, filePath })) ?? undefined;
  }
  const limit = filePath === SKILL_FILE ? SKILL_FILE_READ_LIMIT : MAX_SKILL_SUPPORT_FILE_BYTES;
  if (!stat.isFile() || stat.size > limit) {
    return undefined;
  }
  return (await readSkillFile({ config, agentId, skillName, filePath })) ?? undefined;
}

export async function saveWorkshopDraft(
  config: OpenClawConfig,
  agentId: string,
  params: {
    name: string;
    content: string;
    base?: string;
    reason?: string;
    assertLive?: () => void;
  },
): Promise<string> {
  if (!EXISTING_SKILL_NAME_PATTERN.test(params.name)) {
    throw new WorkshopWriteError(
      `Invalid skill name "${params.name}": use lowercase letters, digits, or hyphens (e.g. "deploy-staging").`,
    );
  }
  const liveSkillDir = path.join(resolveWorkshopSkillsDir(config, agentId), params.name);
  const previousContent = await readSkillLintBaseline(config, agentId, params.name, SKILL_FILE);
  validateWorkshopSkillFile(config, params.name, SKILL_FILE, params.content, { previousContent });
  await enforceWorkshopSkillMarkdownBytes(
    { skillDir: liveSkillDir, target: { config, agentId } },
    params.name,
    [[SKILL_FILE, params.content]],
    config,
  );
  if ((await listWorkshopDrafts(config, agentId)).length >= MAX_DRAFTS) {
    throw new WorkshopWriteError(
      `${MAX_DRAFTS} drafts are already waiting for review. Save nothing; the user reviews drafts with /learn drafts.`,
    );
  }
  const draftsDir = resolveWorkshopDraftsDir(config, agentId);
  const live = path.join(resolveWorkshopSkillsDir(config, agentId), params.name, SKILL_FILE);
  const revision = params.base ?? draftRevision(await fs.readFile(live).catch(ignoreMissingPath));
  const id = `${params.name.slice(0, 60).replace(/-+$/u, "")}-${randomUUID().slice(0, 8)}-v${revision}`;
  await fs.mkdir(draftsDir, { recursive: true });
  await readSkillCopyFile({ config, agentId, copyDir: WORKSHOP_DRAFTS_DIR, filePath: SKILL_FILE });
  const drafts = await root(draftsDir);
  const write = async (filePath: string, content: string) =>
    await drafts.write(`${id}/${filePath}`, content, {
      encoding: "utf8",
      mkdir: true,
      overwrite: false,
      ...(params.assertLive ? { assertBeforeMutation: params.assertLive } : {}),
    });
  const reason = params.reason?.trim();
  if (reason) {
    await write(REASON_FILE, `${reason}\n`);
  }
  await write(MARKDOWN_BUDGET_FILE, "1\n");
  await write(SKILL_FILE, params.content);
  return id;
}

export async function viewWorkshopDraft(
  config: OpenClawConfig,
  agentId: string,
  id: string,
  filePath?: string,
): Promise<{ draft: WorkshopDraft; filePath: string; content: string }> {
  const draftDir = resolveDraftDir(config, agentId, id);
  const draft = await readDraft(config, agentId, path.dirname(draftDir), id);
  if (!draft) {
    throw new WorkshopWriteError(`No draft "${id}". Call action=list to see drafts.`);
  }
  const file = normalizeWorkshopFilePath(filePath);
  const content = await readSkillCopyFile({
    config,
    agentId,
    copyDir: `${WORKSHOP_DRAFTS_DIR}/${id}`,
    filePath: file,
  });
  if (content === null) {
    throw new WorkshopWriteError(
      `${file} does not exist in draft "${id}". Files: ${draft.files.join(", ")}.`,
    );
  }
  return { draft, filePath: file, content };
}

export async function discardWorkshopDraft(
  config: OpenClawConfig,
  agentId: string,
  id: string,
  assertLive?: () => void,
): Promise<void> {
  const draftDir = resolveDraftDir(config, agentId, id);
  await draftMutations.enqueue(draftDir, () => removeDraft(draftDir, id, assertLive));
}

async function removeDraft(draftDir: string, id: string, assertLive?: () => void): Promise<void> {
  if (!(await pathExists(draftDir))) {
    throw new WorkshopWriteError(`No draft "${id}". Call action=list to see drafts.`);
  }
  await removePathWithinRoot({
    rootDir: path.dirname(draftDir),
    relativePath: id,
    recursive: true,
    force: false,
    ...(assertLive ? { assertBeforeMutation: assertLive } : {}),
  });
}

export async function applyWorkshopDraft(
  ctx: WorkshopMutationContext,
  id: string,
  expectedSkillName?: string,
): Promise<WorkshopChange[]> {
  const draftDir = resolveDraftDir(ctx.config, ctx.agentId, id);
  return draftMutations.enqueue(draftDir, () => applyDraft(ctx, draftDir, id, expectedSkillName));
}

async function applyDraft(
  ctx: WorkshopMutationContext,
  draftDir: string,
  id: string,
  expectedSkillName?: string,
): Promise<WorkshopChange[]> {
  const draft = await readDraft(ctx.config, ctx.agentId, path.dirname(draftDir), id);
  if (!draft) {
    throw new WorkshopWriteError(`No draft "${id}".`);
  }
  if (expectedSkillName !== undefined && expectedSkillName !== draft.skillName) {
    throw new WorkshopWriteError(
      `Draft "${id}" is for skill "${draft.skillName}", not "${expectedSkillName}". Reload the drafts.`,
    );
  }
  const name = draft.skillName;
  const skillDir = path.join(resolveWorkshopSkillsDir(ctx.config, ctx.agentId), name);
  const live =
    EXISTING_SKILL_NAME_PATTERN.test(name) && (await pathExists(path.join(skillDir, SKILL_FILE)));
  if (!(live ? EXISTING_SKILL_NAME_PATTERN : NEW_SKILL_NAME_PATTERN).test(name)) {
    throw new WorkshopWriteError(
      `Draft "${id}" names no valid skill; its SKILL.md frontmatter needs a name like "deploy-staging".`,
    );
  }
  const draftRoot = await root(draftDir);
  const base = /-v([a-f0-9]{24}|absent)$/u.exec(id)?.[1];
  const files: Array<[string, Buffer]> = [];
  const target = resolveSkillPaths(ctx.config, ctx.agentId, name);
  const mutation = prepareSkillMutation(
    ctx,
    name,
    target,
    live ? "write_file" : "create",
    async (paths) => {
      if (draft.enforceMarkdownBudget === true) {
        for (const [file, content] of files) {
          const previousContent = live
            ? await readSkillLintBaseline(ctx.config, ctx.agentId, name, file)
            : undefined;
          validateWorkshopSkillFile(ctx.config, name, file, content.toString("utf8"), {
            checkBlockingLint: true,
            previousContent,
          });
        }
      }
      const versionId = await publishSkillOverlay(paths, files, {
        enforceMarkdownBudget: draft.enforceMarkdownBudget === true,
      });
      return {
        summary: draft.reason ?? "applied a draft",
        ...(versionId ? { versionId } : {}),
      };
    },
  );
  return mutation.decide(async (save) => {
    if ((await pathExists(live ? path.join(skillDir, SKILL_FILE) : skillDir)) !== live) {
      throw new WorkshopWriteError(
        `Skill "${name}" changed while the draft was being applied; open the draft again.`,
      );
    }
    for (const file of draft.files) {
      const content = (
        await draftRoot.read(file, {
          hardlinks: "reject",
          symlinks: "reject",
          maxBytes:
            file === SKILL_FILE
              ? resolveSkillWorkshopConfig(ctx.config).maxSkillBytes
              : MAX_SKILL_SUPPORT_FILE_BYTES,
        })
      ).buffer;
      validateWorkshopSkillFile(ctx.config, name, file, content.toString("utf8"), {
        checkBlockingLint: false,
      });
      const expected = file === SKILL_FILE ? base : undefined;
      const current = await fs
        .readFile(path.join(skillDir, file))
        .catch(expected ? ignoreMissingPath : () => undefined);
      if (current?.equals(content)) {
        continue;
      }
      if (expected && expected !== draftRevision(current)) {
        throw new WorkshopWriteError(
          "This skill changed since the draft was made. Ask your agent to compare the changes and save a new draft, or discard this draft.",
        );
      }
      files.push([file, content]);
    }
    const changes = files.length ? [await save()] : [];
    await removeDraft(draftDir, id, ctx.assertLive);
    return changes;
  });
}

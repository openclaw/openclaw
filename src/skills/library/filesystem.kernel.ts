import fs from "node:fs";
import path from "node:path";
import type { SkillLibrarySelection } from "../../../packages/gateway-protocol/src/schema/skill-library.js";
import { SKILL_LIBRARY_MAX_FILE_BYTES } from "../../../packages/gateway-protocol/src/skill-library-limits.js";
import {
  openRootFile,
  openRootFileSync,
  readFileDescriptorBounded,
  readFileDescriptorBoundedSync,
  type RootFileOpenResult,
} from "../../infra/boundary-file-read.js";
import { serializeNativeErrorResponse } from "../../infra/native-error-response.js";
import {
  parseSkillFrontmatter,
  resolveSkillInvocationPolicy,
  resolveSkillManifestMetadata,
} from "../loading/frontmatter.js";
import { materializeSkill } from "../loading/skill-materializer.js";
import { SkillLibraryError } from "../skill-library-error.js";
import type { SkillEntry } from "../types.js";
import type {
  SkillLibraryFilesystemInput,
  SkillLibraryFilesystemOutput,
} from "./filesystem.contract.js";
import { skillLibraryRevisionDir } from "./paths.js";

type SelectionRevision = { description: string; slug?: string };

function selectionFile(
  selection: SkillLibrarySelection,
  revision: SelectionRevision | undefined,
  env: NodeJS.ProcessEnv | undefined,
) {
  if (!revision) {
    throw new SkillLibraryError(
      "NOT_FOUND",
      "A pinned skill revision is unavailable; restore the library artifact or detach it explicitly.",
    );
  }
  const baseDir = skillLibraryRevisionDir(selection.skillId, selection.revision, env);
  const filePath = path.join(baseDir, "SKILL.md");
  const open = {
    absolutePath: filePath,
    rootPath: baseDir,
    boundaryLabel: "skill library revision",
    maxBytes: SKILL_LIBRARY_MAX_FILE_BYTES,
    rejectHardlinks: true,
    symlinks: "reject" as const,
  };
  return { selection, revision, open };
}

function instructionDescriptor(opened: RootFileOpenResult) {
  if (!opened.ok) {
    throw new SkillLibraryError(
      "INVALID_BUNDLE",
      "Pinned skill instructions could not be read; restore the library artifact or detach it explicitly.",
      undefined,
      { cause: opened.error },
    );
  }
  return opened.fd;
}

function materializeSelectionFile(
  { selection, revision, open }: ReturnType<typeof selectionFile>,
  bytes: Buffer,
): SkillEntry {
  const content = bytes.toString("utf8");
  const { absolutePath: filePath, rootPath: baseDir } = open;
  const frontmatter = parseSkillFrontmatter(content);
  const metadata = resolveSkillManifestMetadata(frontmatter);
  const invocation = resolveSkillInvocationPolicy(frontmatter);
  const name = selection.name;
  return {
    skill: materializeSkill({
      content,
      frontmatter,
      name,
      description: revision.description,
      baseDir,
      filePath,
      source: "openclaw-library",
      sourceOptions: { source: "openclaw-library" },
    }),
    frontmatter,
    invocation,
    metadata: {
      skillKey: name,
      os: metadata?.os,
      requires: metadata?.requires,
    },
    disableCommandDispatch: true,
    ...(revision.slug ? { librarySlug: revision.slug } : {}),
    syncSourceDir: baseDir,
    syncDirName: `library-${selection.skillId}-${selection.revision}`,
  };
}

export function materializeSkillLibrarySelection(
  selections: readonly SkillLibrarySelection[],
  revisions: readonly (SelectionRevision | undefined)[],
  env: NodeJS.ProcessEnv | undefined,
): SkillEntry[] {
  return selections.map((selection, index) => {
    const file = selectionFile(selection, revisions[index], env);
    const fd = instructionDescriptor(openRootFileSync(file.open));
    try {
      return materializeSelectionFile(file, readFileDescriptorBoundedSync(fd, file.open.maxBytes));
    } finally {
      fs.closeSync(fd);
    }
  });
}

export async function readPreparedSkillLibrarySelection(
  selections: readonly SkillLibrarySelection[],
  revisions: readonly (SelectionRevision | undefined)[],
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
): Promise<SkillEntry[]> {
  const entries: SkillEntry[] = [];
  for (const [index, selection] of selections.entries()) {
    assertCurrent();
    const file = selectionFile(selection, revisions[index], env);
    const fd = instructionDescriptor(await openRootFile(file.open));
    try {
      const bytes = await readFileDescriptorBounded(fd, file.open.maxBytes);
      entries.push(materializeSelectionFile(file, bytes));
    } finally {
      fs.closeSync(fd);
    }
  }
  return entries;
}

export async function executeSkillLibraryFilesystemTask(
  input: SkillLibraryFilesystemInput,
): Promise<SkillLibraryFilesystemOutput> {
  try {
    if (input.kind === "selection") {
      return {
        kind: "selection",
        entries: materializeSkillLibrarySelection(input.selections, input.revisions, {
          OPENCLAW_STATE_DIR: input.stateDir,
        }),
      };
    }
    const { readSkillLibraryManifestTreeOnWorker } = await import("./bundle.js");
    return {
      kind: "manifest",
      files: await readSkillLibraryManifestTreeOnWorker(
        input.directory,
        input.manifestJson,
        input.revision,
      ),
    };
  } catch (error) {
    return {
      kind: "error",
      error: serializeNativeErrorResponse(error),
      libraryCode: error instanceof SkillLibraryError ? error.code : undefined,
    };
  }
}

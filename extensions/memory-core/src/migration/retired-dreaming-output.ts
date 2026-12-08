import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import type {
  OpenKeyedStoreOptions,
  PluginStateKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import { decodeUtf8Input } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import {
  assertNoSymlinkParentsSync,
  readRegularFile,
  replaceFileAtomic,
} from "openclaw/plugin-sdk/security-runtime";
import { memoryCoreWorkspaceStateKey } from "../memory-state.js";

type Store = (
  options: OpenKeyedStoreOptions,
) => Pick<PluginStateKeyedStore<Disposition>, "lookup" | "register">;
type Choice = "keep" | "export" | "discard";
type Output = {
  path: string;
  original: string;
  remaining: string;
  output: string;
};
type Disposition = { choice: Choice; exportPath?: string };

async function directoryEntries(directory: string) {
  try {
    if (!(await fs.lstat(directory)).isDirectory()) {
      return [];
    }
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (extractErrorCode(error) === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function textFile(filePath: string) {
  try {
    assertNoSymlinkParentsSync({
      rootDir: path.parse(path.resolve(filePath)).root,
      targetPath: path.dirname(filePath),
      allowMissing: true,
      allowRootChildSymlink: true,
      requireDirectories: true,
      messagePrefix: "Refusing to inspect retired output under",
    });
    return decodeUtf8Input((await readRegularFile({ filePath })).buffer, filePath);
  } catch (error) {
    if (extractErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function extractOutput(original: string) {
  const sections: string[] = [];
  const remaining = original.replace(
    /<!-- openclaw:dreaming:(light|rem|deep|diary):start -->[\s\S]*?<!-- openclaw:dreaming:\1:end -->/g,
    (section: string, phase: string) => {
      // Diary fences surround editable entries, not exclusively generated content.
      if (phase === "diary") {
        return section;
      }
      sections.push(section);
      return "";
    },
  );
  return { remaining, output: sections.join("\n\n") };
}

export async function inspectRetiredDreamingOutput(
  workspaceDir: string,
  openStore: Store,
): Promise<{ outputs: Output[]; exportPath: string }> {
  const receipt = openStore({ namespace: "retired-dreaming-output", maxEntries: 50_000 });
  const key = memoryCoreWorkspaceStateKey(workspaceDir);
  if (await receipt.lookup(key)) {
    return {
      outputs: [],
      exportPath: path.join(workspaceDir, "retired-dreaming-output"),
    };
  }
  const outputs: Output[] = [];
  const files = ["DREAMS.md", "dreams.md"];
  for (const entry of await directoryEntries(path.join(workspaceDir, "memory"))) {
    if (entry.isFile() && /^\d{4}-\d{2}-\d{2}(?:-[^/]+)?\.md$/i.test(entry.name)) {
      files.push(path.join("memory", entry.name));
    }
  }
  for (const relativePath of files) {
    const original = await textFile(path.join(workspaceDir, relativePath));
    if (original === undefined) {
      continue;
    }
    const extracted = extractOutput(original);
    if (extracted.output) {
      outputs.push({ path: relativePath, original, ...extracted });
    }
  }
  return { outputs, exportPath: path.join(workspaceDir, "retired-dreaming-output") };
}

export async function settleRetiredDreamingOutput(
  workspaceDir: string,
  openStore: Store,
  choice: Choice,
) {
  const { outputs, exportPath } = await inspectRetiredDreamingOutput(workspaceDir, openStore);
  if (outputs.length === 0) {
    return undefined;
  }
  if (choice !== "keep") {
    for (const output of outputs) {
      const source = path.join(workspaceDir, output.path);
      if ((await textFile(source)) !== output.original) {
        throw new Error(
          `File changed during cleanup: ${source}. Rerun Doctor after finishing your edits.`,
        );
      }
      if (choice === "export") {
        const destination = path.join(exportPath, output.path);
        const exported = await textFile(destination);
        if (exported !== undefined && exported !== output.output) {
          throw new Error(
            `Existing export differs at ${destination}; keep it and resolve the conflict before retrying Doctor.`,
          );
        }
        if (exported === undefined) {
          await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
          await replaceFileAtomic({ filePath: destination, content: output.output, mode: 0o600 });
        }
      }
      await replaceFileAtomic({
        filePath: source,
        content: output.remaining,
        mode: 0o600,
        preserveExistingMode: true,
      });
    }
  }
  const disposition: Disposition = { choice, ...(choice === "export" ? { exportPath } : {}) };
  await openStore({ namespace: "retired-dreaming-output", maxEntries: 50_000 }).register(
    memoryCoreWorkspaceStateKey(workspaceDir),
    disposition,
  );
  return disposition;
}

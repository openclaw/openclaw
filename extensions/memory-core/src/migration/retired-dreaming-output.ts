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
  aliases: string[];
  identity: string;
  original: string;
  remaining: string;
  output: string;
};
type Disposition = {
  choice: Choice;
  exportPath?: string;
  phaseReports?: true;
  legacyFilesCovered?: true;
  pendingExports?: Record<string, string>;
};

const reportDirectories = ["light", "rem", "deep"].map((phase) =>
  path.join("memory", "dreaming", phase),
);
const retiredDirectories = [
  path.join("memory", ".dreams"),
  ...reportDirectories,
  path.join("memory", "dreaming"),
  path.join(".openclaw-repair", "dreaming"),
];

async function directoryEntries(workspaceDir: string, relativePath = "") {
  assertNoSymlinkParentsSync({
    rootDir: path.parse(path.resolve(workspaceDir)).root,
    targetPath: path.dirname(workspaceDir),
    allowMissing: true,
    allowRootChildSymlink: true,
    requireDirectories: true,
    messagePrefix: "Refusing to inspect retired output under",
  });
  try {
    let directory = workspaceDir;
    for (const segment of ["", ...relativePath.split(path.sep).filter(Boolean)]) {
      directory = path.join(directory, segment);
      if (!(await fs.lstat(directory)).isDirectory()) {
        return undefined;
      }
    }
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (extractErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function retiredDirectoryPaths(workspaceDir: string) {
  const paths: string[] = [];
  const visit = async (relativePath: string) => {
    const entries = await directoryEntries(workspaceDir, relativePath);
    if (!entries) {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await visit(path.join(relativePath, entry.name));
      }
    }
    paths.push(relativePath);
  };
  for (const relativePath of retiredDirectories) {
    if (
      relativePath === path.join("memory", ".dreams") ||
      relativePath === path.join("memory", "dreaming")
    ) {
      paths.push(relativePath);
    } else {
      await visit(relativePath);
    }
  }
  return paths;
}

export async function emptyRetiredDreamingDirectories(workspaceDir: string) {
  const empty: string[] = [];
  for (const relativePath of await retiredDirectoryPaths(workspaceDir)) {
    if ((await directoryEntries(workspaceDir, relativePath))?.length === 0) {
      empty.push(path.join(workspaceDir, relativePath));
    }
  }
  return empty;
}

export async function removeEmptyRetiredDreamingDirectories(workspaceDir: string) {
  const removed: string[] = [];
  for (const relativePath of await retiredDirectoryPaths(workspaceDir)) {
    if ((await directoryEntries(workspaceDir, relativePath))?.length !== 0) {
      continue;
    }
    const directory = path.join(workspaceDir, relativePath);
    try {
      await fs.rmdir(directory);
      removed.push(directory);
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(extractErrorCode(error) ?? "")) {
        throw error;
      }
    }
  }
  return removed;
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
    const { buffer, exactIdentity } = await readRegularFile({ filePath });
    return { text: decodeUtf8Input(buffer, filePath), identity: exactIdentity };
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
): Promise<{ outputs: Output[]; exportPath: string; previous?: Disposition }> {
  const receipt = openStore({ namespace: "retired-dreaming-output", maxEntries: 50_000 });
  const key = memoryCoreWorkspaceStateKey(workspaceDir);
  const previous = await receipt.lookup(key);
  if (previous?.phaseReports) {
    return {
      outputs: [],
      exportPath: path.join(workspaceDir, "retired-dreaming-output"),
    };
  }
  const outputs: Output[] = [];
  const files = ((await directoryEntries(workspaceDir)) ?? [])
    .filter((entry) => entry.isFile() && /^dreams\.md$/i.test(entry.name))
    .map((entry) => entry.name);
  const seen = new Map<string, Output | null>();
  for (const entry of (await directoryEntries(workspaceDir, "memory")) ?? []) {
    if (entry.isFile() && /^\d{4}-\d{2}-\d{2}(?:-[^/]+)?\.md$/i.test(entry.name)) {
      files.push(path.join("memory", entry.name));
    }
  }
  for (const directory of reportDirectories) {
    for (const entry of (await directoryEntries(workspaceDir, directory)) ?? []) {
      if (entry.isFile() && /\.md$/i.test(entry.name)) {
        files.push(path.join(directory, entry.name));
      }
    }
  }
  for (const relativePath of files) {
    const filePath = path.join(workspaceDir, relativePath);
    const file = await textFile(filePath);
    if (!file) {
      continue;
    }
    const { dev, ino } = file.identity;
    const identity = ino === 0n ? await fs.realpath(filePath) : `${dev}:${ino}`;
    const existing = seen.get(identity);
    if (existing !== undefined) {
      existing?.aliases.push(relativePath);
      continue;
    }
    if (
      previous &&
      (!previous.pendingExports || previous.legacyFilesCovered) &&
      !reportDirectories.includes(path.dirname(relativePath))
    ) {
      seen.set(identity, null);
      continue;
    }
    const extracted = extractOutput(file.text);
    if (extracted.output) {
      const output = {
        path: relativePath,
        aliases: [],
        identity,
        original: file.text,
        ...extracted,
      };
      seen.set(identity, output);
      outputs.push(output);
    }
  }
  return { outputs, exportPath: path.join(workspaceDir, "retired-dreaming-output"), previous };
}

export async function settleRetiredDreamingOutput(
  workspaceDir: string,
  openStore: Store,
  choice: Choice,
) {
  const { outputs, exportPath, previous } = await inspectRetiredDreamingOutput(
    workspaceDir,
    openStore,
  );
  if (outputs.length === 0) {
    if (choice !== "keep") {
      await removeEmptyRetiredDreamingDirectories(workspaceDir);
    }
    return undefined;
  }
  const exports = { ...previous?.pendingExports };
  if (
    choice === "export" &&
    (previous?.pendingExports || outputs.some((output) => output.aliases.length))
  ) {
    for (const output of outputs) {
      if (output.aliases.length) {
        exports[output.identity] ??= output.path;
      }
    }
    await openStore({ namespace: "retired-dreaming-output", maxEntries: 50_000 }).register(
      memoryCoreWorkspaceStateKey(workspaceDir),
      {
        choice,
        pendingExports: exports,
        ...(previous && (!previous.pendingExports || previous.legacyFilesCovered)
          ? { legacyFilesCovered: true as const }
          : {}),
      },
    );
  }
  if (choice !== "keep") {
    for (const output of outputs) {
      const paths = [output.path, ...output.aliases];
      for (const relativePath of paths) {
        const source = path.join(workspaceDir, relativePath);
        if ((await textFile(source))?.text !== output.original) {
          throw new Error(
            `File changed during cleanup: ${source}. Rerun Doctor after finishing your edits.`,
          );
        }
      }
      if (choice === "export") {
        const destination = path.resolve(exportPath, exports[output.identity] ?? output.path);
        const relative = path.relative(path.resolve(exportPath), destination);
        if (
          relative === ".." ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          throw new Error("Pending Dreaming export must stay inside its export directory.");
        }
        const exported = await textFile(destination);
        if (exported !== undefined && exported.text !== output.output) {
          throw new Error(
            `Existing export differs at ${destination}; keep it and resolve the conflict before retrying Doctor.`,
          );
        }
        if (exported === undefined) {
          await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
          await replaceFileAtomic({ filePath: destination, content: output.output, mode: 0o600 });
        }
      }
      for (const relativePath of paths) {
        const source = path.join(workspaceDir, relativePath);
        if (output.remaining === "" && reportDirectories.includes(path.dirname(relativePath))) {
          await fs.unlink(source);
        } else {
          await replaceFileAtomic({
            filePath: source,
            content: output.remaining,
            mode: 0o600,
            preserveExistingMode: true,
          });
        }
      }
    }
    await removeEmptyRetiredDreamingDirectories(workspaceDir);
  }
  const disposition: Disposition = {
    choice,
    phaseReports: true,
    ...(choice === "export" ? { exportPath } : {}),
  };
  await openStore({ namespace: "retired-dreaming-output", maxEntries: 50_000 }).register(
    memoryCoreWorkspaceStateKey(workspaceDir),
    disposition,
  );
  return disposition;
}

import { lstatSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ensureDirectoryWithinRoot } from "@openclaw/fs-safe/advanced";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import type {
  OpenKeyedStoreOptions,
  PluginStateKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import { decodeUtf8Input } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import {
  assertNoSymlinkParentsSync,
  readRegularFile,
  readRegularFileSync,
  replaceFileAtomic,
  root,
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

function fileIdentity(filePath: string, identity: { dev: bigint; ino: bigint }) {
  return identity.ino === 0n ? realpathSync(filePath) : `${identity.dev}:${identity.ino}`;
}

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
  let workspace: Awaited<ReturnType<typeof root>> | undefined;
  for (const relativePath of await retiredDirectoryPaths(workspaceDir)) {
    if ((await directoryEntries(workspaceDir, relativePath))?.length !== 0) {
      continue;
    }
    const directory = path.join(workspaceDir, relativePath);
    try {
      workspace ??= await root(workspaceDir, { mutationSymlinks: "reject", mkdir: false });
      await workspace.remove(relativePath, {
        assertBeforeMutation: () => {
          if (!lstatSync(directory).isDirectory()) {
            throw new Error(`Retired directory changed during cleanup: ${directory}`);
          }
        },
      });
      removed.push(directory);
    } catch (error) {
      if (
        !["ENOENT", "ENOTEMPTY", "EEXIST", "not-found", "not-empty"].includes(
          extractErrorCode(error) ?? "",
        )
      ) {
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
  // A container can change the indentation or implicitly close a fence. Do not
  // infer ownership from top-level delimiters in a note with nested examples.
  const listIndents: number[] = [];
  for (const raw of original.split(/\r?\n/)) {
    if (!raw.trim()) {
      continue;
    }
    const line = raw.replace(/\t/g, "    ");
    const indent = line.length - line.trimStart().length;
    while (listIndents.length && indent < listIndents[listIndents.length - 1]!) {
      listIndents.pop();
    }
    const parent = listIndents.at(-1) ?? 0;
    if (indent >= parent + 4) {
      continue;
    }
    let content = line.slice(indent);
    let offset = indent;
    while (content) {
      const item = /^([-+*]|\d{1,9}[.)])( +|$)/.exec(content);
      if (!item) {
        break;
      }
      const padding = item[2]?.length || 1;
      offset += item[1]!.length + (padding > 4 ? 1 : padding);
      listIndents.push(offset);
      content = line.slice(offset);
    }
    if (
      (listIndents.length || content.startsWith(">")) &&
      /^(?:> *(?:(?:[-+*]|\d{1,9}[.)]) +)?)*(?:`{3,}[^`]*$|~{3,})/.test(content)
    ) {
      return { remaining: original, output: "" };
    }
  }
  const markers = original.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)|<!--/gm);
  let codeFence: string | undefined;
  const fence = /<!-- openclaw:dreaming:(light|rem|deep|diary):(start|end) -->/y;
  let pending: RegExpMatchArray | undefined;
  let cursor = 0;
  let remaining = "";
  for (const candidate of markers) {
    const delimiter = candidate[1];
    if (delimiter) {
      if (pending && pending[1] !== "diary") {
        return { remaining: original, output: "" };
      }
      if (!codeFence) {
        if (delimiter.startsWith("`") && candidate[2]?.includes("`")) {
          continue;
        }
        codeFence = delimiter;
      } else if (delimiter.startsWith(codeFence) && /^[ \t]*$/.test(candidate[2] ?? "")) {
        codeFence = undefined;
      }
      continue;
    }
    if (codeFence) {
      continue;
    }
    fence.lastIndex = candidate.index;
    const marker = fence.exec(original);
    if (!marker) {
      // An intervening comment could be an annotation or a damaged closing fence.
      if (
        (!pending || pending[1] === "diary") &&
        !/^\s*openclaw\s*:\s*dreaming\s*:\s*(?:light|rem|deep|diary)\b/i.test(
          original.slice(candidate.index + 4),
        )
      ) {
        continue;
      }
      return { remaining: original, output: "" };
    }
    if (!pending && marker[2] === "start") {
      pending = marker;
      continue;
    }
    // Never span an unmatched fence: the intervening text may be an authored note.
    if (!pending || marker[2] !== "end" || marker[1] !== pending[1]) {
      return { remaining: original, output: "" };
    }
    if (marker[1] !== "diary") {
      const body = original.slice(pending.index + pending[0].length, marker.index);
      if (/^[ \t]*#{1,2}(?:\s|$)/m.test(body)) {
        return { remaining: original, output: "" };
      }
      remaining += original.slice(cursor, pending.index);
      cursor = marker.index + marker[0].length;
      sections.push(original.slice(pending.index, cursor));
    }
    pending = undefined;
  }
  return pending || codeFence
    ? { remaining: original, output: "" }
    : { remaining: remaining + original.slice(cursor), output: sections.join("\n\n") };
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
  const seen = new Map<string, Output>();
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
  const covered = new Set<string>();
  if (previous && (!previous.pendingExports || previous.legacyFilesCovered)) {
    const legacyPaths = [
      "DREAMS.md",
      "dreams.md",
      ...files.filter((file) => path.dirname(file) === "memory"),
    ];
    for (const relativePath of legacyPaths) {
      const filePath = path.join(workspaceDir, relativePath);
      try {
        const stat = await fs.lstat(filePath, { bigint: true });
        if (stat.isFile()) {
          covered.add(fileIdentity(filePath, stat));
        }
      } catch (error) {
        if (extractErrorCode(error) !== "ENOENT") {
          throw error;
        }
      }
    }
  }
  for (const relativePath of files) {
    const filePath = path.join(workspaceDir, relativePath);
    if (covered.size) {
      try {
        const stat = await fs.lstat(filePath, { bigint: true });
        if (stat.isFile() && covered.has(fileIdentity(filePath, stat))) {
          continue;
        }
      } catch (error) {
        if (extractErrorCode(error) === "ENOENT") {
          continue;
        }
        throw error;
      }
    }
    const file = await textFile(filePath);
    if (!file) {
      continue;
    }
    const identity = fileIdentity(filePath, file.identity);
    if (covered.has(identity)) {
      continue;
    }
    const existing = seen.get(identity);
    if (existing !== undefined) {
      existing.aliases.push(relativePath);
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
    const workspace = await root(workspaceDir, {
      symlinks: "reject",
      mutationSymlinks: "reject",
      mkdir: false,
    });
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
          const relativeDestination = path.relative(path.resolve(workspaceDir), destination);
          const directory = await ensureDirectoryWithinRoot({
            rootDir: workspace.rootReal,
            requestedPath: path.dirname(relativeDestination),
            scopeLabel: "Dreaming export",
            mode: 0o700,
          });
          if (!directory.ok) {
            throw new Error(directory.error);
          }
          await workspace.create(relativeDestination, output.output, { mode: 0o600 });
        }
      }
      for (const relativePath of paths) {
        const source = path.join(workspaceDir, relativePath);
        const assertUnchanged = () => {
          assertNoSymlinkParentsSync({
            rootDir: path.parse(path.resolve(source)).root,
            targetPath: path.dirname(source),
            allowRootChildSymlink: true,
            requireDirectories: true,
            messagePrefix: "Refusing to clean retired output under",
          });
          const current = readRegularFileSync({ filePath: source });
          const identity = fileIdentity(source, current.exactIdentity);
          if (
            identity !== output.identity ||
            decodeUtf8Input(current.buffer, source) !== output.original
          ) {
            throw new Error(
              `File changed during cleanup: ${source}. Rerun Doctor after finishing your edits.`,
            );
          }
        };
        if (output.remaining === "" && reportDirectories.includes(path.dirname(relativePath))) {
          await workspace.remove(relativePath, { assertBeforeMutation: assertUnchanged });
        } else {
          await replaceFileAtomic({
            filePath: source,
            content: output.remaining,
            mode: 0o600,
            preserveExistingMode: true,
            beforeRename: async () => {
              assertUnchanged();
            },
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

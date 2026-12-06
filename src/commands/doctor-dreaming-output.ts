import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { extractErrorCode, formatErrorMessage } from "../infra/errors.js";
import { readRegularFile } from "../infra/fs-safe.js";
import {
  readLegacyMigrationReceiptFromDatabase,
  recordLegacyMigrationReceipt,
  resolveLegacyMigrationSourceKey,
} from "../infra/state-migrations.receipts.js";
import type { MigrationMessages } from "../infra/state-migrations.types.js";
import { resolveMemoryWorkspaces } from "../memory-host-sdk/workspaces.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "../state/openclaw-state-db-readonly.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

const DATE = /^\d{4}-\d{2}-\d{2}\.md$/;
const MIGRATION_KIND = "retired-dreaming-output";
const EXPORT_DIR = ".openclaw-retired-dreaming";
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const DIARY_OPEN = "# Dream Diary\n\n<!-- openclaw:dreaming:diary:start -->\n";
const DIARY_CLOSE = "<!-- openclaw:dreaming:diary:end -->";

type Choice = "keep" | "export" | "discard";
type Artifact = { relative: string; digest: string };

function hasExclusiveContent(relative: string, content: string): boolean {
  if (relative === "DREAMS.md" || relative === "dreams.md") {
    // Only a whole managed diary qualifies. Do not split or rewrite a diary with
    // user notes, a legacy diary format, or other sections outside these fences.
    const body = content.slice(DIARY_OPEN.length, -DIARY_CLOSE.length);
    return (
      content.startsWith(DIARY_OPEN) &&
      content.endsWith(DIARY_CLOSE) &&
      !body.includes("<!-- openclaw:dreaming:diary:") &&
      /^\s*---\n\n\*[^*\n]+\*\n\n\S/.test(body) &&
      body
        .trim()
        .slice(3)
        .split(/\n---\n/)
        .every((entry) => /^\n\n?\*[^*\n]+\*\n\n\S/.test(entry))
    );
  }
  const lines = content.split("\n");
  if (relative.startsWith("memory/dreaming/light/")) {
    const [title, blank, ...body] = lines;
    return (
      title === "# Light Sleep" &&
      !blank &&
      body.length > 0 &&
      body.length % 5 === 0 &&
      body.every(
        (line, index) =>
          [
            /^- Candidate: .+$/,
            /^ {2}- confidence: \d\.\d{2}$/,
            /^ {2}- evidence: .+:\d+-\d+$/,
            /^ {2}- recalls: \d+$/,
            /^ {2}- status: staged$/,
          ][index % 5]?.test(line) === true,
      )
    );
  }
  if (relative.startsWith("memory/dreaming/rem/")) {
    const [title, blank, heading, ...body] = lines;
    const truths = body.indexOf("### Possible Lasting Truths");
    return (
      title === "# REM Sleep" &&
      !blank &&
      heading === "### Reflections" &&
      truths > 1 &&
      body[truths - 1] === "" &&
      body
        .slice(0, truths - 1)
        .every((line) =>
          /^(?:- No strong patterns surfaced\.|- Theme: .+ kept surfacing across \d+ memories\.| {2}- (?:confidence: \d\.\d{2}|evidence: .+|note: reflection))$/.test(
            line,
          ),
        ) &&
      body.length > truths + 1 &&
      body
        .slice(truths + 1)
        .every((line) =>
          /^- (?:No strong candidate truths surfaced\.|.+ \[confidence=\d\.\d{2} evidence=.+\])$/.test(
            line,
          ),
        )
    );
  }
  const [title, blank, ...body] = lines;
  if (/^- Repaired recall artifacts: .+\.$/.test(body[0] ?? "")) {
    body.shift();
  }
  const [ranked, promoted, rejected] = body;
  return (
    title === "# Deep Sleep" &&
    !blank &&
    body.length <= 3 &&
    /^- Ranked \d+ candidate\(s\) for durable promotion\.$/.test(ranked ?? "") &&
    /^- Promoted \d+ candidate\(s\) into MEMORY\.md\.$/.test(promoted ?? "") &&
    (rejected === undefined || /^- Not promoted: \d+ candidate\(s\) \(.+\)\.$/.test(rejected))
  );
}

function missing(error: unknown): boolean {
  return extractErrorCode(error) === "ENOENT";
}

async function readArtifact(workspace: string, relative: string): Promise<Artifact | undefined> {
  const source = path.join(workspace, relative);
  try {
    if ((await fs.realpath(source)) !== source) {
      return undefined;
    }
    const stat = await fs.lstat(source);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) {
      return undefined;
    }
    const { buffer } = await readRegularFile({ filePath: source, maxBytes: MAX_FILE_BYTES });
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer).trimEnd();
    } catch {
      return undefined;
    }
    return hasExclusiveContent(relative, text)
      ? { relative, digest: createHash("sha256").update(buffer).digest("hex") }
      : undefined;
  } catch (error) {
    if (!missing(error)) {
      throw error;
    }
    return undefined;
  }
}

async function listArtifacts(workspace: string): Promise<Artifact[]> {
  const paths = ["DREAMS.md", "dreams.md"];
  for (const directory of [
    "memory/dreaming/light",
    "memory/dreaming/rem",
    "memory/dreaming/deep",
  ]) {
    const source = path.join(workspace, directory);
    try {
      if ((await fs.realpath(source)) !== source || !(await fs.lstat(source)).isDirectory()) {
        continue;
      }
      for (const entry of await fs.readdir(source, { withFileTypes: true })) {
        if (entry.isFile() && DATE.test(entry.name)) {
          paths.push(directory + "/" + entry.name);
        }
      }
    } catch (error) {
      if (!missing(error) && extractErrorCode(error) !== "ENOTDIR") {
        throw error;
      }
    }
  }
  const artifacts: Artifact[] = [];
  for (const relative of paths) {
    const artifact = await readArtifact(workspace, relative);
    if (artifact) {
      artifacts.push(artifact);
    }
  }
  return artifacts;
}

async function moveArtifact(workspace: string, relative: string): Promise<void> {
  const target = path.join(workspace, EXPORT_DIR, relative);
  const directories = path.relative(workspace, path.dirname(target)).split(path.sep);
  let directory = workspace;
  for (const part of directories) {
    directory = path.join(directory, part);
    try {
      await fs.mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (extractErrorCode(error) !== "EEXIST" || !(await fs.lstat(directory)).isDirectory()) {
        throw error;
      }
    }
  }
  try {
    await fs.lstat(target);
    throw new Error("Dreaming export target already exists: " + target);
  } catch (error) {
    if (!missing(error)) {
      throw error;
    }
  }
  // Same-workspace rename: never copy transcript-derived text or overwrite an
  // existing export. If a nested mount prevents rename, leave the source intact.
  await fs.rename(path.join(workspace, relative), target);
}

export async function offerDreamingOutputRetirement(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  prompter?: Pick<DoctorPrompter, "selectRuntimeRepair">;
}): Promise<MigrationMessages> {
  const changes: string[] = [];
  const warnings: string[] = [];
  for (const { workspaceDir: configured } of resolveMemoryWorkspaces(params.cfg, {
    env: params.env,
  })) {
    try {
      const workspace = await fs.realpath(configured).catch((error: unknown) => {
        if (!missing(error)) {
          throw error;
        }
        return undefined;
      });
      if (!workspace) {
        continue;
      }
      const artifacts = await listArtifacts(workspace);
      if (!artifacts.length) {
        continue;
      }
      const options = { env: params.env };
      const key = resolveLegacyMigrationSourceKey(MIGRATION_KIND, workspace);
      if (
        withExistingOpenClawStateDatabaseReadOnly(
          ({ db }) => readLegacyMigrationReceiptFromDatabase(db, key),
          options,
        )
      ) {
        continue;
      }
      const exportDir = path.join(workspace, EXPORT_DIR);
      const choice = await params.prompter?.selectRuntimeRepair<Choice>(
        {
          message:
            "Dreaming was retired. What should Doctor do with " +
            artifacts.length +
            " generated file(s) in " +
            workspace +
            "? Mixed files, notes, the legacy session corpus, transcripts, and MEMORY.md stay in place.",
          initialValue: "keep",
          options: [
            { value: "keep", label: "Keep in place" },
            {
              value: "export",
              label: "Export by moving",
              hint: exportDir + " (no expiry; not covered by memory forget)",
            },
            { value: "discard", label: "Discard permanently (no backup)" },
          ],
        },
        undefined,
      );
      if (!choice) {
        warnings.push(
          "Dreaming output left in place in " +
            workspace +
            ". Run openclaw doctor --fix interactively to keep, export, or discard it.",
        );
        continue;
      }
      if (choice !== "keep") {
        for (const { relative, digest } of artifacts) {
          if ((await readArtifact(workspace, relative))?.digest !== digest) {
            throw new Error(
              "Dreaming output changed during inspection; retained " +
                path.join(workspace, relative),
            );
          }
          if (choice === "export") {
            await moveArtifact(workspace, relative);
          } else {
            await fs.unlink(path.join(workspace, relative));
          }
        }
      }
      runOpenClawStateWriteTransaction(
        ({ db }) => {
          recordLegacyMigrationReceipt(db, {
            sourceKey: key,
            migrationKind: MIGRATION_KIND,
            sourcePath: workspace,
            targetTable: "",
            sourceSha256: null,
            sourceSizeBytes: null,
            sourceRecordCount: artifacts.length,
            runId: key,
            reportJson: JSON.stringify({ choice }),
            now: Date.now(),
            upsert: true,
          });
        },
        options,
        { operationLabel: "state-migration.retired-dreaming-output" },
      );
      changes.push(
        choice === "export"
          ? "Moved Dreaming output to " + exportDir + " (permanent; no expiry)."
          : (choice === "keep" ? "Kept" : "Discarded") + " Dreaming output in " + workspace + ".",
      );
    } catch (error) {
      warnings.push(
        "Dreaming output choice did not complete for " +
          configured +
          ": " +
          formatErrorMessage(error) +
          ". Rerun openclaw doctor --fix to inspect remaining files.",
      );
    }
  }
  return { changes, warnings };
}

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { openRootFile, root } from "openclaw/plugin-sdk/file-access-runtime";
import { memoryImportSourceForPath } from "openclaw/plugin-sdk/memory-host-markdown";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe, truncateUtf8Prefix } from "openclaw/plugin-sdk/text-utility-runtime";
import type { Static } from "typebox";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import { ATTACHMENT_CHUNK_BYTES, type AttachOutput } from "./attachment-contract.js";
import { CLAIM_GROUP_ORIGINAL_BYTES } from "./git-history.js";
import { TEXT_PAGE_DEFAULT_CHARS } from "./limits.js";
import {
  LanceDbImportPage,
  LanceDbImportRecovery,
  MEMORY_IMPORT_CHECK_LIMIT,
  type MemoryImportLearning,
} from "./memory-import-progress-contract.js";
import { createSandboxMemoryDiscovery } from "./memory-import-sandbox.js";
import type { ClaimInput } from "./mutation-contract.js";
import { memoryVersion, publicationRequestId } from "./publication-request-id.js";
import {
  RememberInput,
  REMEMBER_EXCERPT_MAX_BYTES,
  type RememberResult,
  type RememberItem,
} from "./remember-contract.js";
import { digest } from "./scan-primitives.js";
import { canonical } from "./storage-types.js";
import type { StoreRuntime } from "./store-runtime.js";
import { validSourceDate } from "./temporal.js";

export function hasMemorySourceSelection(
  scope: unknown,
): scope is { kind: "memory"; sources: string[]; automatic?: true } {
  return isRecord(scope) && scope.kind === "memory" && Array.isArray(scope.sources);
}

export function assertMemoryImportPathsSelected(
  scope: unknown,
  paths: readonly string[],
  inventory?: readonly string[],
) {
  const sources = hasMemorySourceSelection(scope) ? scope.sources : undefined;
  for (const sourcePath of paths) {
    if (inventory && !inventory.includes(sourcePath) && sourcePath !== "MEMORY.md") {
      throw new Error("This source was not selected for the Memory import.");
    }
    const source =
      memoryImportSourceForPath(sourcePath) ??
      (inventory?.includes(sourcePath) ? "daily-notes" : undefined);
    if (!source || (sources && !sources.includes(source))) {
      throw new Error("This source was not selected for the Memory import.");
    }
  }
}

const dateLocales = ["en", "en-GB", "es", "fr", "de", "it", "pt", "ja", "zh"];
const dateFields = ["occurred_at", "due_at", "valid_from", "expires_at"] as const;

function mentionsCalendarDate(text: string) {
  const calendarText = text.replace(
    /(?<![\d/.-])\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?\b|#\d+\b/gu,
    " ",
  );
  if (!/\d/u.test(calendarText)) {
    return false;
  }
  if (
    /(?<![\p{L}\p{N}#])(?:19|20)\d{2}(?![\p{L}\p{N}])|\d[/-]\d|\d\.\d{1,2}\.\d|\d[年月日]/u.test(
      calendarText,
    )
  ) {
    return true;
  }
  const words = new Set(calendarText.toLowerCase().match(/\p{L}+/gu));
  for (const locale of dateLocales) {
    for (const month of ["long", "short"] as const) {
      const format = new Intl.DateTimeFormat(locale, { month, timeZone: "UTC" });
      for (let i = 0; i < 12; i++) {
        const name = format.format(Date.UTC(2000, i)).toLowerCase().replace(/\.$/u, "");
        if (words.has(name)) {
          return true;
        }
      }
    }
  }
  return false;
}

function statesNoteDay(text: string, day: string) {
  const [year, month, date] = day.split("-");
  const m = "0?" + Number(month);
  const d = "0?" + Number(date);
  const unambiguous = Number(date) > 12 || month === date;
  const numeric = unambiguous
    ? `${year}[-./]${m}[-./]${d}|${d}[-./]${m}[-./]${year}|${m}[-/]${d}[-/]${year}`
    : `${year}[-./]${m}[-./]${d}|${d}\\.${m}\\.${year}`;
  if (new RegExp(`(?<![\\p{L}\\d_/])(?:${numeric})(?![\\d_]|\\.md)`, "iu").test(text)) {
    return true;
  }
  if (!year || !text.includes(year)) {
    return false;
  }
  const instant = new Date(day);
  if (!Number.isFinite(instant.getTime())) {
    return false;
  }
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .replace(/(\d)(?:st|nd|rd|th)\b/gu, "$1")
      .replace(/(\d), (?=\d{4}\b)/gu, "$1 ")
      .replace(/[.\s-]+/gu, " ")
      .trim();
  const statement = normalize(text);
  for (const locale of dateLocales) {
    for (const dateStyle of ["long", "medium"] as const) {
      const value = new Intl.DateTimeFormat(locale, { dateStyle, timeZone: "UTC" }).format(instant);
      const needle = normalize(value);
      const offset = statement.indexOf(needle);
      if (
        offset >= 0 &&
        !/\d/u.test(statement[offset - 1] ?? "") &&
        !/\d/u.test(statement[offset + needle.length] ?? "")
      ) {
        return true;
      }
    }
  }
  return false;
}

export function dailyNoteClaims(sourcePath: string, learning: ResolvedImportLearning) {
  const day = /^(\d{4}-\d{2}-\d{2})(?:-[a-z0-9]+)*\.md$/u.exec(path.basename(sourcePath))?.[1];
  if (!day) {
    if (learning.items.some((item) => item.sourceRelativeDates)) {
      throw new Error("Source-relative dates require a dated daily note.");
    }
    return learning;
  }
  return sourceDatedClaims(day, learning, sourcePath);
}

export function sourceDatedClaims(
  day: string,
  learning: ResolvedImportLearning,
  sourceLabel: string,
) {
  const excerpt = learning.excerpt.replace(/\s+/gu, " ");
  const items = learning.items.filter((item) => {
    const text = item.text.trim().replace(/\s+/gu, " ");
    const supported = dateFields.every((field) => {
      const value = item[field];
      const relative = item.sourceRelativeDates?.[field];
      if (relative) {
        if (
          !value ||
          !validSourceDate(day) ||
          !relative.quote.trim() ||
          !relative.expression.trim() ||
          !learning.excerpt.includes(relative.quote) ||
          !relative.quote.includes(relative.expression)
        ) {
          return false;
        }
        if (!mentionsCalendarDate(relative.quote)) {
          return true;
        }
      }
      if (!value || value.slice(0, 10) !== day) {
        return true;
      }
      if (excerpt.includes(text)) {
        if (value.includes("T")) {
          const instants = text.match(/\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})/gu);
          if (instants) {
            return instants.some((stamp) => {
              const instant = stamp.replace(/T(\d{2}:\d{2})(?=Z|[+-])/u, "T$1:00");
              return validSourceDate(instant) && Date.parse(instant) === Date.parse(value);
            });
          }
          const midnightBound =
            (field === "valid_from" || field === "expires_at") &&
            /T00:00:00(?:\.0+)?Z$/u.test(value);
          if (!midnightBound && !text.includes(value.slice(11, 16))) {
            return false;
          }
        }
        if (statesNoteDay(text, day)) {
          const entry = /^(.+?)(?::|[–—]|\s-)[*_]*\s+(.+)$/u.exec(text);
          if (entry && statesNoteDay(entry[1]!, day) && mentionsCalendarDate(entry[2]!)) {
            return statesNoteDay(entry[2]!, day);
          }
          return true;
        }
      }
      return (
        field === "occurred_at" &&
        value === day &&
        learning.excerpt.split(/\r?\n/u).some((line) => {
          const entry = line.trim().replace(/\s+/gu, " ");
          return (
            entry.endsWith(text) &&
            entry.slice(0, -text.length).replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "") === day &&
            !mentionsCalendarDate(text)
          );
        })
      );
    });
    if (!supported && Object.values(item.sourceRelativeDates ?? {}).some(Boolean)) {
      throw new Error(
        `Invalid relative-date evidence for ${sourceLabel}. Check the resolved values and quote the relevant event exactly, using an expression found in that quote. This call saved no claims or checkpoints; correct and resubmit the whole batch.`,
      );
    }
    return supported;
  });
  return { ...learning, items };
}

type ImportItem = MemoryImportLearning["items"][number] & Pick<RememberItem, "kind">;
export type ResolvedImportLearning = Omit<MemoryImportLearning, "items"> & { items: ImportItem[] };
type ImportIdentity = Pick<ImportItem, "kind" | "subject" | "about" | "infer_subject" | "origin">;
type PendingDate = {
  settled?: false;
  number?: number;
  proposal?: ImportItem;
  excerptKey?: string;
  claim: string;
  subject: string;
  passage: string;
  span?: [number, number];
};
type SettledDate = {
  settled: true;
  number: number;
  identity: ImportIdentity;
  correction: string;
  claimId: string;
};

export type PendingImportDates = {
  coverage?: import("./memory-note-import.js").NoteImportCoverage;
  nextPendingNumber?: number;
  sourceHash?: string;
  pendingDates: (PendingDate | SettledDate)[];
  settledClaims: string[];
  excerpts?: Record<string, string>;
};

function importIdentity(item: ImportIdentity): ImportIdentity {
  return {
    kind: item.kind,
    ...(item.subject !== undefined && { subject: item.subject }),
    ...(item.about !== undefined && { about: item.about }),
    ...(item.infer_subject !== undefined && { infer_subject: item.infer_subject }),
    ...(item.origin !== undefined && { origin: item.origin }),
  };
}

function importCorrection(excerpt: string, item: ImportItem) {
  const { pending: _pending, sourceRelativeDates: _relative, ...claim } = item;
  return digest(canonical([excerpt, claim]));
}

export function correctImportDates(
  state: PendingImportDates,
  learning: MemoryImportLearning,
  supported: readonly number[] = [],
) {
  const used = new Set<number>();
  const alreadyKnown: string[] = [];
  const items = learning.items.flatMap<ImportItem>((item) => {
    if (item.pending === undefined) {
      if (!item.kind) {
        throw new Error("New import proposals require a kind.");
      }
      return [{ ...item, kind: item.kind }];
    }
    const prior = state.pendingDates.find((row) => row.number === item.pending);
    if (!prior || used.has(item.pending)) {
      throw new Error(
        "Unknown or repeated pending date number. Check this file’s pendingDates before correcting it.",
      );
    }
    const proposal = prior.settled ? prior.identity : prior.proposal;
    if (!proposal) {
      throw new Error(
        "This pending proposal needs its original wording and supporting passage before correction.",
      );
    }
    used.add(item.pending);
    const identity = importIdentity(proposal);
    for (const key of ["kind", "subject", "about", "infer_subject", "origin"] as const) {
      if (item[key] !== undefined && item[key] !== identity[key]) {
        throw new Error("A pending correction cannot change the original proposal’s identity.");
      }
    }
    const corrected = { ...item, ...identity };
    if (prior.settled) {
      if (importCorrection(learning.excerpt, corrected) !== prior.correction) {
        throw new Error(
          "This pending number is already settled. Retry its original correction or correct the published claim.",
        );
      }
      alreadyKnown.push(prior.claimId);
      return [];
    }
    const excerpt = prior.excerptKey && state.excerpts?.[prior.excerptKey];
    const supportedPassage = excerpt
      ? excerpt.includes(learning.excerpt) || learning.excerpt.includes(excerpt)
      : prior.span && state.sourceHash && supported.includes(item.pending);
    if (!supportedPassage) {
      throw new Error(
        "A pending correction must cite its original supporting passage or a passage within it.",
      );
    }
    return [corrected];
  });
  return { ...learning, items, alreadyKnown };
}

export function pendingImportDates(sourcePath: string, state: PendingImportDates) {
  const entries = [];
  for (const row of state.pendingDates) {
    if (row.settled) {
      continue;
    }
    entries.push({
      path: sourcePath,
      ...(row.number !== undefined && { number: row.number }),
      ...(row.proposal && { text: row.proposal.text }),
    });
  }
  return entries;
}

export async function reconcileImportDates(
  state: PendingImportDates,
  learning: ResolvedImportLearning,
  accepted: ResolvedImportLearning["items"],
  results: readonly RememberResult[],
  settled: Set<string>,
  resolveSubject: (query: string) => Promise<string>,
  start?: number,
) {
  const pending = state.pendingDates;
  const excerptKey = digest(learning.excerpt);
  const settle = (row: PendingDate | SettledDate, item: ImportItem, claimId: string) => {
    if (row.number === undefined) {
      pending.splice(pending.indexOf(row), 1);
    } else {
      pending[pending.indexOf(row)] = {
        number: row.number,
        settled: true,
        identity: importIdentity(item),
        correction: importCorrection(learning.excerpt, item),
        claimId,
      };
    }
  };
  const passage = digest(learning.excerpt.trim());
  const normalize = (text: string) =>
    text.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
  const span: [number, number] | undefined =
    start === undefined ? undefined : [start, start + Buffer.byteLength(learning.excerpt)];
  const rejected = learning.items.filter((item) => !accepted.includes(item));
  for (const [index, item] of [...accepted, ...rejected].entries()) {
    const result = results[index];
    if (item.pending !== undefined) {
      if (result) {
        const prior = pending.find((row) => row.number === item.pending);
        if (prior) {
          settle(prior, item, result.id);
        }
        settled.add(result.id);
      }
      continue;
    }
    if (result && settled.has(result.id)) {
      continue;
    }
    const named = item.subject?.trim();
    const page = named && (result ? (result.subjectId ?? named) : await resolveSubject(named));
    const subject = digest(
      JSON.stringify([item.kind, page, named ? undefined : item.about?.trim()]),
    );
    const text = normalize(item.text);
    const claim = digest(text);
    const phrase =
      result && learning.excerpt.includes(item.text.trim()) ? digest(item.text.trim()) : undefined;
    const matches = pending.filter((prior): prior is PendingDate => {
      if (prior.settled || prior.subject !== subject) {
        return false;
      }
      if (prior.passage === phrase) {
        return true;
      }
      if (prior.passage === passage) {
        return prior.claim === claim;
      }
      return Boolean(
        prior.claim === claim &&
        span &&
        prior.span &&
        ((prior.span[0] <= span[0] && span[1] <= prior.span[1]) ||
          (span[0] <= prior.span[0] && prior.span[1] <= span[1])),
      );
    });
    if (!result) {
      if (!matches.length) {
        const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(
          learning.excerpt,
        );
        const quoted = Array.from(sentences, (part) => part.segment.trim()).filter((sentence) =>
          normalize(sentence).includes(text),
        );
        const evidence = quoted.length === 1 ? digest(quoted[0]!) : passage;
        const number = state.nextPendingNumber ?? 1;
        state.nextPendingNumber = number + 1;
        if (!span) {
          (state.excerpts ??= {})[excerptKey] = learning.excerpt;
        }
        pending.push({
          number,
          proposal: item,
          ...(!span && { excerptKey }),
          claim,
          subject,
          passage: evidence,
          ...(span && { span }),
        });
      } else if (matches.length === 1 && !matches[0]!.proposal) {
        const number = state.nextPendingNumber ?? 1;
        state.nextPendingNumber = number + 1;
        if (!span) {
          (state.excerpts ??= {})[excerptKey] = learning.excerpt;
        }
        Object.assign(matches[0]!, {
          number,
          proposal: item,
          ...(!span && { excerptKey }),
          ...(span && { span }),
        });
      }
      continue;
    }
    const [match] = matches;
    if (
      match &&
      matches.length === 1 &&
      (result.status === "inserted" || match.passage === passage || match.passage === phrase)
    ) {
      settle(match, item, result.id);
    } else if (matches.length) {
      continue;
    }
    settled.add(result.id);
  }
  if (state.excerpts) {
    const retained = new Set(
      pending.flatMap((row) => (!row.settled && row.excerptKey ? [row.excerptKey] : [])),
    );
    for (const key of Object.keys(state.excerpts)) {
      if (!retained.has(key)) {
        delete state.excerpts[key];
      }
    }
    if (!retained.size) {
      delete state.excerpts;
    }
  }
}

function memoryImportReadRoot(workspace: string, file: string, tool: OpenClawPluginToolContext) {
  const permitted = [
    tool.fsPolicy?.root ?? workspace,
    ...(tool.fsPolicy?.readOnlyRoots ?? []),
  ].find((candidate) => {
    const relative = path.relative(candidate, file);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  });
  if (permitted) {
    return permitted;
  }
  if (!tool.fsPolicy?.workspaceOnly) {
    return path.parse(file).root;
  }
  throw new Error(
    "A configured memory folder is outside this chat’s file access. Run Learn from Memory in a private chat with access to that folder.",
  );
}

export function memoryImportWorkspaceDir(tool: OpenClawPluginToolContext) {
  return hasMemorySourceSelection(tool.toolBindings?.knowledge_scribe)
    ? (tool.workspaceDir ?? tool.fsPolicy?.root)
    : (tool.fsPolicy?.root ?? tool.workspaceDir);
}

export async function listMemoryImportPaths(
  tool: OpenClawPluginToolContext,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  const selection = tool.toolBindings?.knowledge_scribe;
  const sources = hasMemorySourceSelection(selection) ? selection.sources : undefined;
  const scanNotes = !sources || sources.includes("daily-notes");
  const fixedNames = !scanNotes && sources?.includes("memory-md") ? ["MEMORY.md"] : [];
  if (!scanNotes && !fixedNames.length) {
    return [];
  }
  const [
    { resolveMemorySearchSourceConfig },
    { listMemoryFiles, normalizeExtraMemoryPathEntries, shouldSkipMemorySearchPath },
    { getAgentWorkspaceAccess },
  ] = await Promise.all([
    import("openclaw/plugin-sdk/memory-core-host-runtime-core"),
    import("openclaw/plugin-sdk/memory-core-host-engine-fs"),
    import("openclaw/plugin-sdk/agent-workspace-runtime"),
  ]);
  const config = tool.getRuntimeConfig?.() ?? tool.runtimeConfig ?? tool.config ?? {};
  const settings = resolveMemorySearchSourceConfig(config, tool.agentId ?? "main");
  const workspaceHint = memoryImportWorkspaceDir(tool);
  const sandbox = tool.sandbox
    ? createSandboxMemoryDiscovery(tool, tool.sandbox, signal, workspaceHint)
    : undefined;
  const workspace = sandbox?.workspaceDir ?? workspaceHint;
  if (!workspace || (tool.sandboxed && !sandbox)) {
    return undefined;
  }
  memoryImportReadRoot(workspace, workspace, tool);
  const access = sandbox ? undefined : getAgentWorkspaceAccess(workspace, "memoryFiles");
  let files: string[] = [];
  if (scanNotes) {
    for (const entry of normalizeExtraMemoryPathEntries(workspace, settings.extraPaths)) {
      memoryImportReadRoot(workspace, entry.path, tool);
    }
    files = access?.memoryFiles
      ? await access.memoryFiles.listFiles(
          workspace,
          settings.extraPaths,
          settings.multimodal,
          undefined,
          settings.excludePaths,
        )
      : await listMemoryFiles(
          workspace,
          settings.extraPaths,
          settings.multimodal,
          undefined,
          settings.excludePaths,
          sandbox?.discovery,
        );
    if (files.some((file) => !file.toLowerCase().endsWith(".md"))) {
      throw new Error(
        "Some memory files aren’t text notes, so this import can’t copy every source. Keep Memory Core to search those memories.",
      );
    }
  }
  const fixedPaths = fixedNames
    .map((name) => path.join(workspace, name))
    .filter(
      (absPath) =>
        !files.includes(absPath) &&
        !shouldSkipMemorySearchPath({
          workspaceDir: workspace,
          absPath,
          excludePaths: settings.excludePaths,
        }),
    );
  if (fixedPaths.length) {
    const discovery = sandbox?.discovery ?? access?.memoryFiles?.maintenance;
    let entries: Array<{ name: string; isFile: boolean; isSymbolicLink: boolean }>;
    try {
      if (discovery) {
        entries = await discovery.listDirectory(workspace);
      } else if (access?.memoryFiles) {
        throw new Error("Could not list the selected memory files in the remote workspace.");
      } else {
        entries = await (await root(workspace)).list(".", { withFileTypes: true });
      }
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        ["ENOENT", "ENOTDIR", "not-found", "not-file"].includes(String(error.code))
      ) {
        entries = [];
      } else {
        throw error;
      }
    }
    files.push(
      ...fixedPaths.filter((file) =>
        entries.some(
          (entry) => entry.name === path.basename(file) && entry.isFile && !entry.isSymbolicLink,
        ),
      ),
    );
  }
  return files.flatMap((file) => {
    const absolute = sandbox ? sandbox.resolvePath(file) : file;
    const relative = sandbox
      ? path.posix.relative(sandbox.sourceRoot, absolute)
      : path.relative(workspace, absolute).split(path.sep).join("/");
    if (relative === "USER.md" || relative === "DREAMS.md" || relative === "dreams.md") {
      return [];
    }
    return [relative.startsWith("../") || path.isAbsolute(relative) ? absolute : relative];
  });
}

export async function selectedMemoryFiles(
  scope: unknown,
  listDaily: () => Promise<string[] | undefined>,
) {
  if (!hasMemorySourceSelection(scope)) {
    throw new Error("Provide the files to check for this file-only import.");
  }
  const notes = scope.sources.some((source) => source === "daily-notes" || source === "memory-md")
    ? await listDaily()
    : [];
  if (!notes) {
    throw new Error(
      "List the dated notes in the authorized workspace and pass their paths in check.files.",
    );
  }
  return [
    ...new Set([
      ...(scope.sources.includes("memory-md") ? ["MEMORY.md"] : []),
      ...notes.filter((file) =>
        scope.sources.includes(memoryImportSourceForPath(file) ?? "daily-notes"),
      ),
    ]),
  ].toSorted();
}

export async function selectedMemoryFilePage(
  scope: unknown,
  cursor: string | undefined,
  listDaily: () => Promise<string[] | undefined>,
) {
  const paths = (await selectedMemoryFiles(scope, listDaily)).filter(
    (sourcePath) => cursor === undefined || sourcePath > cursor,
  );
  const page = paths.slice(0, MEMORY_IMPORT_CHECK_LIMIT);
  return { paths: page, nextCursor: paths.length > page.length ? page.at(-1) : undefined };
}

type ImportFilePage = { offset: number; maxBytes: number };
type ImportFileResult = {
  path: string;
  sha256?: string;
  offset?: number;
  supported?: number[];
  prefixHash?: string;
  page?: { text: string; nextOffset: number; size: number };
};

function decodeImportPage(bytes: Buffer, offset: number, size: number, maxBytes: number) {
  const end = Math.min(bytes.length, maxBytes);
  for (let trim = 0; trim <= 3 && trim <= end; trim++) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, end - trim),
      );
      if (!text && offset < size) {
        continue;
      }
      return { text, nextOffset: offset + end - trim, size };
    } catch {}
  }
  throw new Error("The selected memory file is not valid UTF-8 text.");
}

type ImportSourceSpan = { number: number; span: [number, number] };

export async function resolveMemoryImportFile(
  file: { path: string; sha256?: string },
  tool: OpenClawPluginToolContext,
  signal?: AbortSignal,
  excerpt?: string,
  evidence: readonly ImportSourceSpan[] = [],
  page?: ImportFilePage,
  prefixEnd?: number,
): Promise<ImportFileResult | undefined> {
  const workspace = memoryImportWorkspaceDir(tool);
  if (tool.sandbox) {
    const { sourceRoot } = createSandboxMemoryDiscovery(tool, tool.sandbox, signal, workspace);
    const result = await tool.sandbox.run({
      argv: [
        "sh",
        "-c",
        `set -eu
case "$1" in /*) current=; rest=\${1#/} ;; *) current=.; rest=$1 ;; esac
while [ -n "$rest" ]; do
  case "$rest" in */*) part=\${rest%%/*}; rest=\${rest#*/} ;; *) part=$rest; rest= ;; esac
  [ -z "$part" ] && continue
  current="$current/$part"
  [ ! -L "$current" ] || exit 1
done
[ -e "$1" ] || exit 3
[ -f "$1" ] || exit 1
sha256sum < "$1"
if [ -n "$6" ]; then
  [ "$(wc -c < "$1")" -ge "$6" ] || exit 1
  head -c "$6" "$1" | sha256sum
fi
if [ "$2" = page ]; then
  wc -c < "$1"
  dd if="$1" bs=1 skip="$4" count="$5" 2>/dev/null | base64
  exit 0
fi
[ "$2" = hash ] || LC_ALL=C awk -v evidence="$3" '
  BEGIN { count = split(evidence, entries, ";")
    for (i = 1; i <= count; i++) {
      split(entries[i], bounds, ","); ids[i] = bounds[1]; starts[i] = bounds[2]; ends[i] = bounds[3] } }
  FILENAME == "-" { quote = quote sep $0; sep = "\\n"; next }
  { window = tail $0 "\\n"; scan = window; skipped = 0
    while (at = index(scan, quote)) {
      start = bytes - length(tail) + skipped + at - 1; end = start + length(quote)
      if (!found) { offset = start; found = 1 }
      for (i = 1; i <= count; i++)
        if (!matched[i] && ((starts[i] <= start && end <= ends[i]) ||
            (start <= starts[i] && ends[i] <= end))) { matched[i] = 1; hits++ }
      if (hits == count) exit
      skipped += at; scan = substr(scan, at + 1) }
    bytes += length($0) + 1
    tail = substr(window, length(window) - length(quote) + 2) }
  END { if (found) { print offset
      for (i = 1; i <= count; i++) if (matched[i]) print ids[i] }
    exit !found }' - "$1"`,
        "memory-import",
        path.posix.resolve(sourceRoot, file.path),
        page ? "page" : excerpt === undefined ? "hash" : "quote",
        evidence.map(({ number, span }) => [number, ...span].join(",")).join(";"),
        String(page?.offset ?? 0),
        String(page?.maxBytes ?? 0),
        prefixEnd === undefined ? "" : String(prefixEnd),
      ],
      input: excerpt,
      signal,
    });
    if (result.code === 3) {
      return undefined;
    }
    if (result.code !== 0) {
      throw new Error(
        `Could not verify the selected source or excerpt in the sandbox: ${file.path}`,
      );
    }
    const lines = result.stdout.trim().split(/\r?\n/u);
    const sum = lines.shift();
    const prefixHash = prefixEnd === undefined ? undefined : lines.shift()?.split(/\s+/, 1)[0];
    if (page) {
      const [size, ...encoded] = lines;
      return {
        path: file.path,
        sha256: sum?.split(/\s+/, 1)[0],
        ...(prefixHash && { prefixHash }),
        page: decodeImportPage(
          Buffer.from(encoded.join(""), "base64"),
          page.offset,
          Number(size),
          page.maxBytes,
        ),
      };
    }
    const [offset, ...supported] = lines;
    return {
      path: file.path,
      sha256: sum?.split(/\s+/, 1)[0],
      ...(prefixHash && { prefixHash }),
      ...(offset && { offset: Number(offset) }),
      ...(excerpt !== undefined && { supported: supported.map(Number) }),
    };
  }
  if (!workspace || tool.sandboxed) {
    return file;
  }
  const absolutePath = path.resolve(workspace, file.path);
  const rootPath = memoryImportReadRoot(workspace, absolutePath, tool);
  const { getAgentWorkspaceAccess } = await import("openclaw/plugin-sdk/agent-workspace-runtime");
  const access = getAgentWorkspaceAccess(workspace);
  let input: Buffer[] | ReturnType<typeof createReadStream>;
  if (access) {
    try {
      input = [await access.bridge.readFile({ filePath: absolutePath, cwd: workspace, signal })];
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        return undefined;
      }
      throw error;
    }
  } else {
    const opened = await openRootFile({
      rootPath,
      absolutePath,
      boundaryLabel: "Memory import workspace",
      rejectSymlinks: true,
      rejectHardlinks: true,
    });
    if (!opened.ok) {
      const error = "error" in opened ? opened.error : undefined;
      if (
        opened.reason === "path" &&
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        return undefined;
      }
      throw new Error(`Could not read Memory import file: ${file.path}`);
    }
    input = createReadStream(absolutePath, { fd: opened.fd, signal });
  }
  const pages: Buffer[] = [];
  const hash = createHash("sha256");
  const prefix = prefixEnd === undefined ? undefined : createHash("sha256");
  const needle = excerpt === undefined ? undefined : Buffer.from(excerpt);
  let tail: Buffer = Buffer.alloc(0);
  let offset: number | undefined;
  let size = 0;
  const supported = new Set<number>();
  for await (const bytes of input) {
    hash.update(bytes);
    if (prefix && size < prefixEnd!) {
      prefix.update(bytes.subarray(0, prefixEnd! - size));
    }
    if (page && size < page.offset + page.maxBytes && size + bytes.length > page.offset) {
      pages.push(
        bytes.subarray(
          Math.max(0, page.offset - size),
          Math.min(bytes.length, page.offset + page.maxBytes - size),
        ),
      );
    }
    if (needle && (offset === undefined || supported.size < evidence.length)) {
      const window = tail.length ? Buffer.concat([tail, bytes]) : bytes;
      for (let at = window.indexOf(needle); at >= 0; at = window.indexOf(needle, at + 1)) {
        const start = size - tail.length + at;
        const end = start + needle.length;
        offset ??= start;
        for (const { number, span } of evidence) {
          if ((span[0] <= start && end <= span[1]) || (start <= span[0] && span[1] <= end)) {
            supported.add(number);
          }
        }
        if (supported.size === evidence.length) {
          break;
        }
      }
      tail = window.subarray(Math.max(0, window.length - needle.length + 1));
    }
    size += bytes.length;
  }
  if (prefixEnd !== undefined && size < prefixEnd) {
    throw new Error("The selected memory source changed before its covered prefix.");
  }
  if (needle && offset === undefined) {
    throw new Error(
      `The excerpt does not occur in ${file.path}. Read that source and quote its own text.`,
    );
  }
  return {
    path: file.path,
    sha256: hash.digest("hex"),
    ...(prefix && { prefixHash: prefix.digest("hex") }),
    ...(page && { page: decodeImportPage(Buffer.concat(pages), page.offset, size, page.maxBytes) }),
    ...(needle && { offset, supported: [...supported] }),
  };
}

export async function verifyMemoryImportSource(
  tool: OpenClawPluginToolContext,
  file: { path: string; sha256?: string },
  excerpt: string | undefined,
  signal?: AbortSignal,
  evidence?: readonly ImportSourceSpan[],
  prefixEnd?: number,
) {
  if (
    excerpt !== undefined &&
    (!excerpt.trim() || Buffer.byteLength(excerpt) > REMEMBER_EXCERPT_MAX_BYTES)
  ) {
    throw new Error("Provide a nonempty verbatim excerpt within the Knowledge excerpt limit.");
  }
  if (
    (!tool.workspaceDir && !tool.fsPolicy?.root && !tool.sandbox) ||
    (tool.sandboxed && !tool.sandbox)
  ) {
    if (
      file.sha256 &&
      createHash("sha256")
        .update(excerpt ?? "")
        .digest("hex") !== file.sha256
    ) {
      throw new Error(
        "This workspace cannot verify the source bytes. Use save without a hash to retain the facts without a checkpoint, or quote the complete file matching its observed hash.",
      );
    }
    return {
      sha256: file.sha256,
      offset: file.sha256 ? 0 : undefined,
      supported: undefined,
      prefixHash: undefined,
    };
  }
  const found = await resolveMemoryImportFile(
    file,
    tool,
    signal,
    excerpt,
    evidence,
    undefined,
    prefixEnd,
  );
  if (!found) {
    throw new Error(`The selected file no longer exists: ${file.path}`);
  }
  const hash = found.sha256;
  if (file.sha256 !== undefined && file.sha256 !== hash) {
    throw new Error(`The selected source has changed. Check ${file.path} again before saving.`);
  }
  return found;
}

type SavedRow = Static<typeof LanceDbImportPage>["entries"][number];

function identify(row: SavedRow, vault: string, agent: string) {
  const textSha256 = digest(row.text);
  return {
    ...row,
    textSha256,
    ...memoryVersion(vault, agent, `lancedb:${row.id}`, textSha256, row.createdAt, row.category),
  };
}

type LanceDbMemorySource = ReturnType<typeof identify>;

type ImportReader = { read(cursor?: string, signal?: AbortSignal): Promise<unknown> };
function isImportReader(value: unknown): value is ImportReader {
  return isRecord(value) && typeof value.read === "function";
}

async function readPage(reader: ImportReader, cursor?: string, signal?: AbortSignal) {
  try {
    const page = await reader.read(cursor, signal);
    if (Check(LanceDbImportRecovery, page)) {
      return page;
    }
    if (
      Check(LanceDbImportPage, page) &&
      (!page.nextCursor || page.nextCursor !== cursor) &&
      page.entries.every(
        (row) => row.text.trim() && Number.isFinite(new Date(row.createdAt).getTime()),
      )
    ) {
      return page;
    }
  } catch {
    signal?.throwIfAborted();
  }
  return { lanceDbStatus: "failed" as const };
}

const IMPORT_PASSAGE_CHARS = 500;

function* savedMemoryParts(text: string) {
  if (
    text.length <= TEXT_PAGE_DEFAULT_CHARS &&
    Buffer.byteLength(text) <= REMEMBER_EXCERPT_MAX_BYTES
  ) {
    yield { offset: 0, body: text, range: {} };
    return;
  }
  function* passage(start: number, end: number, firstLine: number, lastLine: number) {
    for (let offset = start; offset < end;) {
      const window = truncateUtf16Safe(text.slice(offset, end), TEXT_PAGE_DEFAULT_CHARS);
      const body = truncateUtf8Prefix(window, REMEMBER_EXCERPT_MAX_BYTES);
      yield { offset, body, range: { start_line: firstLine, end_line: lastLine } };
      offset += body.length;
    }
  }
  let start = 0,
    firstLine = 1,
    line = 1;
  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/gu)) {
    if (match.index > start && match.index + match[0].length - start > IMPORT_PASSAGE_CHARS) {
      yield* passage(start, match.index, firstLine, line - 1);
      start = match.index;
      firstLine = line;
    }
    line++;
  }
  yield* passage(start, text.length, firstLine, line - 1);
}

const IMPORT_GROUP_LIMIT = 2048;

type SavedMemoryOriginal = { requestId: string; filename: string; text: string; sha256: string };

function* claimsFor(row: LanceDbMemorySource) {
  const last = row.text.trimEnd().length;
  const { requestId } = row;
  for (let offset = 0, number = 1; offset < row.text.length; number++) {
    const window = truncateUtf16Safe(
      row.text.slice(offset, offset + CLAIM_GROUP_ORIGINAL_BYTES + 1),
      CLAIM_GROUP_ORIGINAL_BYTES,
    );
    const text = truncateUtf8Prefix(window, CLAIM_GROUP_ORIGINAL_BYTES);
    const whole = text.length === row.text.length;
    const parts = [];
    for (const part of savedMemoryParts(text)) {
      if (!part.body.trim()) {
        continue;
      }
      const start = offset + part.offset;
      const id =
        start + part.body.length >= last
          ? requestId
          : publicationRequestId(JSON.stringify([requestId, start]));
      parts.push({ ...part, requestId: id });
    }
    const source = {
      text,
      requestId: whole
        ? requestId
        : publicationRequestId(JSON.stringify([requestId, "original", offset])),
      filename: whole ? "memory.txt" : `memory-${number}.txt`,
      sha256: whole ? row.textSha256 : digest(text),
    };
    yield { source, parts };
    offset += text.length;
  }
}

async function attachSavedMemory(
  runtime: StoreRuntime,
  access: VaultAccess,
  source: SavedMemoryOriginal,
  attribution: string,
  signal?: AbortSignal,
) {
  const bytes = Buffer.from(source.text);
  let original: AttachOutput | undefined;
  for (let offset = 0; offset < bytes.length; offset += ATTACHMENT_CHUNK_BYTES) {
    signal?.throwIfAborted();
    const chunk = bytes.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES);
    original = await runtime.client.call("attach", access, {
      requestId: source.requestId,
      expectedVaultId: runtime.vaultId,
      filename: source.filename,
      mediaType: "text/plain",
      attribution,
      offset,
      data: chunk.toString("base64"),
      final: offset + chunk.length === bytes.length,
    });
  }
  if (
    original?.state !== "complete" ||
    original.receivedBytes !== bytes.length ||
    original.evidence?.sha256 !== source.sha256
  ) {
    throw new Error("Knowledge couldn’t copy the entire memory. Try again.");
  }
  return original.evidence;
}

async function rowState(runtime: StoreRuntime, access: VaultAccess, requestId: string) {
  const { receipt } = await runtime.client.call("mutation", access, {
    requestId,
    includeFiles: false,
  });
  return receipt?.state;
}

async function publishPage(
  rows: LanceDbMemorySource[],
  record: (row: LanceDbMemorySource, unchanged: boolean) => Promise<void>,
  runtime: StoreRuntime,
  access: VaultAccess,
  signal?: AbortSignal,
) {
  const values: ClaimInput[] = [];
  const versions = new Map<LanceDbMemorySource, string>();
  let bytes = 0,
    originalBytes = 0;
  let fingerprint: string | undefined;
  async function flush() {
    if (!values.length) {
      return;
    }
    signal?.throwIfAborted();

    const receipts = await runtime.client.call("createClaims", access, {
      values,
      actor: "agent",
      memoryImportRows: Array.from(versions, ([{ requestId, path: rowPath, sha256 }, last]) => ({
        requestId,
        path: rowPath,
        sha256,
        partial: last !== requestId,
      })),
    });
    if (receipts.length !== values.length || receipts.some((r) => r.state !== "published")) {
      throw new Error("Knowledge couldn’t finish copying the selected memories. Try again.");
    }
    for (const [row, last] of versions) {
      if (last === row.requestId) {
        await record(row, false);
      }
    }
    versions.clear();
    values.length = 0;
    bytes = 0;
    originalBytes = 0;
  }
  for (const row of rows) {
    signal?.throwIfAborted();
    if ((await rowState(runtime, access, row.requestId)) === "published") {
      await record(row, true);
      continue;
    }
    const attribution = lanceDbImportAttribution(
      row.path,
      row.category,
      new Date(row.createdAt).toISOString(),
    );
    fingerprint ??= (await runtime.client.call("catalog", access)).ontologyFingerprint;
    const sources = [];
    for (const { source, parts } of claimsFor(row)) {
      const original = await attachSavedMemory(runtime, access, source, attribution, signal);
      sources.push({ original, parts, size: Buffer.byteLength(source.text) });
    }
    for (const { original, parts, size } of sources) {
      if (originalBytes + size > CLAIM_GROUP_ORIGINAL_BYTES) {
        await flush();
      }
      originalBytes += size;
      for (const { requestId, body, range } of parts) {
        const claim: ClaimInput = {
          requestId,
          expectedVaultId: runtime.vaultId,
          expectedOntologyFingerprint: fingerprint,
          title: truncateUtf16Safe(body.trim().replace(/\s+/gu, " "), 200),
          body,
          claim_kind:
            row.category === "preference" || row.category === "decision" ? row.category : "fact",
          assertion_origin: "source",
          attribution,
          evidence: [{ ...original, ...range }],
        };
        const n = Buffer.byteLength(JSON.stringify({ operation: "claim", input: claim }));
        if (values.length === IMPORT_GROUP_LIMIT || bytes + n > CLAIM_GROUP_ORIGINAL_BYTES) {
          await flush();
          originalBytes = size;
        }
        versions.set(row, requestId);
        values.push(claim);
        bytes += n;
      }
    }
  }
  await flush();
}

export async function importLanceDbMemories(
  tool: OpenClawPluginToolContext,
  runtime: StoreRuntime,
  access: VaultAccess,
  signal?: AbortSignal,
) {
  const reader = tool.toolBindings?.knowledge_memory_import_lancedb;
  const observe = tool.toolBindings?.knowledge_memory_import_progress;
  let saved = 0,
    alreadyKnown = 0;
  if (tool.sandboxed || tool.sandbox || !isImportReader(reader)) {
    return { completed: [], saved, alreadyKnown, lanceDbStatus: "unavailable" as const };
  }
  async function record(file: { path: string; sha256: string }, unchanged: boolean) {
    if (unchanged) {
      alreadyKnown++;
    } else {
      saved++;
    }
    if (typeof observe === "function") {
      await observe(
        { completed: [file.path], unchanged },
        { path: file.path, sha256: file.sha256, savedMemory: true },
      );
    }
  }
  const resumed = await runtime.enqueue(
    access.assertCurrent,
    () => runtime.client.call("resumeMemoryImport", access),
    { signal },
  );
  const recovered = new Set<string>();
  for (const row of resumed) {
    if (!row.partial) {
      recovered.add(row.requestId);
      await record(row, false);
    }
  }
  let cursor: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page = await readPage(reader, cursor, signal);
    if ("lanceDbStatus" in page) {
      return { completed: [], saved, alreadyKnown, lanceDbStatus: page.lanceDbStatus };
    }
    const rows = page.entries.map((row) => identify(row, runtime.vaultId, access.agentId));
    const fresh = rows.filter((row) => !recovered.has(row.requestId));
    if (fresh.length) {
      await runtime.enqueue(
        access.assertCurrent,
        () => publishPage(fresh, record, runtime, access, signal),
        { signal },
      );
    }
    cursor = page.nextCursor;
    if (cursor === undefined) {
      break;
    }
  }
  if (
    await runtime.enqueue(
      access.assertCurrent,
      () => runtime.client.call("memoryImportPending", access),
      { signal },
    )
  ) {
    return { completed: [], saved, alreadyKnown, lanceDbStatus: "incomplete" as const };
  }
  return { completed: ["lancedb"], saved, alreadyKnown };
}

function lanceDbImportAttribution(rowPath: string, category: string, date: string): string {
  const label = (ref: string, kind: string) => `${ref} (${kind}, saved ${date})`;
  const full = label(rowPath, category);
  if (Check(RememberInput.properties.attribution, full)) {
    return full;
  }
  const compact = `lancedb-sha256:${digest(rowPath.slice("lancedb:".length))}`;
  const ref = rowPath.length <= compact.length ? rowPath : compact;
  const shortened = label(ref, category);
  return Check(RememberInput.properties.attribution, shortened)
    ? shortened
    : label(ref, `category-sha256:${digest(category)}`);
}

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { loadRatchetSources, runPerFileCountRatchet } from "./lib/shrink-ratchet.mts";

// The Gateway owns usage, prompt size and cost facts (ui/AGENTS.md: the Gateway owns shared
// state). Control UI code that reads them off transcript rows rebuilds a server fact and drifts
// from it: #227821 (idle divider) and the context-growth panel broke on a zero-usage notice.
const BASELINE_PATH = "config/ui-server-owned-allowlist.txt";
const BASELINE_HEADER = [
  "# Control UI reads of usage and cost off transcript rows, per file.",
  "# Ratchet: counts may only shrink. Read the Gateway's projected fact or session row instead.",
  "# Remaining: the prompt-size estimate for replies saved without contextUsage (#173854); it goes",
  "# when every reply records contextUsage (follow-up f-reply-context-usage).",
  "# Format: repo-relative path, tab, positive count. Zero-count files are omitted.",
  "",
].join("\n");
// Chat reads transcript rows; other pages read their own protocol records (cron runs report
// provider usage names as real fields).
const PATHSPECS = ["ui/src/pages/chat", "ui/src/lib/chat"].flatMap((dir) => [
  `:(glob)${dir}/**/*.ts`,
  `:(glob)${dir}/**/*.tsx`,
]);
const EXCLUDE = [
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/*test-support*",
  "**/test-helpers/**",
  "ui/src/e2e/**",
].map((glob) => `:(exclude,glob)${glob}`);

const PATTERNS = [
  // Usage or cost read off a transcript row.
  /\b(?:message|msg|m|raw|record)\??\.(?:usage|cost)\b/gu,
  // Provider usage names the Gateway normalizes before chat history reaches a client.
  /\b(?:cache_read_input_tokens|cache_creation_input_tokens|input_tokens|output_tokens|prompt_tokens|completion_tokens|total_tokens)\b/gu,
];

export function countServerOwnedReads(source: string) {
  const text = source.replace(/^import\s[^;]*;/gmu, " ");
  return PATTERNS.reduce((sum, pattern) => sum + (text.match(pattern)?.length ?? 0), 0);
}

function collectCurrent(root: string, staged: boolean) {
  const files = execFileSync("git", ["ls-files", "-z", "--", ...PATHSPECS, ...EXCLUDE], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  const sources = staged
    ? loadRatchetSources(root, files)
    : new Map(
        files
          .filter((file) => fs.existsSync(path.join(root, file)))
          .map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]),
      );
  const counts = new Map<string, number>();
  for (const [file, source] of sources) {
    const count = countServerOwnedReads(source);
    if (count > 0) {
      counts.set(file, count);
    }
  }
  return counts;
}

export function main(root = process.cwd(), argv = process.argv.slice(2)) {
  return runPerFileCountRatchet(root, argv, {
    baselinePath: BASELINE_PATH,
    baselineHeader: BASELINE_HEADER,
    renameSourceRoots: ["ui/src"],
    collectCurrent: ({ staged }) => collectCurrent(root, staged),
    countAtRef: (ref, filePath) =>
      countServerOwnedReads(loadRatchetSources(root, [filePath], ref).get(filePath) ?? ""),
    messages: {
      increaseTitle: "Control UI reads of server-owned transcript facts exceed the allowlist:",
      expansionTitle: "The Control UI server-owned read allowlist may only shrink:",
      guidance:
        "Do not rebuild usage, prompt size or cost from transcript rows. Read the Gateway's fact (usage.contextUsage, the session row); if it is missing, add it at the Gateway.",
      countNoun: "reads",
      successTitle: "Control UI server-owned read ratchet OK",
    },
  });
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  process.exitCode = main();
}

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadRatchetSources, runPerFileCountRatchet } from "./lib/shrink-ratchet.mts";

const BASELINE_PATH = "config/docs-word-budget-baseline.txt";
const DOCS_WORD_CAP = 3000;
const DOCS_WORD_UNIT = 100;
const BASELINE_HEADER = [
  `# Docs pages over the ${DOCS_WORD_CAP}-word cap, in units of ${DOCS_WORD_UNIT} words (rounded up).`,
  "# Ratchet: counts may only shrink. New pages over the cap are not allowed.",
  "# After shrinking a page, run `pnpm docs:budget --prune`.",
  "# Format: repo-relative path, tab, positive count. Pages under the cap are omitted.",
  "",
].join("\n");
const EXEMPT_PREFIXES = [
  "docs/.generated/",
  "docs/.i18n/",
  "docs/internal/",
  "docs/maturity/",
  "docs/plugins/reference/",
  "docs/releases/",
];
const RELEASE_HISTORY =
  /^#{2,6} (?:history across releases|(?:release|version) history|changelog)\s*$|\bUnreleased \(main\)/imu;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

export function isBudgetedDocsPath(filePath: string) {
  return (
    filePath.startsWith("docs/") &&
    /\.mdx?$/u.test(filePath) &&
    !EXEMPT_PREFIXES.some((prefix) => filePath.startsWith(prefix)) &&
    !/(^|\/)(AGENTS|CLAUDE)\.md$/u.test(filePath)
  );
}

export function countDocsWordBudget(source: string) {
  const words = source.split(/\s+/u).filter(Boolean).length;
  return words > DOCS_WORD_CAP ? Math.ceil(words / DOCS_WORD_UNIT) : 0;
}

export function hasReleaseHistory(source: string) {
  return RELEASE_HISTORY.test(source);
}

export function main(root = process.cwd(), argv: string[] = process.argv.slice(2)) {
  const releaseHistoryPages = new Set<string>();
  function collectDocsWordBudget(options: { staged: boolean }) {
    const listed = execFileSync(
      "git",
      [
        "ls-files",
        "-z",
        ...(options.staged ? [] : ["--cached", "--others", "--exclude-standard"]),
        "--",
        "docs",
      ],
      { cwd: root, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER },
    );
    const filePaths = [...new Set(listed.split("\0"))].filter(isBudgetedDocsPath).toSorted();
    const sources = options.staged
      ? loadRatchetSources(root, filePaths)
      : filePaths
          .filter((filePath) => fs.existsSync(path.join(root, filePath)))
          .map((filePath): [string, string] => [
            filePath,
            fs.readFileSync(path.join(root, filePath), "utf8"),
          ]);
    const counts = new Map<string, number>();
    for (const [filePath, source] of sources) {
      if (hasReleaseHistory(source)) {
        releaseHistoryPages.add(filePath);
      }
      const count = countDocsWordBudget(source);
      if (count > 0) {
        counts.set(filePath, count);
      }
    }
    return counts;
  }

  const base = process.env.GITHUB_ACTIONS === "true" && process.env.CHECKOUT_BASE_SHA;
  const args = base && argv.length === 0 ? ["--base", base, "--no-merge-base"] : argv;
  const budgetExitCode = runPerFileCountRatchet(root, args, {
    baselinePath: BASELINE_PATH,
    baselineHeader: BASELINE_HEADER,
    renameSourceRoots: ["docs"],
    collectCurrent: collectDocsWordBudget,
    countAtRef(ref, filePath) {
      const source = execFileSync("git", ["show", `${ref}:${filePath}`], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return countDocsWordBudget(source);
    },
    messages: {
      increaseTitle: `Docs pages exceed the ${DOCS_WORD_CAP}-word budget (units of ${DOCS_WORD_UNIT} words):`,
      expansionTitle: "The docs word budget baseline may only shrink:",
      guidance:
        `Keep docs pages under ${DOCS_WORD_CAP} words (docs/AGENTS.md: Page Size and Content).\n` +
        "Edit the sentence that describes changed behavior instead of adding a paragraph, link the canonical page\n" +
        "instead of restating it, and move implementation detail to the scoped AGENTS.md next to the code.",
      countNoun: "hundred-word units",
      successTitle: "docs word budget OK",
    },
  });
  if (releaseHistoryPages.size === 0) {
    return budgetExitCode;
  }
  console.error(
    `Docs pages contain release history. Describe current behavior and leave history to docs/releases/:\n${[...releaseHistoryPages].map((filePath) => `  ${filePath}`).join("\n")}`,
  );
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}

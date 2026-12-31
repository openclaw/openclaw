import fs from "node:fs";
import { SANDBOX_DOC_PAGES } from "../src/agents/sandbox-docs.ts";

const listed = new Set(SANDBOX_DOC_PAGES.map(({ file }) => file));
const reference = fs.readFileSync("docs/gateway/configuration-reference.md", "utf8");
const table = /^\| Keys .*(?:\r?\n\|.*)+/m.exec(reference)?.[0] ?? "";
const pages = [...table.matchAll(/\]\(\/([^)#]+)/g)].map(([, page]) => `docs/${page}.md`);
if (pages.length === 0) {
  throw new Error("No linked pages found in the docs/gateway/configuration-reference.md table.");
}
const subpages = fs.globSync("docs/gateway/config*/*.md").map((file) => file.replaceAll("\\", "/"));
const problems = [
  ...[...listed].filter((file) => !fs.existsSync(file)).map((file) => `${file} does not exist`),
  ...[...pages, ...subpages]
    .filter((file) => !listed.has(file))
    .map((file) => `${file} is not listed`),
];
if (problems.length > 0) {
  console.error(`Update SANDBOX_DOC_PAGES in src/agents/sandbox-docs.ts:\n${problems.join("\n")}`);
  process.exitCode = 1;
}

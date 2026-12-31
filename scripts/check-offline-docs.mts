import fs from "node:fs";
import { SANDBOX_DOC_PAGES } from "../src/agents/sandbox-docs.ts";
import { createDocsPageResolver } from "./docs-link-audit.mts";
import { parseDocsDocument } from "./lib/docs-markdown.mjs";

const referenceFile = "docs/gateway/configuration-reference.md";
const listed = new Set(SANDBOX_DOC_PAGES.map(({ file }) => file));
const reference = fs.readFileSync(referenceFile, "utf8");
const table = /^\| Keys .*(?:\r?\n\|.*)+/m.exec(reference)?.[0] ?? "";
const rows = table.split(/\r?\n/).slice(2);
if (rows.length === 0) {
  throw new Error(`No page table found in ${referenceFile}.`);
}
const resolvePage = createDocsPageResolver();
const pages = new Set(
  rows.flatMap((row) => {
    const links: string[] = parseDocsDocument(row).links;
    if (links.length === 0) {
      throw new Error(`No link found in this row of ${referenceFile}: ${row}`);
    }
    return links.flatMap((link) => {
      const page = resolvePage(link, "/gateway/configuration-reference");
      return page ? [`docs/${page}`] : [];
    });
  }),
);
const subpages = fs
  .globSync(
    [...pages, "docs/gateway/configuration.md"].map(
      (page) => `${page.replace(/\.mdx?$/, "")}/**/*.md`,
    ),
  )
  .map((file) => file.replaceAll("\\", "/"));
const problems = [
  ...[...listed].filter((file) => !fs.existsSync(file)).map((file) => `${file} does not exist`),
  ...[...new Set([...pages, ...subpages])]
    .filter((file) => !listed.has(file))
    .map((file) => `${file} is not listed`),
];
if (problems.length > 0) {
  console.error(`Update SANDBOX_DOC_PAGES in src/agents/sandbox-docs.ts:\n${problems.join("\n")}`);
  process.exitCode = 1;
}

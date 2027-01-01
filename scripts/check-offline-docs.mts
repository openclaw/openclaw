import fs from "node:fs";
import { SANDBOX_DOC_PAGES } from "../src/agents/sandbox-docs.ts";

const missing = SANDBOX_DOC_PAGES.filter(({ file }) => !fs.existsSync(file));
if (missing.length > 0) {
  console.error(
    `Update SANDBOX_DOC_PAGES in src/agents/sandbox-docs.ts. Pages not found:\n${missing.map(({ file }) => file).join("\n")}`,
  );
  process.exitCode = 1;
}

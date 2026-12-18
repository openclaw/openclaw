import { parseArgs } from "node:util";
import { inventory, loadInventorySources } from "./database-worker-inventory.mjs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";

export function main(root = process.cwd(), staged = false) {
  try {
    inventory(root, loadInventorySources(root, staged));
    console.log("SQLite worker boundary check passed.");
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const { values } = parseArgs({ options: { staged: { type: "boolean" } } });
  process.exitCode = main(process.cwd(), values.staged);
}

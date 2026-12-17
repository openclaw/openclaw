#!/usr/bin/env -S node --import tsx
import { fileURLToPath } from "node:url";
import { isMainModule } from "../src/infra/is-main.ts";
import { writePackageDistInventoryForPublish } from "./lib/package-dist-inventory.ts";

if (isMainModule({ currentFile: fileURLToPath(import.meta.url), env: {} })) {
  await writePackageDistInventoryForPublish(process.cwd());
}

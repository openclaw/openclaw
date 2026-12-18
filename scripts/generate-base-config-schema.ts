#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { computeBaseConfigSchemaResponse } from "../src/config/schema-base.js";

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  computeBaseConfigSchemaResponse({
    generatedAt: "2026-05-05T00:00:00.000Z",
  });
  console.log("[base-config-schema] ok");
}

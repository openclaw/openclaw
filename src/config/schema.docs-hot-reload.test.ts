import fs from "node:fs";
import { expect, it } from "vitest";
import { buildConfigSchemaCore } from "./schema.js";
import { lookupConfigSchema } from "./schema.lookup.js";

it("lists accepted plugin settings as live config changes", () => {
  const doc = fs.readFileSync(
    new URL("../../docs/gateway/configuration/hot-reload.md", import.meta.url),
    "utf8",
  );
  const row = doc.split("\n").find((line) => /^\| Plugins\s+\|/.test(line));
  expect(row).toBeDefined();
  const paths = Array.from(row?.matchAll(/`([^`]+)`/g) ?? [], (match) => match[1] ?? "");
  expect(paths.length).toBeGreaterThan(0);
  const schema = buildConfigSchemaCore({ plugins: [], channels: [] });
  expect(lookupConfigSchema(schema, "plugins.enabled")).not.toBeNull();
  for (const path of paths) {
    expect(lookupConfigSchema(schema, path), path).not.toBeNull();
  }
});

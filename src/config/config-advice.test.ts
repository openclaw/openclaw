import { expect, it } from "vitest";
import { listDoctorDeprecationCompatRecords } from "../commands/doctor/shared/deprecation-compat.js";
import { LEGACY_CONFIG_MIGRATIONS_RUNTIME_RETIRED } from "../commands/doctor/shared/legacy-config-migrations.runtime.retired.js";
import { findLegacyConfigIssues } from "./legacy.js";
import { computeBaseConfigSchemaResponse } from "./schema-base.js";
import { lookupConfigSchema } from "./schema.lookup.js";

const identityConfig = { ui: { assistant: { name: "Example" } } };
const changes: string[] = [];
for (const migration of LEGACY_CONFIG_MIGRATIONS_RUNTIME_RETIRED) {
  migration.apply(structuredClone(identityConfig), changes);
}
const identityIssue = findLegacyConfigIssues(identityConfig).find(
  (issue) => issue.path === "ui.assistant",
);
const hints = [
  ...changes.map((text) => ["identity migration", text]),
  ["identity diagnostic", identityIssue?.message ?? ""],
  ...listDoctorDeprecationCompatRecords()
    .filter((record) =>
      ["doctor-memory-search-owner-consolidation", "doctor-session-typing-mode-owner"].includes(
        record.code,
      ),
    )
    .map((record) => [record.code, record.replacement]),
];
const schema = computeBaseConfigSchemaResponse();

it.each(hints)("recommends existing setting paths in %s", (_source, text) => {
  const paths = text.match(/\b(?:agents|memory)\.[\w.[\]<>-]+/gu) ?? [];
  expect(paths.length).toBeGreaterThan(0);
  for (const path of paths) {
    expect(lookupConfigSchema(schema, path.replaceAll("<id>", "worker")), path).not.toBeNull();
  }
});

it("rejects a retired roster path while accepting the current identity path", () => {
  expect(lookupConfigSchema(schema, "agents.list[].identity")).toBeNull();
  expect(lookupConfigSchema(schema, "agents.entries.worker.identity")).not.toBeNull();
});

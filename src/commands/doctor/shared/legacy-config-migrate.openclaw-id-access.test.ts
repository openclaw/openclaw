import { expect, it } from "vitest";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
import { migrateLegacyConfigForTest as migrate } from "./legacy-config-migrate.apply.test-support.js";

it.each([
  {
    name: "the allowlist entry OpenClaw ID activation added",
    plugins: { allow: ["browser", "openclaw-id-access", "telegram"] },
    expected: { allow: ["browser", "telegram"] },
  },
  {
    name: "deny, disabled entry, and spelling variants",
    plugins: {
      allow: ["browser"],
      deny: [" OpenClaw-ID-Access ", "telegram"],
      entries: {
        "openclaw-id-access": { enabled: false },
        "OpenClaw-ID-Access": { enabled: true },
        browser: { enabled: true, config: { headless: true } },
      },
    },
    expected: {
      allow: ["browser"],
      deny: ["telegram"],
      entries: { browser: { enabled: true, config: { headless: true } } },
    },
  },
])("removes retired Access plugin policy: $name", ({ plugins, expected }) => {
  const raw = { meta: { migrations: { skillWorkshopPlugin: true } }, plugins };
  expect(findLegacyConfigIssues(raw).map((issue) => issue.path)).toContain("plugins");
  const res = migrate(raw);
  expect(res.config?.plugins).toEqual(expected);
  expect(res.changes.join("\n")).toContain("the Access page is part of the Control UI");
  expect(migrate(res.config)).toEqual({ config: null, changes: [] });
});

it("leaves plugin policy without the Access plugin unchanged", () => {
  const raw = {
    meta: { migrations: { skillWorkshopPlugin: true } },
    plugins: { allow: ["browser"], deny: ["telegram"] },
  };
  expect(findLegacyConfigIssues(raw)).toEqual([]);
  expect(migrate(raw)).toEqual({ config: null, changes: [] });
});

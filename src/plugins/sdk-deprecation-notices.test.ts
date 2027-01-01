import { expect, it } from "vitest";
import { recordPluginSdkDeprecatedImport } from "./sdk-deprecated-imports.js";
import { buildPluginSdkDeprecationNotices } from "./sdk-deprecation-notices.js";
import { recordPluginSdkDeprecationUsage } from "./sdk-deprecation-usage.js";

it("presents recorded members, replacement hints, and their approved final compatibility day", () => {
  recordPluginSdkDeprecationUsage(
    "notice-synthetic",
    "dated-family:getSessionEntry",
    "getSessionEntry",
    "getSessionEntryAsync",
    "2026-10-01",
  );
  expect(buildPluginSdkDeprecationNotices("notice-synthetic")).toEqual([
    {
      code: "deprecated-sdk-api",
      severity: "info",
      message: "Uses older OpenClaw APIs. Migration date: Oct 1, 2026. Check for a plugin update.",
      removalDate: "2026-10-01",
      migrationGuideUrl: "https://docs.openclaw.ai/plugins/sdk-migration/how-to-migrate",
      apis: [
        {
          id: "dated-family:getSessionEntry",
          displayName: "getSessionEntry",
          replacement: "getSessionEntryAsync",
          removeAfter: "2026-10-01",
        },
      ],
    },
  ]);
  expect(buildPluginSdkDeprecationNotices("notice-unused")).toEqual([]);
});

it("keeps the earliest announced retirement visible alongside undated APIs", () => {
  const pending = "openclaw/plugin-sdk/agent-runtime";
  recordPluginSdkDeprecatedImport("notice-mixed", pending);
  const [notice] = buildPluginSdkDeprecationNotices("notice-mixed");
  expect(notice).not.toHaveProperty("removalDate");
  expect(notice?.apis).toMatchObject([{ id: pending }]);
  expect(notice?.apis[0]).not.toHaveProperty("removeAfter");
  recordPluginSdkDeprecationUsage(
    "notice-mixed",
    "session-store:getSessionEntry",
    "getSessionEntry",
    "getSessionEntryAsync",
    "2026-10-01",
  );
  const [pendingNotice] = buildPluginSdkDeprecationNotices("notice-mixed");
  expect(pendingNotice).not.toHaveProperty("removalDate");
  expect(pendingNotice?.message).toBe("Uses older OpenClaw APIs. Check for a plugin update.");
  recordPluginSdkDeprecationUsage("notice-mixed", "later", "later", "current", "2027-03-31");
  recordPluginSdkDeprecationUsage("notice-mixed", "sooner", "sooner", "current", "2026-12-31");
  expect(buildPluginSdkDeprecationNotices("notice-mixed")).toMatchObject([
    {
      removalDate: "2026-12-31",
      message: expect.stringContaining("Migration date: Dec 31, 2026"),
    },
  ]);
});

it("uses registry metadata only for deprecated subpaths and does not invent an undated deadline", () => {
  recordPluginSdkDeprecatedImport("notice-subpaths", "openclaw/plugin-sdk/session-store-runtime");
  expect(buildPluginSdkDeprecationNotices("notice-subpaths")).toEqual([]);
  recordPluginSdkDeprecatedImport("notice-subpaths", "@openclaw/plugin-sdk/tool-plugin.js");
  recordPluginSdkDeprecatedImport("notice-subpaths", "openclaw/plugin-sdk/tool-plugin");
  expect(buildPluginSdkDeprecationNotices("notice-subpaths")).toEqual([
    {
      code: "deprecated-sdk-api",
      severity: "info",
      message: "Uses older OpenClaw APIs. Check for a plugin update.",
      migrationGuideUrl: "https://docs.openclaw.ai/plugins/sdk-migration/how-to-migrate",
      apis: [
        {
          id: "openclaw/plugin-sdk/tool-plugin",
          displayName: "openclaw/plugin-sdk/tool-plugin",
          replacement: expect.stringContaining("nonexecuting static metadata replacement"),
        },
      ],
    },
  ]);
});

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withEnv, withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, it } from "vitest";
import { redactOtelAttributes } from "./service-attributes.js";
import { normalizeOtelContentValue } from "./service-content-normalization.js";

it("retains built-in credential masking in attributes and captured content with custom patterns", async () => {
  await withTempDir("otel-redaction-", async (dir) => {
    const configPath = join(dir, "openclaw.json");
    await writeFile(configPath, JSON.stringify({ logging: { redactPatterns: ["sk-.*"] } }));
    withEnv({ OPENCLAW_CONFIG_PATH: configPath }, () => {
      const text = "openclaw --token=fake-otel-token";
      const expected = "openclaw --token=***";
      expect(redactOtelAttributes({ "openclaw.error": text })).toEqual({
        "openclaw.error": expected,
      });
      expect(normalizeOtelContentValue({ command: text })).toBe(
        JSON.stringify({ command: expected }),
      );
    });
  });
});

import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  executeSystemAgentOperation,
  parseSystemAgentOperation,
} from "../../system-agent/operations.js";
import { createSystemAgentTestRuntime } from "../../system-agent/system-agent.runtime.test-support.js";
import { resolveOpenClawReferencePaths } from "../docs-path.js";
import { createSystemAgentTool } from "./system-agent-tool.js";

vi.mock("../docs-path.js", async (original) => ({
  ...(await original<typeof import("../docs-path.js")>()),
  resolveOpenClawReferencePaths: vi.fn(),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let docsPath: string;

async function writePage(route: string, content: string) {
  const file = path.join(docsPath, route);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

async function docs(args: Record<string, unknown>) {
  const result = await createSystemAgentTool({ surface: "gateway" }).execute("docs", {
    action: "docs",
    ...args,
  });
  return result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

beforeEach(async () => {
  docsPath = tempDirs.make("openclaw-docs-tool-");
  vi.mocked(resolveOpenClawReferencePaths).mockResolvedValue({ docsPath, sourcePath: null });
  await writePage(
    "docs.json",
    JSON.stringify({
      navigation: {
        languages: [
          {
            language: "en",
            tabs: [
              {
                groups: [
                  {
                    pages: [
                      "cli/doctor",
                      "help/long",
                      "help/link",
                      "help/directory/page",
                      "help/mdx",
                      "help/web-only",
                      ...Array.from({ length: 10 }, (_, i) => `help/result-${i}`),
                    ],
                  },
                ],
              },
            ],
          },
          { language: "pt", tabs: [{ pages: ["pt/cli/doctor"] }] },
        ],
      },
    }),
  );
  await writePage("cli/doctor.md", "# Doctor\nUse `openclaw doctor --lint` to inspect findings.\n");
  await writePage("help/mdx.mdx", "# MDX help\nPublished MDX guidance.\n");
  await writePage("help/long.md", "# Long\n" + "🦞".repeat(4_000) + "HIDDEN_TAIL");
  await writePage("internal/secret.md", "PRIVATE_CANARY");
  await writePage("unpublished.md", "PRIVATE_CANARY");
  await writePage("pt/cli/doctor.md", "PRIVATE_CANARY");
  const outside = tempDirs.make("openclaw-docs-outside-");
  await fs.writeFile(path.join(outside, "page.md"), "PRIVATE_CANARY");
  await fs.symlink(path.join(outside, "page.md"), path.join(docsPath, "help/link.md"));
  await fs.symlink(outside, path.join(docsPath, "help/directory"), "dir");
  for (let i = 0; i < 10; i++) {
    await writePage(`help/result-${i}.md`, `# Result ${i}\nneedle guidance\n`);
  }
});

describe("built-in agent bundled docs", () => {
  it("executes a CLI docs command as a read-only operation", async () => {
    const { runtime, lines } = createSystemAgentTestRuntime();
    const result = await executeSystemAgentOperation(
      parseSystemAgentOperation("read docs cli/doctor"),
      runtime,
    );
    expect(result).toEqual({ applied: false });
    expect(lines.join("\n")).toContain("Use `openclaw doctor --lint` to inspect findings.");
  });
  it("searches public English docs, then reads the returned route without proposing a change", async () => {
    const result = await docs({ query: "doctor findings" });
    expect(result).toContain("cli/doctor");
    expect(result).toContain("https://docs.openclaw.ai/cli/doctor");
    const page = await docs({ path: "cli/doctor" });
    expect(page).toContain("Use `openclaw doctor --lint` to inspect findings.");
    expect(page).not.toContain("needs-approval");
    expect(await docs({ path: "help/mdx" })).toContain("Published MDX guidance.");
  });

  it("bounds results and page text without splitting UTF-16 characters", async () => {
    const results = await docs({ query: "needle" });
    expect(results.match(/https:\/\/docs\.openclaw\.ai\/help\/result-/g)).toHaveLength(8);
    const page = await docs({ path: "help/long" });
    expect(page).toContain("truncated");
    expect(page).not.toContain("HIDDEN_TAIL");
    expect(page.length).toBeLessThan(6_300);
    expect(page.isWellFormed()).toBe(true);
  });

  it("never returns private, unpublished, localized, or escaped file content", async () => {
    for (const route of [
      "../outside",
      "/etc/passwd",
      "cli/../../unpublished",
      "cli\\doctor",
      "internal/secret",
      "unpublished",
      "pt/cli/doctor",
      "help/link",
      "help/directory/page",
      "cli/%2e%2e/secret",
      "AGENTS",
      "help/web-only",
    ]) {
      const result = await docs({ path: route });
      expect(result, route).not.toContain("PRIVATE_CANARY");
      expect(result, route).toMatch(/not available|invalid docs route/i);
    }
    expect(await docs({ query: "PRIVATE_CANARY" })).toContain("No matching");
  });

  it.each([{}, { query: "doctor", path: "cli/doctor" }, { query: " " }, { path: "" }])(
    "requires exactly one nonempty query or path: %j",
    async (args) => {
      await expect(docs(args)).rejects.toThrow("exactly one");
    },
  );

  it("reports unavailable bundled docs without falling back to another filesystem root", async () => {
    vi.mocked(resolveOpenClawReferencePaths).mockResolvedValue({
      docsPath: null,
      sourcePath: null,
    });
    expect(await docs({ path: "cli/doctor" })).toContain("not available");
  });
});

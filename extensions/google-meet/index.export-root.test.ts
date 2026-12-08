import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { stubMeetArtifactsApi } from "./src/test-support/fixtures.test-helpers.js";
import { getMeetTool, setupGoogleMeetPlugin } from "./src/test-support/plugin-harness.js";

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: vi.fn(async (params: { url: string; init?: RequestInit }) => ({
    response: await fetch(params.url, params.init),
    release: vi.fn(async () => {}),
  })),
}));

describe("google_meet export in a workspace-only run", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  let rawTempDir: string;
  let tempDir: string;
  let workspace: string;

  beforeEach(() => {
    // macOS temp paths have a second spelling (/var vs /private/var); the model may use either.
    rawTempDir = tempDirs.make("openclaw-google-meet-export-root-");
    tempDir = realpathSync(rawTempDir);
    workspace = path.join(tempDir, "workspace");
    mkdirSync(workspace);
    stubMeetArtifactsApi();
  });

  afterEach(() => vi.unstubAllGlobals());

  afterAll(() => {
    vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
    vi.resetModules();
  });

  const exportBundle = (params: Record<string, unknown>) =>
    getMeetTool(
      setupGoogleMeetPlugin(
        plugin,
        {},
        {
          toolContext: {
            fsPolicy: { workspaceOnly: true, root: workspace },
            workspaceDir: path.join(tempDir, "agent-workspace"),
          },
        },
      ),
    ).execute("id", {
      action: "export",
      accessToken: "token",
      expiresAt: Date.now() + 120_000,
      meeting: "abc-defg-hij",
      ...params,
    });

  it("refuses an outputDir outside the session root without writing", async () => {
    for (const outputDir of [path.join(tempDir, "outside"), path.join("..", "outside")]) {
      const refused = await exportBundle({ outputDir, zip: true });
      expect(refused.details.error).toContain("outside workspace root");
    }
    expect(readdirSync(tempDir)).toEqual(["workspace"]);
    expect(readdirSync(workspace)).toEqual([]);
  });

  it("writes relative, absolute and default outputDirs under the session root", async () => {
    const result = await exportBundle({ outputDir: "meet-export", zip: true });
    const manifestFile = path.join(workspace, "meet-export", "manifest.json");
    expect(result.details.files).toContain(manifestFile);
    expect(result.details.zipFile).toBe(path.join(workspace, "meet-export.zip"));
    expect(existsSync(manifestFile)).toBe(true);

    await exportBundle({ outputDir: path.join(rawTempDir, "workspace", "meet-abs") });
    expect(existsSync(path.join(workspace, "meet-abs", "manifest.json"))).toBe(true);

    const defaultManifest = (await exportBundle({})).details.files?.at(-1) ?? "";
    expect(path.dirname(path.dirname(defaultManifest))).toBe(workspace);
    expect(existsSync(defaultManifest)).toBe(true);
  });
});

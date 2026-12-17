import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatExtraPaths, syncMemoryWithProgress } from "./cli-runtime-common.js";

describe("formatExtraPaths", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("prints evergreen policy with and without a glob pattern", () => {
    vi.stubEnv("OPENCLAW_HOME", path.resolve("openclaw-home-fixture"));
    const workspaceDir = path.resolve("openclaw-format-fixture");
    expect(
      formatExtraPaths(workspaceDir, [
        { path: "reference", evergreen: true },
        { path: "notes", pattern: "runbooks/**/*.md", evergreen: true },
      ]),
    ).toEqual([
      `${path.join(workspaceDir, "reference")} (evergreen)`,
      `${path.join(workspaceDir, "notes")} (pattern: runbooks/**/*.md, evergreen)`,
    ]);
  });
});

describe("syncMemoryWithProgress", () => {
  const originalIsTTY = process.stderr.isTTY;
  afterEach(() => {
    vi.restoreAllMocks();
    process.stderr.isTTY = originalIsTTY;
  });

  async function runSync(params: { elapsed?: boolean; isTTY: boolean }): Promise<string> {
    process.stderr.isTTY = params.isTTY;
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    await syncMemoryWithProgress({
      sync: async ({ progress }) => {
        progress?.({ completed: 1, total: 2, label: "Indexing memory files…" });
        progress?.({ completed: 2, total: 2, label: "Indexing memory files…" });
      },
      options: { force: true, verbose: true },
      elapsed: params.elapsed,
    });
    return writes.join("");
  }

  it("prints progress lines with elapsed and eta when stderr is not a TTY and elapsed is requested", async () => {
    const output = await runSync({ elapsed: true, isTTY: false });
    expect(output).toMatch(/Indexing memory files… · elapsed \d+:\d{2} · eta \d+:\d{2} 50%/u);
  });

  it("stays silent when stderr is not a TTY and elapsed is not requested", async () => {
    expect(await runSync({ isTTY: false })).toBe("");
  });
});

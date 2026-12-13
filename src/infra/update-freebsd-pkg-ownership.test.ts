import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nextEventLoopTurn } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as exec from "../process/exec.js";
import {
  pkgOwnerQuery,
  pkgQueryResult as result,
} from "./update-freebsd-pkg-ownership.test-support.js";
import { UpdatePreMutationError } from "./update-pre-mutation-error.js";
import {
  createSystemPackageOwnershipInspection,
  withSystemPackageOwnershipRun as runUpdate,
} from "./update-system-package-ownership.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => vi.spyOn(process, "platform", "get").mockReturnValue("freebsd"));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
function fixture(owned: string[] = [], timeout = 100) {
  const onWarning = vi.fn();
  const query = vi.spyOn(exec, "runCommandBuffered").mockImplementation(pkgOwnerQuery(owned));
  const inspection = createSystemPackageOwnershipInspection(timeout, { onWarning });
  return { query, onWarning, inspect: inspection.assertUnowned };
}
function expectWarning(onWarning: ReturnType<typeof vi.fn>, text: string) {
  expect(onWarning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(text));
  expect(onWarning.mock.calls[0]?.[0]).not.toMatch(
    /private database|private configuration|\/fixture|private path|fixture-secret|PRIVATE_CUSTOM_CODE/u,
  );
}
async function inspectTwice(inspect: ReturnType<typeof fixture>["inspect"]) {
  await expect(inspect("/fixture/openclaw")).resolves.toBeUndefined();
  await expect(inspect("/another/root")).resolves.toBeUndefined();
}
it("asks a non-bootstrap, alias-pinned pkg which about each root", async () => {
  const { inspect, query } = fixture([], 321);
  await inspectTwice(inspect);
  await inspect("/fixture/openclaw");
  expect(query).toHaveBeenCalledTimes(2);
  expect(query).toHaveBeenNthCalledWith(
    1,
    ["/usr/sbin/pkg", "-N", "which", "-q", "/fixture/openclaw", "/fixture/openclaw/package.json"],
    {
      timeoutMs: expect.any(Number),
      env: { ALIAS: "which=which", PKG_ENABLE_PLUGINS: "no" },
      maxOutputBytes: 64 * 1024,
    },
  );
  expect(query.mock.calls[0]?.[1]?.timeoutMs).toBeLessThanOrEqual(321);
});
it.each(["ENOENT", "EACCES", "timeout"])("reuses %s failures", async (code) => {
  for (const platform of ["linux", "freebsd"] as const) {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const { onWarning, query } = fixture();
    query.mockClear().mockResolvedValue(
      result("", {
        code: null,
        termination: code === "timeout" ? "timeout" : "error",
        error: Object.assign(new Error("backend failed"), { code }),
      }),
    );
    const inspect = () => createSystemPackageOwnershipInspection(100, { onWarning });
    const phase = () => inspect().assertUnowned("/fixture/root");
    await runUpdate(async () => {
      for (let index = 0; index < 5; index++) {
        await phase();
      }
      await inspect().assertEntryUnowned("/fixture/later");
    });
    expect(query).toHaveBeenCalledOnce();
    expect(onWarning).toHaveBeenCalledTimes(code === "ENOENT" ? 0 : 1);
    if (code !== "ENOENT") {
      expectWarning(onWarning, "Continuing without verified system-package ownership");
    }
    query.mockResolvedValue(result("openclaw\n"));
    await expect(runUpdate(phase)).rejects.toMatchObject({ owned: true });
    expect(query).toHaveBeenCalledTimes(2);
  }
});
it("retains the pre-mutation error contract for a positive linux owner", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const { inspect, onWarning } = fixture(["/fixture/openclaw/package.json"]);
  const failure = inspect("/fixture/openclaw");
  await expect(failure).rejects.toBeInstanceOf(UpdatePreMutationError);
  await expect(failure).rejects.toMatchObject({
    name: "UpdatePreMutationError",
    reason: "pacman-owned-install",
    owned: true,
  });
  expect(onWarning).not.toHaveBeenCalled();
});
it.each(["directory", "file", "root"] as const)("resolves %s ownership aliases", async (kind) => {
  const base = await fs.realpath(dirs.make("pkg-alias-"));
  const root = path.join(base, "root");
  const alias = path.join(base, "alias");
  await fs.mkdir(root, { recursive: true });
  let candidate = root;
  let registered: string;
  if (kind === "directory") {
    // pkg matches literally: an install reached through an alias is still asked canonically.
    await fs.symlink(root, alias, "dir");
    candidate = alias;
    registered = path.join(root, "package.json");
  } else if (kind === "file") {
    await fs.writeFile(path.join(root, "openclaw.mjs"), "fixture");
    await fs.symlink(path.join(root, "openclaw.mjs"), alias);
    registered = alias;
  } else {
    const indirect = path.join(base, "indirect");
    await fs.mkdir(indirect);
    await fs.symlink(root, path.join(indirect, "openclaw"), "dir");
    await fs.symlink(indirect, alias, "dir");
    candidate = path.join(alias, "openclaw");
    registered = path.join(indirect, "openclaw");
  }
  const pending = fixture([registered], 1000).inspect(candidate);
  if (kind === "file") {
    await pending;
  } else {
    await expect(pending).rejects.toMatchObject({ reason: "pkg-owned-install" });
  }
});
it("warns after a config error with exit 0 without private details", async () => {
  const { inspect, onWarning, query } = fixture();
  query.mockResolvedValue(result("", { stderr: Buffer.from("pkg: private configuration\n") }));
  await expect(inspect("/fixture/openclaw")).resolves.toBeUndefined();
  expectWarning(onWarning, "The FreeBSD pkg owner query failed.");
});
it.each(["query", "realpath"] as const)(
  "warns after the synchronous %s deadline",
  async (stage) => {
    const { inspect, query, onWarning } = fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    query.mockImplementation(async () => {
      if (stage === "query") {
        clock.mockReturnValue(now + 101);
      }
      return result("", { code: 1 });
    });
    const canonical = vi.spyOn(fs, "realpath").mockImplementation(async (file) => {
      if (stage === "realpath") {
        clock.mockReturnValue(now + 101);
      }
      return String(file);
    });
    await inspectTwice(inspect);
    expectWarning(onWarning, "did not finish within 100 ms");
    // Observe any rejection orphaned by deadline admission; later roots are not asked.
    await nextEventLoopTurn();
    expect(query).toHaveBeenCalledOnce();
    expect(canonical).toHaveBeenCalled();
  },
);
it("caps the inspection independently of a long installation timeout", async () => {
  const { query, onWarning } = fixture([], 20 * 60_000);
  query.mockImplementation(() => new Promise<never>(() => {}));
  vi.spyOn(fs, "realpath").mockImplementation(async (file) => String(file));
  vi.useFakeTimers();
  const inspect = () => createSystemPackageOwnershipInspection(20 * 60_000, { onWarning });
  await runUpdate(async () => {
    const pending = inspect().assertUnowned("/fixture/root");
    await Promise.all([pending, vi.advanceTimersByTimeAsync(30_000)]);
    await inspect().assertUnowned("/fixture/root");
  });
  expectWarning(onWarning, "did not finish within 30000 ms");
  expect(query).toHaveBeenCalledOnce();
  expect(query.mock.calls[0]?.[1]?.timeoutMs).toBeLessThanOrEqual(30_000);
});

// A fake pacman on PATH: the inventory listing has `FAKE_PACMAN_FILES` entries,
// and the owner query follows pacman's exit status and C-locale messages.
const FAKE_PACMAN = `#!/bin/sh
if [ -n "$FAKE_PACMAN_ERROR" ]; then
  echo "error: failed to initialize alpm library:" >&2
  echo "(could not find or read directory)" >&2
  exit 1
fi
case "$1" in
  -Qql)
    awk -v n="$FAKE_PACMAN_FILES" 'BEGIN { for (i = 0; i < n; i++) printf "/usr/share/fake/%d/file-with-a-longer-name\\n", i }'
    [ -n "$FAKE_PACMAN_OWNED" ] && echo "$FAKE_PACMAN_OWNED"
    exit 0 ;;
  -Qqo)
    shift
    echo "warning: database file for 'core' does not exist (use '-Sy' to download)" >&2
    missing=0
    for file in "$@"; do
      if [ "$file" = "$FAKE_PACMAN_OWNED" ]; then
        echo openclaw
      else
        echo "error: No package owns $file" >&2
        missing=$((missing + 1))
      fi
    done
    exit "$missing" ;;
esac
exit 2
`;
async function pacmanFixture(env: Record<string, string> = {}) {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const base = await fs.realpath(dirs.make("pacman-owner-"));
  const bin = path.join(base, "bin");
  const root = path.join(base, "lib", "node_modules", "openclaw");
  await fs.mkdir(bin);
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "package.json"), "{}");
  await fs.writeFile(path.join(bin, "pacman"), FAKE_PACMAN, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`);
  vi.stubEnv("FAKE_PACMAN_FILES", "10");
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value);
  }
  const onWarning = vi.fn();
  const inspect = (file = root) =>
    createSystemPackageOwnershipInspection(10_000, { onWarning }).assertUnowned(file);
  return { inspect, onWarning, bin, root };
}
it.runIf(process.platform !== "win32")(
  "accepts an unowned root on a system whose full pacman inventory has 412,494 files",
  async () => {
    const { inspect, onWarning } = await pacmanFixture({ FAKE_PACMAN_FILES: "412494" });
    await expect(inspect()).resolves.toBeUndefined();
    expect(onWarning).not.toHaveBeenCalled();
  },
);
it.runIf(process.platform !== "win32")("refuses a pacman-owned root", async () => {
  const { inspect, root } = await pacmanFixture();
  vi.stubEnv("FAKE_PACMAN_OWNED", path.join(root, "package.json"));
  await expect(inspect()).rejects.toMatchObject({
    reason: "pacman-owned-install",
    message: expect.stringContaining("pacman -Syu"),
  });
});
it.runIf(process.platform !== "win32")(
  "allows an npm install under a directory pacman owns",
  async () => {
    const { inspect, onWarning, root } = await pacmanFixture();
    vi.stubEnv("FAKE_PACMAN_OWNED", path.dirname(root));
    await expect(inspect(root)).resolves.toBeUndefined();
    expect(onWarning).not.toHaveBeenCalled();
  },
);
it.runIf(process.platform !== "win32")(
  "stays quiet without pacman and warns on a pacman error",
  async () => {
    const missing = await pacmanFixture();
    await fs.rm(path.join(missing.bin, "pacman"));
    await expect(missing.inspect()).resolves.toBeUndefined();
    expect(missing.onWarning).not.toHaveBeenCalled();
    const failed = await pacmanFixture({ FAKE_PACMAN_ERROR: "1" });
    await expect(failed.inspect()).resolves.toBeUndefined();
    expectWarning(failed.onWarning, "The pacman owner query failed.");
  },
);

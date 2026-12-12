import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { startBrokerExeca } from "./execa-worker.js";
import { supportsSpawnBrokerCommandTransport } from "./pipe.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
});

const fallbackFailure = vi.hoisted(() => ({
  errnoCode: undefined as "EROFS" | "ENOENT" | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdtemp: async (prefix: string) => {
      if (prefix === "/tmp/oc-spawn-" && fallbackFailure.errnoCode) {
        const attempt = "/tmp/oc-spawn-KVm4Qp";
        const error = new Error(
          `${fallbackFailure.errnoCode}: ` +
            `${fallbackFailure.errnoCode === "EROFS" ? "read-only file system" : "no such file or directory"}, ` +
            `mkdtemp '${attempt}'`,
        ) as NodeJS.ErrnoException;
        error.code = fallbackFailure.errnoCode;
        error.syscall = "mkdtemp";
        error.path = attempt;
        throw error;
      }
      return actual.mkdtemp(prefix);
    },
  };
});

describe.skipIf(!supportsSpawnBrokerCommandTransport())(
  "broker /tmp output fallback diagnostics",
  () => {
    it.each(["EROFS", "ENOENT"] as const)(
      "names the configured temp directory when the /tmp fallback fails with %s",
      async (code) => {
        const root = directories.make("oc-bf-", "/tmp");
        const long = path.join(root, "long-temporary-directory-".repeat(7));
        await fs.mkdir(long, { mode: 0o700 });
        expect(Buffer.byteLength(long)).toBeGreaterThan(99);
        vi.stubEnv("TMPDIR", long);
        fallbackFailure.errnoCode = code;
        try {
          const failure = await startBrokerExeca(
            [process.execPath, "-e", "process.stdout.write('out')"],
            { stdin: "ignore", encoding: "utf8", reject: false },
            () => {},
          ).then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(failure).toBeInstanceOf(Error);
          const message = String((failure as Error).message);
          expect(message).toContain(long);
          expect(message).toContain(`${Buffer.byteLength(long)} bytes`);
          expect(message).toContain("103");
          expect(message).toContain("/tmp");
          expect(message).toContain("Set TMPDIR to a shorter directory");
          expect((failure as NodeJS.ErrnoException).code).toBe(code);
        } finally {
          fallbackFailure.errnoCode = undefined;
          await expect(fs.readdir(long)).resolves.toEqual([]);
        }
      },
    );
  },
);

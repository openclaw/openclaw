import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { stdioCommandExists } from "./mcp-stdio-command-check.js";

describe("stdioCommandExists", () => {
  it("finds a command resolvable on PATH", async () => {
    expect(
      await stdioCommandExists(process.platform === "win32" ? "cmd" : "sh", undefined, {
        PATH: process.env.PATH ?? "",
      }),
    ).toBe(true);
  });

  it("tracks installs and removals on an empty PATH segment without caching", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "stdio-command-changes-"));
    const name = process.platform === "win32" ? "example.exe" : "example";
    const file = path.join(cwd, name);
    const check = () => stdioCommandExists(name, cwd, { PATH: path.delimiter });
    try {
      expect(await check()).toBe(false);
      await fs.writeFile(file, "", { mode: 0o755 });
      expect(await check()).toBe(true);
      await fs.unlink(file);
      await fs.mkdir(file);
      expect(await check()).toBe(false);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("reports a command absent from every PATH entry", async () => {
    const missing = `openclaw-test-missing-command-${randomUUID()}`;
    expect(await stdioCommandExists(missing, undefined, { PATH: process.env.PATH ?? "" })).toBe(
      false,
    );
  });

  it("resolves an absolute path directly without consulting PATH", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "stdio-command-check-"));
    try {
      const scriptPath = path.join(tempDir, "runnable.sh");
      await fs.writeFile(scriptPath, "#!/bin/sh\nexit 0\n");
      await fs.chmod(scriptPath, 0o755);

      expect(await stdioCommandExists(scriptPath, undefined, undefined)).toBe(true);
      expect(await stdioCommandExists(path.join(tempDir, "missing.sh"), undefined, undefined)).toBe(
        false,
      );
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves a relative path against the provided cwd", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "stdio-command-check-cwd-"));
    try {
      const scriptPath = path.join(tempDir, "runnable.sh");
      await fs.writeFile(scriptPath, "#!/bin/sh\nexit 0\n");
      await fs.chmod(scriptPath, 0o755);

      expect(await stdioCommandExists("./runnable.sh", tempDir, undefined)).toBe(true);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  // POSIX PATH lookup and directory resolution use literal bytes; only a
  // truly empty PATH segment means "current directory". A directory name
  // with significant trailing whitespace is unusual but valid, and this
  // checker must not silently strip it before searching.
  it.skipIf(process.platform === "win32")(
    "preserves significant trailing whitespace in a PATH entry",
    async () => {
      const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "stdio-command-check-ws-"));
      try {
        const paddedDir = path.join(parentDir, "bin ");
        await fs.mkdir(paddedDir);
        const scriptPath = path.join(paddedDir, "launcher");
        await fs.writeFile(scriptPath, "#!/bin/sh\nexit 0\n");
        await fs.chmod(scriptPath, 0o755);

        expect(await stdioCommandExists("launcher", undefined, { PATH: paddedDir })).toBe(true);
      } finally {
        await fs.rm(parentDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves significant trailing whitespace in cwd",
    async () => {
      const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "stdio-command-check-cwd-ws-"));
      try {
        const paddedDir = path.join(parentDir, "work ");
        await fs.mkdir(paddedDir);
        const scriptPath = path.join(paddedDir, "runnable.sh");
        await fs.writeFile(scriptPath, "#!/bin/sh\nexit 0\n");
        await fs.chmod(scriptPath, 0o755);

        expect(await stdioCommandExists("./runnable.sh", paddedDir, undefined)).toBe(true);
      } finally {
        await fs.rm(parentDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "uses filesystem traversal for relative commands and literal PATH entries",
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "stdio-command-link-"));
      try {
        const cwd = path.join(root, "work");
        const target = path.join(root, "target");
        const bin = path.join(target, "bin ");
        await fs.mkdir(path.join(target, "work"), { recursive: true });
        await fs.mkdir(bin);
        await fs.symlink(path.join(target, "work"), cwd);
        const name = "my\\launcher";
        await fs.writeFile(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        expect(await stdioCommandExists(`../bin /${name}`, cwd, {})).toBe(true);
        expect(await stdioCommandExists(name, cwd, { PATH: "../bin " })).toBe(true);
        expect(await stdioCommandExists(name, cwd, { PATH: "../bin" })).toBe(false);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  describe.runIf(process.platform === "win32")("on Windows", () => {
    it("uses the configured extension list and accepts an explicit Node entrypoint", async () => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "stdio-command-pathext-"));
      try {
        const env = { pAtH: cwd, Pathext: ".CMD" };
        await fs.writeFile(path.join(cwd, "example.exe"), "");
        await fs.writeFile(path.join(cwd, "example.cjs"), "");
        expect(await stdioCommandExists("example.cjs", cwd, env)).toBe(true);
        expect(await stdioCommandExists("example", cwd, env)).toBe(false);
        await fs.writeFile(path.join(cwd, "example.cmd"), "");
        expect(await stdioCommandExists("example", cwd, env)).toBe(true);
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    });

    it.each(["runnable.exe", "npm.cmd"])(
      "finds the Windows launcher %s without a suffix",
      async (file) => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "stdio-command-check-win-"));
        try {
          await fs.writeFile(path.join(tempDir, file), "");

          expect(
            await stdioCommandExists(
              path.join(tempDir, path.parse(file).name),
              undefined,
              undefined,
            ),
          ).toBe(true);
        } finally {
          await fs.rm(tempDir, { recursive: true, force: true });
        }
      },
    );
  });
});

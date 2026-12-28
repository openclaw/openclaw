import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import { prepareMxcGitProbe } from "../fixtures/mxc-autoreview-git-probe.mts";

it("checks the sources, target and executable before creating the workspace probe", async () => {
  await withOpenClawTestState({ label: "prebuilt-git-probe" }, async (fixture) => {
    const workspace = fixture.path("workspace");
    const staging = fixture.path("staging");
    await Promise.all([fs.mkdir(workspace), fs.mkdir(staging)]);
    const staged = path.join(await fs.realpath(staging), "git-capture-probe.exe");
    const copied = path.join(workspace, "git-capture-probe.exe");
    const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const arm = process.arch === "arm64";
    const target = arm ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    const bytes = Buffer.alloc(512);
    bytes.writeUInt16LE(0x5a4d, 0);
    bytes.writeUInt32LE(128, 60);
    bytes.writeUInt32LE(0x4550, 128);
    bytes.writeUInt16LE(arm ? 0xaa64 : 0x8664, 132);
    bytes.writeUInt16LE(1, 134);
    bytes.writeUInt16LE(240, 148);
    bytes.writeUInt16LE(2, 150);
    bytes.writeUInt16LE(0x20b, 152);
    await fs.writeFile(staged, bytes);
    const receipt = {
      path: staged,
      target,
      edition: "2021",
      executableSha256: sha256(bytes),
      gitSha256: sha256(
        await fs.readFile(new URL("../fixtures/mxc-autoreview-git.rs", import.meta.url)),
      ),
      ownerSha256: sha256(
        await fs.readFile(new URL("../fixtures/mxc-autoreview-owner.rs", import.meta.url)),
      ),
    };
    const select = (input: unknown) =>
      vi.stubEnv("OPENCLAW_E2E_MXC_GIT_PROBE", JSON.stringify(input));
    try {
      for (const field of [
        "gitSha256",
        "ownerSha256",
        "executableSha256",
        "edition",
        "target",
      ] as const) {
        select({ ...receipt, [field]: "mismatch" });
        await expect(prepareMxcGitProbe(workspace)).rejects.toThrow(/Windows Git probe/u);
      }
      vi.stubEnv("OPENCLAW_E2E_MXC_GIT_PROBE", "");
      await expect(prepareMxcGitProbe(workspace)).rejects.toThrow();
      const other = Buffer.from(bytes);
      other.writeUInt16LE(arm ? 0x8664 : 0xaa64, 132);
      await fs.writeFile(staged, other);
      select({ ...receipt, executableSha256: sha256(other) });
      await expect(prepareMxcGitProbe(workspace)).rejects.toThrow("machine mismatch");
      await expect(fs.lstat(copied)).rejects.toMatchObject({ code: "ENOENT" });
      await fs.writeFile(staged, bytes);
      select(receipt);
      expect(await prepareMxcGitProbe(workspace)).toBe(copied);
      expect(await fs.readFile(copied)).toEqual(bytes);
      await fs.writeFile(copied, "existing workspace file");
      await expect(prepareMxcGitProbe(workspace)).rejects.toMatchObject({ code: "EEXIST" });
      expect(await fs.readFile(copied, "utf8")).toBe("existing workspace file");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

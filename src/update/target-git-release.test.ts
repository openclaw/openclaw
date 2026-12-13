import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { resolveTarget } from "./target.js";

const exec = promisify(execFile);

it("names both candidates when Git detection finds no release tag", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-target-git-"));
  try {
    const source = path.join(root, "source");
    const remote = path.join(root, "remote.git");
    const checkout = path.join(root, "checkout");
    await fs.mkdir(source);
    await exec("git", ["-C", source, "init", "-b", "main"]);
    await exec("git", ["-C", source, "config", "user.email", "target@example.invalid"]);
    await exec("git", ["-C", source, "config", "user.name", "Target Fixture"]);
    await fs.writeFile(
      path.join(source, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.12.2" }),
    );
    await exec("git", ["-C", source, "add", "."]);
    await exec("git", ["-C", source, "commit", "-m", "fixture"]);
    await exec("git", ["clone", "--bare", source, remote]);
    await exec("git", ["clone", remote, checkout]);

    const error = await resolveTarget({
      kind: "git",
      channel: "stable",
      checkout,
      timeoutMs: 60_000,
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(UpdatePreMutationError);
    expect(error).toMatchObject({ reason: "no-release-tag" });
    expect((error as Error).message).toContain("npm");
    // The npm route is an explicit installation switch, not another way to update Git.
    expect((error as Error).message).toContain("switches this installation from Git");
    expect((error as Error).message).toContain("left unchanged");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 60_000);

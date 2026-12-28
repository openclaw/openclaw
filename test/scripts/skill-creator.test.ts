import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { createScriptTestHarness } from "./test-helpers.js";

const node = resolveTestNodeExecPath();
const skill = path.resolve("skills/skill-creator");
const { createTempDir } = createScriptTestHarness();
beforeAll(() => {
  execFileSync(node, ["scripts/prepare-skill-creator.mjs"], { timeout: 30_000 });
});

function fixture() {
  const cwd = createTempDir("skill-creator-caller-");
  const installed = path.join(cwd, "installed skill");
  const source = path.join(cwd, "my-skill");
  fs.cpSync(skill, installed, { recursive: true });
  fs.mkdirSync(source);
  const manifest = path.join(source, "SKILL.md");
  fs.writeFileSync(manifest, "---\nname: sample\ndescription: Sample skill.\n---\n");
  const run = (action: string, ...args: string[]) =>
    spawnSync(
      node,
      [path.join(installed, "scripts", "skill-creator.mjs"), action, source, ...args],
      {
        cwd,
        env: { ...process.env, PATH: cwd },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
  return { cwd, source, manifest, run };
}

describe("detached skill-creator CLI", () => {
  it("validates UTF-8, typed YAML, nested metadata and Unicode limits", () => {
    const { manifest, run } = fixture();
    const cases: [string, boolean, string][] = [
      ["name: y\ndescription: 1e3\nmetadata: {group: [yes, no]}", true, "valid"],
      ["name: yes\ndescription: useful", false, "Name must be a string"],
      ["name: valid\ndescription: 1.3e+2", false, "Description must be a string"],
      ["name: old--name\nname: valid\ndescription: >-\n  a descriptive\n  sentence", true, "valid"],
      ["name: valid\ndescription: !unknown text", false, "Invalid YAML"],
      ["name: valid\ndescription: []", false, "Description must be a string"],
      ["name: valid\ndescription: " + "🦊".repeat(1024), true, "valid"],
      ["name: valid\ndescription: " + "🦊".repeat(1025), false, "1025 characters"],
      ["name: valid\ndescription: '<example>'", false, "angle brackets"],
      ["name: valid\ndescription: words\nunsupported: true", false, "Unexpected key"],
      ["name: valid\ndescription: |\n  ---\n  Still in the scalar.", true, "valid"],
    ];
    for (const [fields, valid, message] of cases) {
      fs.writeFileSync(
        manifest,
        "\uFEFF---\r\n" + fields.replaceAll("\n", "\r\n") + "\r\n--- \t\r\n",
      );
      const result = run("validate");
      expect(result.status, result.stderr).toBe(valid ? 0 : 1);
      expect(result.stdout + result.stderr).toContain(message);
    }
    fs.writeFileSync(manifest, Buffer.from([0xff]));
    expect(run("validate").status).toBe(1);
    fs.writeFileSync(manifest, "---\nname: partial\ndescription: unfinished\n");
    expect(run("validate").stderr).toContain("Invalid frontmatter format");
  });

  it("writes a readable archive in POSIX entry order and excludes the previous output", async () => {
    const { source, run } = fixture();
    fs.mkdirSync(path.join(source, "alpha"));
    fs.mkdirSync(path.join(source, "node_modules"));
    fs.writeFileSync(path.join(source, "node_modules", "unused"), "dependency");
    const script = path.join(source, "alpha", "script");
    fs.writeFileSync(script, Buffer.from([0, 255, 13, 10]), { mode: 0o755 });
    const date = new Date(2024, 2, 18, 11, 22, 35);
    fs.utimesSync(script, date, date);
    for (const file of ["alpha-before", "🦊", "\ue000"])
      fs.writeFileSync(path.join(source, file), file);
    if (process.platform !== "win32")
      fs.writeFileSync(path.join(source, "literal\\slash"), "backslash");
    const artifact = path.join(source, "my-skill.skill");
    fs.writeFileSync(artifact, "previous", { mode: 0o640 });
    const result = run("package", source);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(artifact);
    const zip = await JSZip.loadAsync(fs.readFileSync(artifact), { checkCRC32: true });
    const names = ["my-skill/SKILL.md", "my-skill/alpha-before", "my-skill/alpha/script"];
    if (process.platform !== "win32") names.push("my-skill/literal\\slash");
    names.push("my-skill/\ue000", "my-skill/🦊");
    expect(Object.keys(zip.files)).toEqual(names);
    const entry = zip.file("my-skill/alpha/script")!;
    expect(await entry.async("nodebuffer")).toEqual(Buffer.from([0, 255, 13, 10]));
    expect(entry.date.toISOString()).toBe("2024-03-18T11:22:34.000Z");
    if (process.platform !== "win32") {
      expect(Number(entry.unixPermissions) & 0o777).toBe(fs.statSync(script).mode & 0o777);
      expect(fs.statSync(artifact).mode & 0o777).toBe(0o640);
    }
    expect(fs.readdirSync(source).filter((name) => name.startsWith(".skill-"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "skips linked resources and preserves an archive after validation failure",
    async () => {
      const { cwd, source, manifest, run } = fixture();
      const file = path.join(cwd, "outside.txt");
      fs.writeFileSync(file, "outside");
      fs.symlinkSync(file, path.join(source, "linked.txt"));
      const artifact = path.join(cwd, "my-skill.skill");
      expect(run("package").status).toBe(0);
      const bytes = fs.readFileSync(artifact);
      expect(Object.keys((await JSZip.loadAsync(bytes)).files)).toEqual(["my-skill/SKILL.md"]);
      fs.renameSync(manifest, path.join(cwd, "manifest"));
      fs.symlinkSync(path.join(cwd, "manifest"), manifest);
      const invalid = run("package");
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain("SKILL.md is a symlink");
      expect(fs.readFileSync(artifact)).toEqual(bytes);
    },
  );

  it("cleans staging after a failed archive publication", () => {
    const { cwd, run } = fixture();
    const target = path.join(cwd, "my-skill.skill");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "sentinel"), "existing");
    expect(run("package").status).toBe(1);
    expect(fs.readFileSync(path.join(target, "sentinel"), "utf8")).toBe("existing");
    expect(fs.readdirSync(cwd).filter((name) => name.startsWith(".skill-"))).toEqual([]);
  });
});

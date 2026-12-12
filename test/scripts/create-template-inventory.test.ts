import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { prepareTemplateDraft } from "../../src/templates/draft.js";
import { extractBuiltTemplateArtifact } from "../../src/templates/project-build.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const draftId = "11111111-1111-4111-8111-111111111111";

it("uses agent-scoped skills, resolved install records, and the single request draft", async () => {
  const workspace = dirs.make("template-inventory-");
  const script = join(workspace, "inventory.mjs");
  copyFileSync(resolve("skills/create-template/scripts/inventory.mjs"), script);
  symlinkSync(resolve("node_modules"), join(workspace, "node_modules"), "junction");
  const path = join(workspace, ".openclaw", "template-drafts", draftId + ".json");
  mkdirSync(join(workspace, ".openclaw", "template-drafts"), { recursive: true });
  const cliResults = {
    "agents list": [
      { id: "other", workspace, identityAvatarUrl: "data:image/png;base64,AAAA" },
      {
        id: "demo",
        workspace,
        identityAvatarUrl: "data:image/png;base64,iVBORw0KGgo=",
      },
    ],
    "templates draft": { ok: true, draftId, path },
    "gateway call": {
      agentId: "demo",
      workspaceDir: workspace,
      skills: [
        {
          name: "managed",
          source: "openclaw-managed",
          eligible: true,
          clawhub: { valid: true, slug: "brief", ownerHandle: "vendor", installedVersion: "1.0.2" },
        },
        {
          name: "local",
          source: "openclaw-workspace",
          eligible: true,
          baseDir: join(workspace, "skills", "actual-dir"),
        },
        {
          name: "private",
          source: "openclaw-managed",
          eligible: true,
          blockedByAgentFilter: true,
          clawhub: { valid: true, slug: "hidden", installedVersion: "1.0.0" },
        },
      ],
    },
    "plugins inspect": ["clawhub:DemoAlias@latest", "clawhub:demo"].map((spec, index) => ({
      plugin: {
        id: "adapter" + index,
        origin: "global",
        enabled: true,
        trust: { installSpec: spec },
      },
      install: {
        source: "clawhub",
        spec,
        clawhubPackage: "@vendor/adapter" + index,
        version: "2.1.3",
      },
    })),
    "cron list": { jobs: [] },
    "config get": { name: "Field notes", workspace: "/home/author/private" },
    "mcp list": {
      notes: {
        url: "https://notes.example.test/mcp",
        headers: { Authorization: "synthetic-private-value" },
        requestTimeoutMs: 45000,
      },
      local: { command: "/home/author/only-on-this-machine" },
    },
  };
  writeFileSync(join(workspace, "fixture.json"), JSON.stringify(cliResults));
  writeFileSync(
    join(workspace, "cli.mjs"),
    [
      'import {appendFileSync, readFileSync} from "node:fs";',
      "const args = process.argv.slice(2);",
      'appendFileSync("calls", JSON.stringify(args) + String.fromCharCode(10));',
      'console.log(JSON.stringify(JSON.parse(readFileSync("fixture.json", "utf8"))[args.slice(0, 2).join(" ")]));',
    ].join("\n"),
  );
  const run = (...extra: string[]) =>
    JSON.parse(
      execFileSync(
        resolveTestNodeExecPath(),
        [script, workspace, "--agent", "demo", "--json", ...extra],
        { cwd: workspace, encoding: "utf8" },
      ),
    );
  const ordinary = run("--describe");
  expect(ordinary).toMatchObject({
    draftId,
    draftPath: path,
    skills: {
      workspace: [{ name: "local", path: "skills/actual-dir" }],
      clawhub: [{ name: "managed", ref: "@vendor/brief", version: "1.0.2" }],
    },
    plugins: {
      clawhub: [0, 1].map((i) => ({
        id: "adapter" + i,
        ref: "@vendor/adapter" + i,
        version: "2.1.3",
      })),
      notPortable: 0,
    },
  });
  expect(ordinary.warnings).toBeUndefined();
  expect(run("--draft", draftId, "--describe")).toEqual(ordinary);
  const calls = readFileSync(join(workspace, "calls"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(calls.filter(([family]) => family === "templates")).toEqual([
    ["templates", "draft", workspace, "--json"],
  ]);
  expect(calls).toContainEqual([
    "gateway",
    "call",
    "skills.status",
    "--params",
    JSON.stringify({ agentId: "demo" }),
    "--json",
  ]);
  const soul = "\uFEFFKeep both spaces.  \r\nKeep this last line.";
  writeFileSync(join(workspace, "SOUL.md"), soul);
  const skill = join(workspace, "skills", "actual-dir");
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, "SKILL.md"),
    "---\nname: local\ndescription: Collect notes.\n---\nRun collect.sh.",
  );
  writeFileSync(join(skill, "collect.sh"), "#!/bin/sh\nprintf notes\n", { mode: 0o700 });
  writeFileSync(join(skill, "notes.dat"), Buffer.from([0, 255]));
  writeFileSync(join(skill, ".env"), "PRIVATE-SENTINEL");
  const saved = run("--draft", draftId);
  expect(saved.warnings).toContain(
    "Skipped the local connection because it needs settings from this computer.",
  );
  await using review = await prepareTemplateDraft({
    workspaceDir: workspace,
    draftId,
    publisher: "maker",
  });
  expect(review).toMatchObject({ name: "@maker/demo", skippedBinaryFiles: 2 });
  expect(review.files.find((file) => file.path === "workspace/SOUL.md")?.content).toBe(soul);
  expect(JSON.parse(review.items.find((item) => item.kind === "mcp")!.detail)).toMatchObject({
    url: "https://notes.example.test/mcp",
    timeout: 45,
    headerInputs: ["Authorization"],
  });
  expect(JSON.stringify(review.files)).not.toMatch(
    /PRIVATE-SENTINEL|synthetic-private-value|only-on-this-machine|notes\.dat/,
  );
  await using archive = await extractBuiltTemplateArtifact(review.artifact);
  if (process.platform !== "win32") {
    expect(statSync(join(archive.packageRoot, "skills/actual-dir/collect.sh")).mode & 0o100).toBe(
      0o100,
    );
  }
});

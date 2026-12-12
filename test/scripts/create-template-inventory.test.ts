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
import { parseTemplateMarkdown } from "../../src/templates/reader.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const draftId = "11111111-1111-4111-8111-111111111111";

it("uses agent-scoped skills, resolved install records, and the single request draft", async () => {
  const workspace = dirs.make("template-inventory-");
  const install = join(workspace, "install");
  const scripts = join(install, "skills/create-template/scripts");
  mkdirSync(scripts, { recursive: true });
  symlinkSync(resolve("scripts"), join(install, "scripts"), "junction");
  const script = join(scripts, "inventory.mjs");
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
    "tools.catalog": {
      agentId: "demo",
      groups: [
        {
          tools: [
            { id: "read", defaultProfiles: ["coding"] },
            { id: "message", defaultProfiles: ["messaging"] },
          ],
        },
      ],
    },
    "skills.status": {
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
    "cron list": {
      jobs: ["0 0 */3 * * *", "15 0 */3 * * *", "0 9 * * 1-5"].map((expr, i) => ({
        agentId: "demo",
        name: ["Brief", "Seconds", "Weekdays"][i],
        enabled: true,
        schedule: { kind: "cron", expr, tz: "Europe/Paris" },
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "Collect the field notes." },
      })),
    },
    "config get": {
      name: "Field notes",
      workspace: "/home/author/private",
      tools: { profile: "coding", deny: ["exec"], fs: { workspaceOnly: true } },
    },
    "mcp list": {
      notes: {
        url: "https://notes.example.test/mcp",
        headers: { Authorization: "synthetic-private-value" },
        requestTimeoutMs: 45000,
      },
      office: { url: "http://192.168.1.10:8080/mcp", transport: "streamable-http" },
      local: { command: "/home/author/only-on-this-machine" },
      loose: { command: "npx", args: ["-y", "@example/notes", "."] },
      pinned: { command: "pnpm", args: ["dlx", "@example/notes@1.2.3"] },
    },
  };
  writeFileSync(join(workspace, "fixture.json"), JSON.stringify(cliResults));
  writeFileSync(
    join(scripts, "cli.mjs"),
    [
      'import {appendFileSync, readFileSync} from "node:fs";',
      "const args = process.argv.slice(2);",
      'appendFileSync("calls", JSON.stringify(args) + String.fromCharCode(10));',
      'console.log(JSON.stringify(JSON.parse(readFileSync("fixture.json", "utf8"))[args[0] === "gateway" ? args[2] : args.slice(0, 2).join(" ")]));',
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
  const target = { workspaceDir: workspace, draftId, publisher: "maker" };
  await using review = await prepareTemplateDraft(target);
  expect(saved.warnings).toEqual(
    expect.arrayContaining([
      "Skipped the local connection because it needs settings from this computer.",
      expect.stringMatching(/office.*HTTPS/),
      expect.stringMatching(/Seconds.*schedule/),
      expect.stringMatching(/loose.*exact package version/),
    ]),
  );
  const reviewedManifest = (snapshot: typeof review) =>
    parseTemplateMarkdown(
      Buffer.from(snapshot.files.find((file) => file.path === "CLAW.md")!.content!),
      "CLAW.md",
    );
  expect(reviewedManifest(review)).toMatchObject({
    value: {
      agent: { tools: { allow: ["read"], deny: ["exec"], fs: { workspaceOnly: true } } },
      automations: [
        { name: "Brief", schedule: { cron: "0 */3 * * *", timezone: "Europe/Paris" } },
        { name: "Weekdays", schedule: { cron: "0 9 * * 1-5", timezone: "Europe/Paris" } },
      ],
    },
  });
  expect(review.items.filter((item) => item.kind === "mcp").map((item) => item.label)).toEqual([
    "notes",
    "pinned",
  ]);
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
  cliResults["config get"].tools.profile = "full";
  writeFileSync(join(workspace, "fixture.json"), JSON.stringify(cliResults));
  run("--draft", draftId);
  await using full = await prepareTemplateDraft(target);
  expect(reviewedManifest(full)).toMatchObject({
    value: { agent: { tools: { allow: ["read", "message"] } } },
  });
});

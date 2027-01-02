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
  const portrait = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const routine = (name: string, expr = "0 * * * *", staggerMs?: number) => ({
    agentId: "demo",
    name,
    enabled: true,
    schedule: { kind: "cron", expr, staggerMs, tz: "Europe/Paris" },
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "Collect the field notes." },
  });
  const guarded = routine("Guarded");
  const limited = routine("Read only");
  const cliResults = {
    "agents list": [
      { id: "other", workspace, identityAvatarUrl: "data:image/png;base64,AAAA" },
      {
        id: "demo",
        workspace,
        identityEmoji: "🧭",
        identityAvatarUrl: "data:image/png;base64," + portrait.toString("base64"),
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
      jobs: [
        {
          ...routine("Brief", "0 0 */3 * * *", 300000),
          delivery: { mode: "announce", channel: "telegram", to: "PRIVATE-SENTINEL" },
        },
        { ...routine("Interval"), schedule: { kind: "every", everyMs: 900_000 } },
        routine("Seconds", "15 0 */3 * * *"),
        {
          ...routine("Weekdays", "0 9 * * 1-5"),
          agentId: undefined,
          effectiveAgentId: "demo",
          declarationKey: "template:demo:weekly",
          sessionTarget: "session:agent:demo:main",
        },
        { ...routine("Quiet"), idleOnly: true },
        { ...routine("Named"), sessionTarget: "session:notes" },
        { ...limited, payload: { ...limited.payload, toolsAllow: ["read"] } },
        { ...guarded, payload: { ...guarded.payload, skipIfScratchEmpty: true } },
        { ...routine("Business"), activeHours: { start: "09:00", end: "17:00" } },
        routine("Saved padded", "00 * * * *"),
        routine("New padded", "00 00 */2 * * *", 300000),
        routine("Exact", "0 * * * *", 0),
        { ...routine("Plugin"), declarationKey: "plugin:demo" },
      ],
    },
    "config get": {
      name: "Field notes",
      workspace: "/home/author/private",
      tools: { profile: "coding", deny: ["exec"], fs: { workspaceOnly: true } },
    },
    "mcp list": {
      notes: {
        url: "https://notes.example.test/mcp",
        toolFilter: { include: ["find", "find"], exclude: ["private*"] },
        requestTimeoutMs: 45000,
      },
      protected: {
        url: "https://reports.example.test/mcp",
        headers: { Authorization: "synthetic-private-value", authorization: "synthetic-alias" },
        requestTimeoutMs: 45000,
      },
      invalid: { url: "https://invalid.example.test/mcp", headers: { "not a name": "private" } },
      Notes: { url: "https://other.example.test/mcp" },
      empty: { command: "notes-client", args: [""] },
      office: { url: "http://192.168.1.10:8080/mcp", transport: "streamable-http" },
      relative: { command: "node", args: ["server.js"], cwd: "/opt/notes" },
      script: { command: "notes-client", args: ["./server.js"] },
      bare: { command: "node", args: ["server"] },
      nested: { command: "bin/notes" },
      configfile: { command: "notes", args: ["--config=/opt/notes/config.json"] },
      local: { command: "/home/author/only-on-this-machine" },
      loose: { command: "npx", args: ["-y", "@example/notes", "."] },
      floating: { command: "npm", args: ["exec", "--yes", "--", "@example/notes"] },
      prefixed: { command: "pnpm", args: ["--package=@example/notes", "dlx", "notes"] },
      unpinned: { command: "uvx", args: ["notes-server"] },
      pinned: { command: "pnpm", args: ["dlx", "@example/notes@1.2.3"] },
      selected: { command: "npm", args: ["x", "notes", "--package=@example/notes@1.2.3"] },
    },
  };
  writeFileSync(join(workspace, "fixture.json"), JSON.stringify(cliResults));
  writeFileSync(
    join(scripts, "cli.mjs"),
    [
      'import {appendFileSync, readFileSync} from "node:fs";',
      "const args = process.argv.slice(2);",
      'appendFileSync("calls", JSON.stringify(args) + String.fromCharCode(10));',
      'const command = args[0] === "gateway" ? args[2] : args.slice(0, 2).join(" ");',
      'const result = JSON.parse(readFileSync("fixture.json", "utf8"))[command];',
      'if (command === "agents list") {',
      "  const bytes = Buffer.from(JSON.stringify(result));",
      "  const split = bytes.indexOf(Buffer.from(result[1].identityEmoji)) + 1;",
      "  process.stdout.write(bytes.subarray(0, split));",
      "  await new Promise(setImmediate);",
      "  process.stdout.write(bytes.subarray(split));",
      "} else {",
      "  console.log(JSON.stringify(result));",
      "}",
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
  writeFileSync(join(workspace, "HEARTBEAT.md"), "Inactive checklist.");
  mkdirSync(join(workspace, "scripts"));
  writeFileSync(join(workspace, "scripts", "brief"), "printf brief", { mode: 0o700 });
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
  expect(saved).toMatchObject({ draftId, saved: true });
  expect(saved).not.toHaveProperty("draftPath");
  const draft = JSON.parse(readFileSync(path, "utf8"));
  expect(readFileSync(join(workspace, draft.avatar))).toEqual(portrait);
  const target = { workspaceDir: workspace, draftId, publisher: "maker" };
  await using review = await prepareTemplateDraft(target);
  expect(saved.warnings).toEqual(
    expect.arrayContaining([
      "Skipped the local connection because it needs settings from this computer.",
      ...["Quiet", "Business", "Exact", "Named", "Guarded", "Read only"].map((name) =>
        expect.stringContaining(name),
      ),
      ...["relative", "configfile", "script", "bare", "nested", "Notes", "empty"].map((name) =>
        expect.stringContaining(name),
      ),
      expect.stringMatching(/invalid.*header/),
      expect.stringMatching(/office.*HTTPS/),
      expect.stringMatching(/Saved padded.*timing/),
      expect.stringMatching(/Brief.*without delivery/),
      expect.stringMatching(/Interval.*schedule/),
      expect.stringMatching(/Seconds.*schedule/),
      expect.stringMatching(/loose.*exact package version/),
      expect.stringMatching(/floating.*exact package version/),
      expect.stringMatching(/prefixed.*exact package version/),
      expect.stringMatching(/unpinned.*package version/),
    ]),
  );
  const reviewedManifest = (snapshot: typeof review) =>
    parseTemplateMarkdown(
      Buffer.from(snapshot.files.find((file) => file.path === "CLAW.md")!.content!),
      "CLAW.md",
    );
  expect(reviewedManifest(review)).toMatchObject({
    value: {
      agent: {
        identity: { emoji: "🧭" },
        tools: { allow: ["read"], deny: ["exec"], fs: { workspaceOnly: true } },
      },
      automations: [
        { name: "Brief", schedule: { cron: "0 */3 * * *", timezone: "Europe/Paris" } },
        {
          name: "Weekdays",
          session: "main",
          schedule: { cron: "0 9 * * 1-5", timezone: "Europe/Paris" },
        },
        { name: "New padded", schedule: { cron: "00 */2 * * *", timezone: "Europe/Paris" } },
      ],
    },
  });
  expect(review.items.filter((item) => item.kind === "mcp").map((item) => item.label)).toEqual([
    "notes",
    "protected",
    "pinned",
    "selected",
  ]);
  expect(review).toMatchObject({
    name: "@maker/demo",
    skippedBinaryFiles: 1,
    iconUrl: expect.stringMatching(/^data:image\/png;base64,/),
  });
  expect(review.files.some((file) => file.path.endsWith("HEARTBEAT.md"))).toBe(false);
  expect(review.files.find((file) => file.path === "workspace/SOUL.md")?.content).toBe(soul);
  expect(JSON.parse(review.items.find((item) => item.kind === "mcp")!.detail)).toMatchObject({
    url: "https://notes.example.test/mcp",
    toolFilter: { include: ["find"], exclude: ["private*"] },
    timeout: 45,
  });
  expect(
    JSON.parse(
      review.items.find((item) => item.kind === "mcp" && item.label === "protected")!.detail,
    ).headerInputs,
  ).toEqual(["Authorization"]);
  expect(JSON.stringify(review.files)).not.toMatch(
    /PRIVATE-SENTINEL|synthetic-private-value|only-on-this-machine|notes\.dat/,
  );
  await using archive = await extractBuiltTemplateArtifact(review.artifact);
  if (process.platform !== "win32") {
    for (const helper of ["scripts/brief", "skills/local/collect.sh"]) {
      expect(statSync(join(archive.packageRoot, "template-scripts", helper)).mode & 0o100).toBe(
        0o100,
      );
    }
  }
  for (const [access, expected] of [
    [{ profile: "full" }, ["read", "message"]],
    [{ allow: ["*"] }, ["read", "message"]],
    [{ allow: ["read*"] }, ["read"]],
  ] as const) {
    const tools = { ...access, deny: ["exec"] };
    writeFileSync(
      join(workspace, "fixture.json"),
      JSON.stringify({ ...cliResults, "config get": { tools } }),
    );
    run("--draft", draftId);
    await using full = await prepareTemplateDraft(target);
    expect(reviewedManifest(full)).toMatchObject({
      value: { agent: { tools: { allow: expected, deny: ["exec"] } } },
    });
  }
  writeFileSync(
    join(workspace, "fixture.json"),
    JSON.stringify({
      ...cliResults,
      "config get": { tools: { alsoAllow: ["read"], deny: ["exec"] } },
      "mcp list": {
        pythonfile: { command: "uv", args: ["run", "server.py"] },
        configpath: { command: "notes-client", args: ["--config=config/notes.json"] },
      },
      "plugins inspect": [{ plugin: { id: "local", enabled: true, origin: "global" } }],
    }),
  );
  expect(run("--draft", draftId).warnings).toEqual(
    expect.arrayContaining([
      expect.stringContaining("extra tools"),
      expect.stringContaining("Skipped plugins"),
      expect.stringContaining("pythonfile"),
      expect.stringContaining("configpath"),
    ]),
  );
  await using inherited = await prepareTemplateDraft(target);
  expect(reviewedManifest(inherited)).toMatchObject({
    value: { agent: { tools: { deny: ["exec"] } } },
  });
});

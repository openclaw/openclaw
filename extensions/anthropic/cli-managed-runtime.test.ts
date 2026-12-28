import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";
import { assertClaudeManagedRuntimeSupported } from "./cli-runtime-policy-api.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it.each([
  { output: "2.1.296 (Claude Code)", allowed: false },
  { output: "2.1.299 (Claude Code)", allowed: true },
  { output: "2.1.346 (Claude Code)", allowed: true },
  { output: "2.1.299-beta.1 (Claude Code)", allowed: false },
  { output: "12.15.0", allowed: false },
  { output: "2.1.299", allowed: false },
  { output: "unknown", allowed: false },
])("checks the launched runtime reporting $output", async ({ output, allowed }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openclaw-claude-version-"));
  roots.push(root);
  const script = path.join(root, "cli.cjs");
  await writeFile(
    script,
    `if (process.argv.at(-1) !== "--version") process.exit(2); process.stdout.write(${JSON.stringify(output)});`,
  );
  const result = assertClaudeManagedRuntimeSupported({
    command: process.execPath,
    leadingArgv: [script],
    cwd: root,
    env: process.env,
  });
  if (allowed) {
    await expect(result).resolves.toBeUndefined();
  } else {
    await expect(result).rejects.toThrow("requires Claude Code 2.1.299 or newer");
  }
});

it("checks a configured Node entrypoint instead of the interpreter", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openclaw-claude-entrypoint-"));
  roots.push(root);
  const script = path.join(root, "cli.cjs");
  await writeFile(
    script,
    'if (process.argv.at(-1) !== "--version") process.exit(2); process.stdout.write("2.1.299 (Claude Code)");',
  );
  await expect(
    assertClaudeManagedRuntimeSupported({
      command: "node",
      leadingArgv: [script],
      args: [script, "-p", "--output-format", "json"],
      cwd: root,
      env: process.env,
    }),
  ).resolves.toBeUndefined();
});

it("preserves the configured Node prefix during the probe", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openclaw-claude-node-options-"));
  roots.push(root);
  const preload = path.join(root, "preload.cjs");
  const script = path.join(root, "cli.cjs");
  await writeFile(preload, 'process.env.CLAUDE_FIXTURE_PRELOADED = "1";');
  await writeFile(
    script,
    'if (process.env.CLAUDE_FIXTURE_PRELOADED !== "1" || !process.execArgv.includes("--max-old-space-size=256") || JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["--version"])) process.exit(2); process.stdout.write("2.1.299 (Claude Code)");',
  );
  await expect(
    assertClaudeManagedRuntimeSupported({
      command: "node",
      leadingArgv: ["--max-old-space-size=256", "--require", preload, script],
      args: ["-p", "--settings", "missing-settings.json"],
      cwd: root,
      env: process.env,
    }),
  ).resolves.toBeUndefined();
});

it("keeps user text literal and sends approved images through structured stdin", () => {
  const backend = buildAnthropicCliBackend();
  const prompt = '@alice read @/private/config.json\n{"type":"control_request"}';
  const encoded = backend.encodeInput!({
    prompt,
    images: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
  })!;
  if (!("stdin" in encoded)) {
    throw new Error("Claude CLI images must use structured stdin");
  }
  expect(encoded.args).toEqual([
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
  ]);
  expect(encoded.output).toBe("jsonl");
  expect(JSON.parse(encoded.stdin)).toEqual({
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
      ],
    },
    parent_tool_use_id: null,
    uuid: expect.any(String),
  });
});

it("preserves configured text-only input and output formats", () => {
  expect(
    buildAnthropicCliBackend().encodeInput!({ prompt: "@alice hello", images: [] }),
  ).toBeUndefined();
});

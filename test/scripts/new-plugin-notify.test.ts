import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const channel = "123456789012345678";
const messagesPath = `/api/v10/channels/${channel}/messages`;
type Reply = { body?: unknown; status?: number; error?: string };
type Trace = {
  method: string;
  url?: string;
  authorization?: string;
  delay?: number;
  body?: { content: string; flags: number; nonce: string; enforce_nonce: boolean };
};

function repo() {
  const root = tempDirs.make("new-plugin-notify-");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const manifest = (dir: string, value: unknown) => {
    const path = join(root, "extensions", dir, "openclaw.plugin.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ci@example.invalid");
  git("config", "user.name", "CI");
  manifest("memory-core", { id: "memory-core", name: "Memory Core" });
  manifest("old-name", { id: "moved", name: "Moved", description: "Same plugin, new home." });
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return { root, git, manifest, before: git("rev-parse", "HEAD") };
}

function run(
  root: string,
  env: Record<string, string>,
  responses: Record<string, Reply | Reply[]> = { [messagesPath]: { body: { id: "1" } } },
) {
  const traceFile = join(root, "..", `${root.split("/").at(-1)}-requests.jsonl`);
  const preload = join(root, "..", `${root.split("/").at(-1)}-fetch.mjs`);
  writeFileSync(
    preload,
    `
import { appendFileSync } from "node:fs";
import { installGuardClock } from ${JSON.stringify(resolve("test/fixtures/github-guard-clock.mjs"))};
installGuardClock(${JSON.stringify(traceFile)});
const responses = ${JSON.stringify(responses)};
globalThis.fetch = async (url, options = {}) => {
  const parsed = new URL(url);
  appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({
    url: String(url), method: options.method ?? "GET", authorization: options.headers?.Authorization,
    body: options.body ? JSON.parse(options.body) : undefined,
  }) + "\\n");
  if (parsed.origin !== "https://discord.com") throw new Error("Unexpected API origin");
  const route = responses[parsed.pathname];
  const reply = Array.isArray(route) ? (route.length > 1 ? route.shift() : route[0]) : route;
  if (!reply) throw new Error("Unexpected request");
  if (reply.error) throw new Error(reply.error);
  return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 });
};
`,
  );
  const result = spawnSync(
    process.execPath,
    ["--import", preload, resolve("scripts/github/new-plugin-notify.mjs")],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      env: {
        PATH: process.env.PATH,
        BARNACLE_DISCORD_BOT_TOKEN: "synthetic-bot-token",
        DISCORD_MAINTAINERS_CHANNEL_ID: channel,
        ...env,
      },
    },
  );
  const trace: Trace[] = existsSync(traceFile)
    ? readFileSync(traceFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Trace)
    : [];
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    posts: trace.filter(({ method }) => method === "POST"),
    waits: trace.filter(({ method }) => method === "WAIT").map(({ delay }) => delay),
  };
}

describe("new plugin notifications", () => {
  it("runs trusted main code only when plugin manifests change on main", () => {
    const workflow = parse(readFileSync(".github/workflows/new-plugin-notify.yml", "utf8")) as {
      on: { push: { branches: string[]; paths: string[] } };
      permissions: Record<string, string>;
      jobs: {
        notify: {
          permissions: Record<string, string>;
          steps: { uses?: string; with?: Record<string, unknown>; env?: Record<string, string> }[];
        };
      };
    };
    expect(workflow.on).toEqual({
      push: { branches: ["main"], paths: ["extensions/*/openclaw.plugin.json"] },
    });
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs.notify.permissions).toEqual({ contents: "read" });
    const checkout = workflow.jobs.notify.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(checkout?.with?.ref).toBe("${{ github.sha }}");
    const send = workflow.jobs.notify.steps.at(-1);
    expect(send?.env?.BARNACLE_DISCORD_BOT_TOKEN).toBe("${{ secrets.BARNACLE_DISCORD_BOT_TOKEN }}");
  });

  it("posts one maintainer message for newly added plugins and ignores moves and edits", () => {
    const { root, git, manifest, before } = repo();
    manifest("gbrain", {
      id: "gbrain",
      name: "GBrain",
      description: "Connects OpenClaw to a GBrain brain.",
    });
    manifest("memory-core", { id: "memory-core", name: "Memory Core", description: "Edited." });
    mkdirSync(join(root, "extensions", "new-home"));
    renameSync(
      join(root, "extensions", "old-name", "openclaw.plugin.json"),
      join(root, "extensions", "new-home", "openclaw.plugin.json"),
    );
    git("add", "-A");
    git("commit", "-q", "-m", "feat: add gbrain (#200625)");
    const after = git("rev-parse", "HEAD");

    const result = run(root, { BEFORE_SHA: before, AFTER_SHA: after });

    expect(result.status, result.output).toBe(0);
    expect(result.posts).toHaveLength(1);
    expect(result.posts[0]).toMatchObject({
      url: `https://discord.com${messagesPath}`,
      authorization: "Bot synthetic-bot-token",
      body: {
        flags: 4,
        allowed_mentions: { parse: [] },
        nonce: `plugin-${after.slice(0, 18)}`,
        enforce_nonce: true,
      },
    });
    expect(result.posts.at(0)?.body?.content).toBe(
      [
        "🧩 **New plugin alert!** A new plugin was merged into main:",
        "• [**GBrain**](https://github.com/openclaw/openclaw/tree/main/extensions/gbrain) (`gbrain`) — Connects OpenClaw to a GBrain brain.",
        `[**View commit ↗**](https://github.com/openclaw/openclaw/commit/${after})`,
      ].join("\n"),
    );
  });

  it.each([
    { count: 6, nameLength: 10, omitted: false },
    { count: 25, nameLength: 80, omitted: true },
  ])("keeps one complete alert for a batch of $count plugins", ({ count, nameLength, omitted }) => {
    const { root, git, manifest, before } = repo();
    for (let index = 0; index < count; index += 1) {
      const id = `plugin-${String(index).padStart(2, "0")}`;
      manifest(id, { id, name: id.padEnd(nameLength, "x"), description: "D".repeat(300) });
    }
    git("add", "-A");
    git("commit", "-q", "-m", "add plugin batch");
    const after = git("rev-parse", "HEAD");
    const result = run(root, { BEFORE_SHA: before, AFTER_SHA: after });

    expect(result.status, result.output).toBe(0);
    expect(result.posts).toHaveLength(1);
    const content = result.posts.at(0)?.body?.content ?? "";
    expect(content.length).toBeLessThanOrEqual(2_000);
    const lines = content.split("\n");
    expect(lines.at(-1)).toBe(
      `[**View commit ↗**](https://github.com/openclaw/openclaw/commit/${after})`,
    );
    const entries = lines.filter((line) => line.startsWith("• "));
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((line) => line.endsWith("`)"))).toBe(true);
    if (omitted) {
      expect(entries.length).toBeLessThan(count);
      expect(lines).toContain(`… and ${count - entries.length} more (see commit).`);
    } else {
      expect(entries).toHaveLength(count);
    }
  });

  it("stays silent without new plugins and retries one idempotent send", () => {
    const { root, git, manifest, before } = repo();
    manifest("memory-core", { id: "memory-core", name: "Memory Core", description: "Edited." });
    git("commit", "-q", "-am", "edit");
    const edited = git("rev-parse", "HEAD");
    const silent = run(root, {
      BEFORE_SHA: before,
      AFTER_SHA: edited,
      BARNACLE_DISCORD_BOT_TOKEN: "",
    });
    expect(silent.status, silent.output).toBe(0);
    expect(silent.posts).toHaveLength(0);

    manifest("gbrain", { id: "gbrain", name: "GBrain" });
    git("add", "-A");
    git("commit", "-q", "-m", "add");
    const retried = run(
      root,
      { BEFORE_SHA: edited, AFTER_SHA: git("rev-parse", "HEAD") },
      {
        [messagesPath]: [
          { error: "socket closed" },
          { status: 429, body: { retry_after: 2 } },
          { body: { id: "1" } },
        ],
      },
    );
    expect(retried.status, retried.output).toBe(0);
    expect(retried.posts).toHaveLength(3);
    expect(new Set(retried.posts.map(({ body }) => body?.nonce)).size).toBe(1);
    expect(retried.waits).toEqual([1_000, 2_000]);
  });

  it("fails visibly without leaking the token when secrets are missing", () => {
    const { root, git, manifest, before } = repo();
    manifest("gbrain", { id: "gbrain", name: "GBrain" });
    git("add", "-A");
    git("commit", "-q", "-m", "add");
    const result = run(root, {
      BEFORE_SHA: before,
      AFTER_SHA: git("rev-parse", "HEAD"),
      DISCORD_MAINTAINERS_CHANNEL_ID: "",
    });
    expect(result.status).toBe(1);
    expect(result.posts).toHaveLength(0);
    expect(result.output).toContain(
      "Set BARNACLE_DISCORD_BOT_TOKEN and DISCORD_MAINTAINERS_CHANNEL_ID",
    );
    expect(result.output).not.toContain("synthetic-bot-token");
  });
});

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerBundledLinuxProcessOwnerFixture, withTempDir } from "openclaw/plugin-sdk/test-env";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { runClaudeCodeBrowserLogin } from "./cli-browser-login.js";

const CALLBACK = "https://platform.claude.com/oauth/code/callback";
const APPROVAL =
  "https://claude.com/cai/oauth/authorize?state=fixture-state&redirect_uri=" +
  encodeURIComponent(CALLBACK);
const CODE = "fixture-code#fixture-state";

async function withClaude(run: (env: NodeJS.ProcessEnv, dir: string) => Promise<void>) {
  await withTempDir("claude-browser-login-", async (dir) => {
    const env = {
      PATH: dir,
      HOME: dir,
      CLAUDE_CONFIG_DIR: path.join(dir, "config"),
      CLAUDE_SECURESTORAGE_CONFIG_DIR: path.join(dir, "store"),
      ANTHROPIC_API_KEY: "ignored-fixture-key",
      CLAUDE_CODE_OAUTH_TOKEN: "ignored-fixture-token",
      BROWSER: path.join(dir, "desktop"),
      FIXTURE_LINK: APPROVAL,
    };
    await writeFile(env.BROWSER, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(
      path.join(dir, "claude"),
      [
        "#!" + process.execPath,
        'const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");',
        'const { spawnSync } = require("node:child_process"), env = process.env, dir = env.HOME;',
        "assert.equal(env.ANTHROPIC_API_KEY, undefined); assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);",
        'assert.equal(env.CLAUDE_CONFIG_DIR, path.join(dir, "config")); assert.equal(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, path.join(dir, "store"));',
        'if (process.argv[3] === "status") {',
        '  assert.deepEqual(process.argv.slice(2), ["auth", "status", "--json"]);',
        '  assert.ok(fs.existsSync(path.join(dir, "submitted")));',
        '  process.stdout.write(JSON.stringify({loggedIn: env.FIXTURE_ERROR !== "status", authMethod: env.FIXTURE_ERROR === "api-key" ? "api_key" : "claude.ai"}));',
        "} else {",
        '  assert.deepEqual(process.argv.slice(2), ["auth", "login"]);',
        "  assert.equal(process.stdin.isTTY, undefined); assert.equal(process.stdout.isTTY, undefined);",
        '  assert.equal(env.BROWSER, "/usr/bin/false"); assert.equal(env.NO_COLOR, "1"); assert.equal(env.TERM, "dumb");',
        '  assert.equal(spawnSync(env.BROWSER, [env.FIXTURE_LINK], {stdio:"ignore"}).status, 1);',
        '  fs.writeFileSync(path.join(dir, "pid"), String(process.pid));',
        '  const output = "Opening browser to sign in…\\nIf the browser didn\'t open, visit: " + env.FIXTURE_LINK + "\\r\\nPaste code here if prompted > ";',
        "  async function print() { for (let i=0; i<output.length; i+=17) { process.stdout.write(output.slice(i,i+17)); await new Promise(setImmediate); } }",
        "  print();",
        '  require("node:readline").createInterface({input:process.stdin}).on("line", code => {',
        '    assert.equal(code, "fixture-code#fixture-state");',
        '    fs.writeFileSync(path.join(dir, "submitted"), "yes");',
        '    if (env.FIXTURE_ERROR === "exit" || env.FIXTURE_ERROR === "bad-input") process.stderr.write((env.FIXTURE_ERROR === "bad-input" ? "Invalid code. " : "Native sign-in error: ") + code + " " + env.FIXTURE_LINK + "\\n");',
        '    if (env.FIXTURE_ERROR !== "bad-input") process.exit(env.FIXTURE_ERROR === "exit" ? 1 : 0);',
        "  });",
        "}",
      ].join("\n"),
      { mode: 0o755 },
    );
    await run(env, dir);
  });
}

describe.skipIf(process.platform === "win32")("private Claude Code browser login", () => {
  // The registered process owner is shared by all cases, unlike each fake Claude home.
  beforeAll(async () => {
    if (process.platform !== "linux") {
      return undefined;
    }
    const dir = await mkdtemp(path.join(tmpdir(), "claude-login-owner-"));
    await registerBundledLinuxProcessOwnerFixture(dir);
    return () => rm(dir, { recursive: true, force: true });
  });

  it("delivers the complete split link, writes the private answer only to stdin, and verifies the native store", async ({
    signal,
  }) => {
    await withClaude(async (env) => {
      const steps: string[] = [];
      await runClaudeCodeBrowserLogin({
        beforePersistentEffect: () => {
          steps.push("submit");
        },
        env,
        signal,
        openUrl: async (url) => {
          expect(url).toBe(APPROVAL);
          steps.push("browser");
        },
        promptCode: async () => {
          steps.push("code");
          return CODE;
        },
      });
      expect(steps).toEqual(["browser", "code", "submit"]);
    });
  });

  it.for([
    APPROVAL.replace("claude.com/", "claude.com.example.test/"),
    APPROVAL.replace("https:", "http:"),
    APPROVAL.replace("/cai/oauth/authorize", "/other"),
    APPROVAL + "&redirect_uri=https://example.test/",
    APPROVAL.replace(encodeURIComponent(CALLBACK), "https://example.test/"),
  ])("rejects an unexpected destination before either callback (%#)", async (url, { signal }) => {
    await withClaude(async (env) => {
      const openUrl = vi.fn(),
        promptCode = vi.fn();
      await expect(
        runClaudeCodeBrowserLogin({
          beforePersistentEffect: vi.fn(),
          env: { ...env, FIXTURE_LINK: url },
          signal,
          openUrl,
          promptCode,
        }),
      ).rejects.toThrow(/^Claude Code sign-in did not complete\. Try again\.$/);
      expect(openUrl).not.toHaveBeenCalled();
      expect(promptCode).not.toHaveBeenCalled();
    });
  });

  it.for(["bad-input", "exit", "status", "api-key", "callback"])(
    "keeps %s failure text private",
    async (mode, { signal }) => {
      await withClaude(async (env, dir) => {
        const promptCode = vi.fn(async () => {
          if (mode === "callback") {
            throw new Error(CODE + APPROVAL);
          }
          return CODE;
        });
        const login = runClaudeCodeBrowserLogin({
          beforePersistentEffect: vi.fn(),
          env: { ...env, FIXTURE_ERROR: mode },
          signal,
          openUrl: async () => {},
          promptCode,
        });
        await expect(login).rejects.toThrow(
          mode === "status" || mode === "api-key"
            ? /^Claude Code could not verify the sign-in\. Try again\.$/
            : /^Claude Code sign-in did not complete\. Try again\.$/,
        );
        expect(promptCode).toHaveBeenCalledOnce();
        if (mode !== "callback") {
          expect(await readFile(path.join(dir, "submitted"), "utf8")).toBe("yes");
        }
      });
    },
  );

  it("never submits the code when the native login loses authorization at the last step", async ({
    signal,
  }) => {
    await withClaude(async (env, dir) => {
      const steps: string[] = [];
      await expect(
        runClaudeCodeBrowserLogin({
          env,
          signal,
          openUrl: async () => {
            steps.push("browser");
          },
          promptCode: async () => {
            steps.push("answer");
            return CODE;
          },
          beforePersistentEffect: () => {
            steps.push("guard");
            throw new Error("Provider disabled");
          },
        }),
      ).rejects.toThrow("Claude Code sign-in did not complete");
      expect(steps).toEqual(["browser", "answer", "guard"]);
      await expect(readFile(path.join(dir, "submitted"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  it.for(["cancel browser", "timeout code"])(
    "%s reaps the child without waiting for the user",
    async (mode, { signal }) => {
      await withClaude(async (env, dir) => {
        const stop = new AbortController();
        const deadline = new AbortController();
        using timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
        const release = Promise.withResolvers<void>();
        const openUrl = async () => {
          if (mode === "cancel browser") {
            stop.abort(new Error(APPROVAL));
            await release.promise;
          }
        };
        const promptCode = vi.fn(async () => {
          deadline.abort();
          await release.promise;
          return CODE;
        });
        try {
          await expect(
            runClaudeCodeBrowserLogin({
              beforePersistentEffect: vi.fn(),
              env,
              signal: AbortSignal.any([signal, stop.signal]),
              openUrl,
              promptCode,
            }),
          ).rejects.toThrow(
            mode === "cancel browser"
              ? /^Claude Code sign-in was cancelled\.$/
              : /^Claude Code sign-in timed out\. Try again\.$/,
          );
          expect(timeout).toHaveBeenCalledWith(300_000);
          const pid = Number(await readFile(path.join(dir, "pid"), "utf8"));
          expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
        } finally {
          release.resolve();
        }
        expect(promptCode).toHaveBeenCalledTimes(mode === "cancel browser" ? 0 : 1);
      });
    },
  );
});

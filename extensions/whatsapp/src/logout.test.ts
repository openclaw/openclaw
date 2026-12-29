import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";

const runtime = createRuntimeSpies();

describe("web logout", () => {
  let fixtureRoot = "";
  let caseId = 0;
  let logoutWeb: typeof import("./auth-store.js").logoutWeb;

  beforeAll(async () => {
    fixtureRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), "openclaw-test-web-logout-"));
    vi.stubEnv("OPENCLAW_OAUTH_DIR", path.join(fixtureRoot, "oauth"));
    ({ logoutWeb } = await import("./auth-store.js"));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await fsPromises.rm(fixtureRoot, { recursive: true, force: true });
  });

  const createAuthCase = async (files: Record<string, string> = {}, external = false) => {
    const parent = external ? "external" : "oauth/whatsapp";
    const dir = path.join(fixtureRoot, parent, `case-${caseId++}`);
    await fsPromises.mkdir(dir, { recursive: true });
    await Promise.all(
      Object.entries(files).map(async ([name, contents]) => {
        await fsPromises.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
        await fsPromises.writeFile(path.join(dir, name), contents, "utf-8");
      }),
    );
    return dir;
  };

  const expectPreserved = async (authDir: string, targetDir: string, files: string[]) => {
    expect(await logoutWeb({ authDir, runtime })).toBe(false);
    for (const file of [authDir, ...files.map((name) => path.join(targetDir, name))]) {
      expect(fs.existsSync(file)).toBe(true);
    }
  };

  beforeEach(() => {
    vi.stubEnv("OPENCLAW_OAUTH_DIR", path.join(fixtureRoot, "oauth"));
    vi.clearAllMocks();
  });

  it("removes oauth.json too when not using legacy auth dir", async () => {
    const authDir = await createAuthCase({
      "creds.json": "{}",
      "oauth.json": '{"token":true}',
      "session-abc.json": "{}",
    });
    expect(await logoutWeb({ authDir, runtime })).toBe(true);
    expect(fs.existsSync(authDir)).toBe(false);
  });

  it("no-ops when nothing to delete", { timeout: 15_000 }, async () => {
    expect(await logoutWeb({ authDir: await createAuthCase(), runtime })).toBe(false);
    expect(runtime.log).toHaveBeenCalled();
  });

  it("does not delete custom auth directories outside the OpenClaw auth root", async () => {
    const files = {
      "creds.json": "{}",
      "oauth.json": '{"token":true}',
      "notes.txt": "keep",
      "nested/session-abc.json": "keep",
    };
    const authDir = await createAuthCase(files, true);
    await expectPreserved(authDir, authDir, Object.keys(files));
  });

  it.each([
    { kind: "a symlink to an external auth directory", suffix: "", external: true },
    { kind: "a symlink to an external parent", suffix: "default", external: true },
    { kind: "a symlink to another managed parent", suffix: "default", external: false },
  ])("skips cleanup through $kind", async ({ suffix, external }) => {
    const targetRoot = await createAuthCase(
      {
        [path.join(suffix, "creds.json")]: "{}",
        [path.join(suffix, "notes.txt")]: "keep",
      },
      external,
    );
    const link = path.join(fixtureRoot, "oauth", "whatsapp", `linked-${caseId++}`);
    await fsPromises.mkdir(path.dirname(link), { recursive: true });
    await fsPromises.symlink(targetRoot, link, "dir");
    await expectPreserved(path.join(link, suffix), path.join(targetRoot, suffix), [
      "creds.json",
      "notes.txt",
    ]);
  });
});

describe("whatsapp plugin logout", () => {
  let oauthDir = "";
  let whatsappPlugin: typeof import("./channel.js").whatsappPlugin;

  beforeAll(async () => {
    ({ whatsappPlugin } = await import("./channel.js"));
    await (await import("./channel-runtime-loader.js")).loadWhatsAppChannelRuntime();
  }, 60_000);

  beforeEach(async () => {
    oauthDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "openclaw-test-wa-plugin-logout-"));
    vi.stubEnv("OPENCLAW_OAUTH_DIR", oauthDir);
    vi.clearAllMocks();
    for (const dir of ["default", "work", "gongzuo"]) {
      await fsPromises.mkdir(path.join(oauthDir, "whatsapp", dir), { recursive: true });
      await fsPromises.writeFile(path.join(oauthDir, "whatsapp", dir, "creds.json"), "{}");
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fsPromises.rm(oauthDir, { recursive: true, force: true });
  });

  async function logout(accountId: string, listDefault = true) {
    const cfg = {
      channels: {
        whatsapp: {
          accounts: {
            ...(listDefault ? { default: {} } : {}),
            work: {},
            工作: { authDir: path.join(oauthDir, "whatsapp", "gongzuo") },
          },
        },
      },
    } as OpenClawConfig;
    const account = whatsappPlugin.config.resolveAccount(cfg, accountId);
    const result = await whatsappPlugin.gateway!.logoutAccount!({
      cfg,
      accountId,
      account,
      runtime,
    });
    const remaining = ["default", "work", "gongzuo"].filter((dir) =>
      fs.existsSync(path.join(oauthDir, "whatsapp", dir, "creds.json")),
    );
    return { result, remaining };
  }

  it.each([
    ["客服", true],
    ["!!!", true],
    ["__proto__", true],
    ["客服", false],
  ])(
    "keeps the default account's credentials for unlisted account %j (default listed: %s)",
    async (accountId, listDefault) => {
      expect(await logout(accountId, listDefault)).toEqual({
        result: { cleared: false },
        remaining: ["default", "work", "gongzuo"],
      });
      expect(runtime.error).toHaveBeenCalledExactlyOnceWith(
        `No WhatsApp account ${JSON.stringify(accountId)} is configured, so no saved auth was cleared. Run \`openclaw channels status --channel whatsapp --json\` to list account IDs.`,
      );
    },
  );

  it.each([
    ["工作", ["default", "work"]],
    ["Work", ["default", "gongzuo"]],
    ["default", ["work", "gongzuo"]],
  ])("clears only account %j", async (accountId, remaining) => {
    expect(await logout(accountId)).toEqual({
      result: { cleared: true, loggedOut: true },
      remaining,
    });
  });
});

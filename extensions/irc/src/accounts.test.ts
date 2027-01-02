import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { listIrcAccountIds, resolveDefaultIrcAccountId, resolveIrcAccount } from "./accounts.js";
import type { CoreConfig } from "./types.js";

function asConfig(irc: unknown): CoreConfig {
  return { channels: { irc } } as CoreConfig;
}

describe("listIrcAccountIds", () => {
  it("keeps the implicit default account when named accounts are added to top-level connection config", () => {
    const cfg = asConfig({
      host: "irc.example.com",
      nick: "claw",
      accounts: {
        work: {
          enabled: false,
          host: "irc-work.example.com",
          nick: "claw-work",
        },
      },
    });

    expect(listIrcAccountIds(cfg)).toEqual(["default", "work"]);
    expect(resolveDefaultIrcAccountId(cfg)).toBe("default");
  });
});

describe("resolveIrcAccount", () => {
  let fixtureDirectory: string;
  let fixturePasswordFile: string;

  beforeAll(() => {
    fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-irc-password-"));
    fixturePasswordFile = path.join(fixtureDirectory, "password.txt");
    fs.writeFileSync(fixturePasswordFile, "file\n", "utf8");
  });

  afterAll(() => fs.rmSync(fixtureDirectory, { recursive: true, force: true }));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["work", undefined, "work", "work"],
    ["home", undefined, "home", "home"],
    ["null", null, "work", "work"],
    ["empty", "", "work", "work"],
    ["spaces", "  ", " WORK ", "work"],
    ["explicit", " HOME ", "work", "home"],
    ["literal default", "default", "work", "default"],
    ["unknown ID", "other", "work", "other"],
    ["absent preference", undefined, undefined, "default"],
    ["empty preference", undefined, "", "default"],
    ["blank preference", undefined, "  ", "default"],
    ["unknown preference", undefined, "missing", "default"],
  ] as const)("selects the IRC connection for %s", (_, accountId, defaultAccount, expected) => {
    const base = { host: "base.invalid", nick: "base" };
    const work = { host: "work.invalid", nick: "work" };
    const home = { host: "home.invalid", nick: "home" };
    const cfg = asConfig({ ...base, defaultAccount, accounts: { work, home } });
    const connection = expected === "work" ? work : expected === "home" ? home : base;
    expect(resolveIrcAccount({ cfg, accountId })).toMatchObject({
      accountId: expected,
      ...connection,
      config: connection,
    });
  });

  it.each([
    ["named only", "work", "work"],
    ["implicit choice", undefined, "home"],
    ["environment", "work", "work"],
  ] as const)("resolves without a top-level connection: %s", (source, defaultAccount, expected) => {
    vi.stubEnv("IRC_HOST", source === "environment" ? "base.invalid" : undefined);
    vi.stubEnv("IRC_NICK", source === "environment" ? "base" : undefined);
    const cfg = asConfig({
      defaultAccount,
      accounts: {
        work: { host: "work.invalid", nick: "work" },
        home: { host: "home.invalid", nick: "home" },
      },
    });
    expect(resolveIrcAccount({ cfg })).toMatchObject({ accountId: expected, nick: expected });
  });

  it.each([
    ["disabled", { enabled: false }, { enabled: false, configured: true }],
    ["incomplete", { host: " " }, { enabled: true, configured: false }],
  ] as const)("keeps a %s named default visible", (_, work, status) => {
    const cfg = asConfig({
      host: "base.invalid",
      nick: "base",
      defaultAccount: "work",
      accounts: { work },
    });
    expect(resolveIrcAccount({ cfg })).toMatchObject({ accountId: "work", ...status });
  });

  it.each([
    { accountId: "default", credential: "password" },
    { accountId: "default", credential: "nickserv" },
  ])(
    "isolates an unavailable $credential SecretRef for $accountId",
    ({ accountId, credential }) => {
      vi.stubEnv("IRC_PASSWORD", "ambient-server-secret");
      vi.stubEnv("IRC_NICKSERV_PASSWORD", "ambient-nickserv-secret");

      const ref = { source: "env", provider: "default", id: "IRC_UNAVAILABLE_EXPLICIT_SECRET" };
      const account = resolveIrcAccount({
        cfg: asConfig({
          accounts: {
            [accountId]: {
              host: "irc.example.com",
              nick: "openclaw",
              ...(credential === "password"
                ? { password: ref, passwordFile: fixturePasswordFile }
                : { nickserv: { password: ref, passwordFile: fixturePasswordFile } }),
            },
          },
        }),
        accountId,
      });

      expect(account.configured).toBe(true);
      expect(account.tokenStatus).toBe("configured_unavailable");
      if (credential === "password") {
        expect(account.password).toBe("");
        expect(account.passwordSource).toBe("config");
      } else {
        expect(account.config.nickserv?.password).toBeUndefined();
      }
    },
  );

  it.each<[string, string, string, string, boolean, string]>([
    ["password", "default", "plain", "env", true, "env"],
    ["password", "default", "plain", "", true, "file"],
    ["password", "work", "plain", "env", false, "plain"],
    ["nickserv", "work", "", "env", true, "file"],
  ])(
    "preserves %s precedence for %s (plaintext=%s, env=%s, file=%s => %s)",
    (credential, accountId, plaintext, env, file, expected) => {
      vi.stubEnv(credential === "password" ? "IRC_PASSWORD" : "IRC_NICKSERV_PASSWORD", env);

      const credentialConfig = {
        password: plaintext,
        ...(file ? { passwordFile: fixturePasswordFile } : {}),
      };
      const account = resolveIrcAccount({
        cfg: asConfig({
          accounts: {
            [accountId]: {
              host: "irc.example.com",
              nick: "openclaw",
              ...(credential === "password" ? credentialConfig : { nickserv: credentialConfig }),
            },
          },
        }),
        accountId,
      });

      expect(credential === "password" ? account.password : account.config.nickserv?.password).toBe(
        expected,
      );
      expect(account.tokenStatus).toBe("available");
    },
  );

  it.runIf(process.platform !== "win32")("isolates symlinked password files", () => {
    const passwordLink = path.join(fixtureDirectory, "password-link.txt");
    fs.symlinkSync(fixturePasswordFile, passwordLink);

    const cfg = asConfig({
      host: "irc.example.com",
      nick: "claw",
      passwordFile: passwordLink,
    });

    const account = resolveIrcAccount({ cfg });
    expect(account.password).toBe("");
    expect(account.passwordSource).toBe("passwordFile");
    expect(account.tokenStatus).toBe("configured_unavailable");
    expect(account.credentialDiagnostics).toEqual([
      {
        code: "CREDENTIAL_FILE_UNAVAILABLE",
        path: "channels.irc.accounts.default.passwordFile",
        reason: "symlink",
      },
    ]);
    expect(JSON.stringify(account.credentialDiagnostics)).not.toContain(passwordLink);
  });

  it.runIf(process.platform !== "win32")("isolates symlinked NickServ password files", () => {
    const passwordLink = path.join(fixtureDirectory, "nickserv-password-link.txt");
    fs.symlinkSync(fixturePasswordFile, passwordLink);

    const cfg = asConfig({
      host: "irc.example.com",
      nick: "claw",
      nickserv: {
        passwordFile: passwordLink,
      },
    });

    const account = resolveIrcAccount({ cfg });
    expect(account.config.nickserv?.password).toBeUndefined();
    expect(account.tokenStatus).toBe("configured_unavailable");
    expect(account.credentialDiagnostics).toEqual([
      {
        code: "CREDENTIAL_FILE_UNAVAILABLE",
        path: "channels.irc.accounts.default.nickserv.passwordFile",
        reason: "symlink",
      },
    ]);
    expect(JSON.stringify(account.credentialDiagnostics)).not.toContain(passwordLink);
  });

  it("does not fall through from a missing explicit password file", () => {
    const passwordFile = path.join(fixtureDirectory, "missing-password.txt");
    const account = resolveIrcAccount({
      cfg: asConfig({
        accounts: {
          work: {
            host: "irc.example.com",
            nick: "claw",
            password: "test-password",
            passwordFile,
          },
        },
      }),
      accountId: "work",
    });

    expect(account.password).toBe("");
    expect(account.passwordSource).toBe("passwordFile");
    expect(account.tokenStatus).toBe("configured_unavailable");
    expect(JSON.stringify(account.credentialDiagnostics)).not.toContain(passwordFile);
  });

  it("preserves shared NickServ config when an account overrides one NickServ field", () => {
    const account = resolveIrcAccount({
      cfg: asConfig({
        host: "irc.example.com",
        nick: "claw",
        nickserv: {
          service: "NickServ",
        },
        accounts: {
          work: {
            nickserv: {
              registerEmail: "work@example.com",
            },
          },
        },
      }),
      accountId: "work",
    });

    expect(account.config.nickserv).toEqual({
      service: "NickServ",
      registerEmail: "work@example.com",
    });
  });
});

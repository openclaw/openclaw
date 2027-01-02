import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA } from "../config/bundled-channel-config-metadata.generated.js";
import {
  hideConfigNames,
  redactPublicSupportDiagnosticLine,
  redactSupportDiagnosticLine,
  redactSupportString,
  redactTextForSupport,
  sanitizeSupportConfigValue,
  sanitizeSupportSnapshotValue,
} from "./diagnostic-support-redaction.js";
import { registerSecretValueForRedaction } from "./secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "./secret-redaction-registry.test-support.js";

function fakeAwsSecretAccessKey(): string {
  return fakeRepeatedToken(["A", "b", "9", "/"]);
}

function fakeAwsSecretAccessKeyWithPadding(): string {
  return fakeRepeatedToken(["A", "b", "9", "="]);
}

function fakeJwtAwsSecretShapedSegment(): string {
  return fakeRepeatedToken(["A", "b", "9", "C"]);
}

function fakeCommitHash(): string {
  return `${"0123456789abcdef".repeat(2)}01234567`;
}

function fakeLowercaseBase36Identifier(): string {
  return `${"z".repeat(39)}1`;
}

function fakeFlyTokenWithAwsShapedBody(): string {
  return `FlyV1 fm123_${fakeAwsSecretAccessKeyWithPadding()}_${"tail".repeat(20)}`;
}

function fakeCommaDelimitedFlyTokenWithAwsShapedBody(): string {
  return `FlyV1 fm123_headheadheadheadheadheadheadhead,${fakeAwsSecretAccessKeyWithPadding()},${"tail".repeat(20)}`;
}

function fakeRepeatedToken(chars: readonly string[], length = 40): string {
  return Array.from({ length }, (_entry, index) => chars[index % chars.length] ?? "A").join("");
}

describe("diagnostic support redaction", () => {
  const tempDir = path.join(os.tmpdir(), "openclaw-support-redaction-test");
  const npmLayoutRefusal =
    "The npm global install layout cannot stage a candidate. Reinstall with npm into its default global layout, then retry the update.";

  it("redacts newly registered secrets on the next capture", () => {
    const context = { env: {}, stateDir: tempDir };
    try {
      const values = [{ source: "workspace" }, { source: "bundled" }, { source: "project" }];
      expect(sanitizeSupportSnapshotValue(values, context)).toEqual(values);
      registerSecretValueForRedaction("source");
      expect(sanitizeSupportSnapshotValue({ source: "workspace" }, context)).toEqual({
        "<identifier#1>": "workspace",
      });
    } finally {
      resetSecretRedactionRegistryForTest();
    }
  });

  it.each([
    "Update database backup volume: needs 8.5 GiB; available 7.8 GiB",
    "Update database rollback volume: needs 80 MiB; available 70 MiB",
    "schema migration required",
    "database schema newer than candidate",
    "plugin load failed",
    "port in use",
    "readiness timeout",
    "startup crash with signal SIGTERM",
    "native module missing",
    "native module ABI mismatch",
    "startup ran out of memory",
    "Package rollback stat changed: fields=size,mtimeNs,ctimeNs",
    "Package rollback stat changed: fields=dev,ino,mode,uid,gid,nlink,size,mtimeNs,ctimeNs",
    "Package rollback original inode unavailable",
  ])("admits only the exact public diagnostic template %s", (message) => {
    const context = { env: {}, stateDir: tempDir };
    expect(redactPublicSupportDiagnosticLine(message, context)).toBe(message);
    expect(redactPublicSupportDiagnosticLine(`${message} private-tenant`, context)).toBe(
      "[redacted-diagnostic]",
    );
  });

  it.each([
    `'/synthetic/private owner/state.sqlite' private suffix`,
    `'/synthetic/o'brien/customer.sqlite' private suffix`,
    `"/synthetic/private "quoted" owner/state.sqlite" private suffix`,
    String.raw`"C:\Users\Private Owner\state.sqlite" private suffix`,
    String.raw`'\\private-server\private share\state.sqlite' private suffix`,
    `"file:///synthetic/private owner/state.sqlite" private suffix`,
  ])("hides the complete quoted path suffix in %s", (source) => {
    expect(
      redactSupportDiagnosticLine(`EACCES: permission denied, open ${source}`, {
        env: {},
        stateDir: tempDir,
      }),
    ).toBe("EACCES: permission denied, open [redacted-path]");
  });

  it.each([
    ['"dist/index.js": fields=size,mtimeNs,ctimeNs,sha256', true],
    ['"node_modules/.package-lock.json": fields=added', true],
    ['"node_modules/@openclaw/fs-safe/index.js": fields=sha256', true],
    ['".": fields=dev:ino,mode', true],
    ['"/private/state.js": fields=sha256', false],
    ['"../private/state.js": fields=sha256', false],
    ['"node_modules/@private_team/module/index.js": fields=sha256', false],
    ['"node_modules/@org/module/index.js": fields=sha256', false],
    ['"dist/index.js": fields=sha256,private-value', false],
    ['"dist/index.js": fields=sha256; private-text', false],
  ])("bounds public package drift diagnostics: %s", (detail, allowed) => {
    const line = `Package rollback entry ${detail}`;
    expect(redactPublicSupportDiagnosticLine(line, { env: {}, stateDir: tempDir })).toBe(
      allowed ? line : "[redacted-diagnostic]",
    );
  });

  it.each(["size,private-customer", "size; before=private-value"])(
    "rejects private values in package stat classifications: %s",
    (fields) => {
      expect(
        redactPublicSupportDiagnosticLine(`Package rollback stat changed: fields=${fields}`, {
          env: {},
          stateDir: tempDir,
        }),
      ).toBe("[redacted-diagnostic]");
    },
  );

  it.each([
    [
      'journal "operation.sqlite" unsafe: mode=0600 nlink=2 uid=1000; expected owner-only mode nlink=1.',
      true,
    ],
    [
      'journal "operation.sqlite" unsafe: mode=0600 nlink=2 uid=1000; expected owner-only mode nlink=1. Run openclaw doctor --fix.',
      true,
    ],
    [
      'journal "operation.sqlite" unsafe: mode=0600 nlink=2 uid=1000; expected owner-only mode nlink=1. Run openclaw doctor --fix. private-text',
      false,
    ],
    [
      'helper "recovery.mjs" unsafe: mode=0644 nlink=1 uid=1000; expected owner-only mode nlink=1.',
      true,
    ],
    [
      'journal "operation.sqlite" unsafe: mode=0600 nlink=2 uid=1000; expected owner-only mode nlink=1. private-text',
      false,
    ],
    [
      'journal "/private/operation.sqlite" unsafe: mode=0600 nlink=2 uid=1000; expected owner-only mode nlink=1.',
      false,
    ],
    [
      'unknown "operation.sqlite" unsafe: mode=0600 nlink=2 uid=1000; expected owner-only mode nlink=1.',
      false,
    ],
  ])("bounds public package recovery diagnostics: %s", (detail, allowed) => {
    const line = `Package recovery ${detail}`;
    expect(redactPublicSupportDiagnosticLine(line, { env: {}, stateDir: tempDir })).toBe(
      allowed ? line : "[redacted-diagnostic]",
    );
  });

  it.each([
    "EACCES",
    "EPERM",
    "ENOTEMPTY",
    "EEXIST",
    "ETARGET",
    "E404",
    "ENOTFOUND",
    "ECONNRESET",
    "ETIMEDOUT",
    "EOTP",
    "E401",
    "E403",
    "ENOSPC",
    "EINTEGRITY",
  ])("keeps the npm error code %s without publishing its log", (code) => {
    expect(
      redactPublicSupportDiagnosticLine(
        `npm warn private-package\nnpm ERR! code ${code}\nnpm ERR! log /private/example/npm.log at private-host.example`,
        { env: {}, stateDir: tempDir },
      ),
    ).toBe(code);
  });
  it("keeps a closed cause from later npm stderr lines", () => {
    expect(
      redactPublicSupportDiagnosticLine(
        "npm ERR! code EACCES\nnpm ERR! EACCES: permission denied, mkdir '/private/example/cache'\nnpm ERR! private-host.example",
        { env: {}, stateDir: tempDir },
      ),
    ).toBe("EACCES; Permission denied");
  });

  it.each([
    ["Invalid package dist content inventory", " at /private/example/inventory.json"],
    ["Invalid package dist content inventory", ": private-reason token=synthetic-private-token"],
    [
      "Invalid package dist content inventory: malformed metadata",
      " at /private/example/inventory.json",
    ],
    ["Invalid package dist content inventory entry: malformed metadata", " for private-tenant"],
    [
      "Invalid package dist content inventory: content mismatch",
      ` at /private/example/index.js: ${"a".repeat(64)}`,
    ],
    [
      "Invalid package dist content inventory: executable permission mismatch",
      " on private-host.example token=synthetic-private-token",
    ],
    ["attempt state write refused", " for private-tenant at /private/example/state.sqlite"],
    ["sentinel transaction refused", " on private-host.example"],
    ["sentinel transaction unavailable", " for token=synthetic-private-token"],
    ["pipe closed", " for private-host.example token=synthetic-private-token"],
    ["SQLite file generation changed while reading", ": /private/example/openclaw.sqlite"],
    ["SQLite file generation did not stabilize", " during confirmation: /private/example/a.sqlite"],
    [
      "SQLite source did not stabilize; (reason=wal-copy-unstable, attempts=10)",
      " after 3 read-only inspection attempts: /private/x.sqlite",
    ],
    ["SQLite WAL commit header is unavailable or changing", ": /private/example/a.sqlite"],
    ["SQLite WAL commit publication could not be verified", ": /private/example/a.sqlite"],
    ["SQLite snapshot size mismatch", " for /private/example/a.sqlite: expected 4096, got 4112"],
    [
      "SQLite snapshot hash mismatch",
      ` for /private/example/a.sqlite-wal: expected ${"a".repeat(64)}, got ${"b".repeat(64)}`,
    ],
  ])("keeps the fixed failure cause %s without private context", (cause, suffix) => {
    expect(
      redactPublicSupportDiagnosticLine(`Warning: private-host.example\n${cause}${suffix}`, {
        env: {},
        stateDir: tempDir,
      }),
    ).toBe(cause);
  });

  it.each([
    "(reason=private-customer, attempts=10)",
    "(reason=source-disappeared, attempts=1000)",
    "(reason=source-disappeared, attempts=1.5)",
    "(reason=source-disappeared, attempts=0)",
    "ERR_PNPM_PRIVATE_CUSTOMER",
    "ERR_OSSL_PRIVATE_CUSTOMER",
    "EPRIVATE_CUSTOMER",
    "EOTP_PRIVATE_CUSTOMER",
  ])("does not allow arbitrary npm error identifiers (%s)", (code) => {
    expect(
      redactPublicSupportDiagnosticLine(`npm ERR! code ${code}`, { env: {}, stateDir: tempDir }),
    ).toBe("[redacted-diagnostic]");
  });

  it.each([
    [npmLayoutRefusal, npmLayoutRefusal],
    [`${npmLayoutRefusal} private-customer-text`, "[redacted-diagnostic]"],
    [
      "Gateway readiness was not verified; service status: running; startup phase: private-customer-text. Check openclaw --profile private-customer gateway status --deep.",
      "Gateway readiness was not verified; service status: running. Check openclaw gateway status --deep.",
    ],
    [
      "Gateway readiness was not verified; service status: stopped; startup phase: /private/customer/startup. Check openclaw gateway status --deep.",
      "Gateway readiness was not verified; service status: stopped. Check openclaw gateway status --deep.",
    ],
    [
      "Gateway readiness was not verified; service status: unknown; startup phase: waiting for managed service. Check openclaw gateway status --deep.",
      "Gateway readiness was not verified; service status: unknown. Check openclaw gateway status --deep.",
    ],
    [
      "Gateway readiness was not verified; service status: running-private-customer. Check openclaw gateway status --deep.",
      "[redacted-diagnostic]",
    ],
    ["private-customer startup failed", "[redacted-diagnostic]"],
  ])("publishes only closed repair facts (%s)", (message, expected) => {
    expect(redactPublicSupportDiagnosticLine(message, { env: {}, stateDir: tempDir })).toBe(
      expected,
    );
  });

  it("redacts numeric private fields in support snapshots and config", () => {
    const redaction = {
      env: {
        HOME: tempDir,
        OPENCLAW_STATE_DIR: tempDir,
      },
      stateDir: tempDir,
    };

    expect(sanitizeSupportSnapshotValue(15555551212, redaction, "chatId")).toBe("<redacted>");
    expect(sanitizeSupportSnapshotValue(15555551212, redaction, "messageId")).toBe("<redacted>");
    expect(sanitizeSupportSnapshotValue(200, redaction, "statusCode")).toBe(200);
    expect(sanitizeSupportConfigValue(15555551212, redaction, "ownerId")).toBe("<redacted>");
    expect(sanitizeSupportConfigValue(18789, redaction, "port")).toBe(18789);
  });

  it("hides chat and person names in channel config without losing its structure", () => {
    const entry = { requireMention: false };
    const slack = {
      channels: {
        CABCDEFGH: entry,
        c08gqh53ejm: entry,
        general: entry,
        channel: entry,
        "*": entry,
      },
      mentionAliases: { Alice: "U01234567" },
      approvers: ["alice", "bob"],
      defaultTo: "channel:lobby",
      defaultAccount: "work",
      reactionAllowlist: ["alice"],
    };
    const accounts = { work: { channels: { CABCDEFGH: entry } } };
    const sanitized = sanitizeSupportConfigValue(
      {
        channels: {
          slack: { ...slack, accounts },
          unknown: { places: { "place-1": entry }, groups: "damaged", defaultTo: "" },
          telegram: { defaultTo: 12345 },
          irc: { channels: ["lobby", "friends"] },
          modelByChannel: { "nextcloud-talk": { lobby: "openai/gpt-5.5" } },
        },
      },
      { env: {}, stateDir: tempDir },
    );

    expect(sanitized).toEqual({
      channels: {
        slack: {
          channels: {
            "<identifier#3>": entry,
            "<identifier#4>": entry,
            "<identifier#5>": entry,
            "<identifier#6>": entry,
            "*": entry,
          },
          mentionAliases: { "<identifier#7>": "<redacted>" },
          approvers: { redacted: true, count: 2 },
          defaultTo: "<redacted>",
          defaultAccount: "<redacted>",
          reactionAllowlist: { redacted: true, count: 1 },
          accounts: { "<identifier#2>": { channels: { "<identifier#3>": entry } } },
        },
        unknown: { places: { "<identifier#8>": entry }, groups: "damaged", defaultTo: "" },
        telegram: { defaultTo: "<redacted>" },
        irc: { channels: { redacted: true, count: 2 } },
        modelByChannel: { "nextcloud-talk": { "<identifier#1>": "openai/gpt-5.5" } },
      },
    });
  });

  it("keeps account names apart from setting names and hides alias targets", () => {
    const account = { enabled: true, username: "alice" };
    const sanitized = sanitizeSupportConfigValue(
      {
        channels: {
          irc: { accounts: { modelByChannel: account, users: account, token: "synthetic" } },
          signal: { aliases: { ops: "username:Alice.42", lead: "ops" } },
        },
      },
      { env: {}, stateDir: tempDir },
    );
    const hidden = { enabled: true, username: "<redacted>" };

    expect(sanitized).toEqual({
      channels: {
        irc: {
          accounts: {
            "<identifier#1>": hidden,
            "<identifier#2>": "<redacted>",
            "<identifier#3>": hidden,
          },
        },
        signal: { aliases: { "<identifier#4>": "<redacted>", "<identifier#5>": "<redacted>" } },
      },
    });
  });

  it.each(["defaults", "accounts", "aliases", "providers", "channels", "groups", "users", "to"])(
    "treats %s as an ordinary channel or account name",
    (name) => {
      const settings = {
        enabled: true,
        username: "alice",
        groups: { lobby: { requireMention: true } },
      };
      const sanitized = sanitizeSupportConfigValue(
        { channels: { [name]: { ...settings, accounts: { [name]: settings } } } },
        { env: {}, stateDir: tempDir },
      );
      const hidden = {
        enabled: true,
        username: "<redacted>",
        groups: { "<identifier#2>": { requireMention: true } },
      };

      expect(sanitized).toEqual({
        channels: { [name]: { ...hidden, accounts: { "<identifier#1>": hidden } } },
      });
    },
  );

  it("keeps provider names and hides account identifiers", () => {
    const providers = { "fish-audio": { model: "s1" } };
    const sanitized = sanitizeSupportConfigValue(
      {
        channels: {
          discord: { voice: { tts: { providers } }, mentionPatterns: { allowIn: ["lobby"] } },
          signal: { accountUuid: "synthetic-uuid", name: "Alice Example" },
          x: { failureRoute: { channel: "discord", to: "channel:lobby" } },
          modelByChannel: { slack: { channel: "openai/gpt-5.5" } },
          matrix: { autoJoinAllowlist: ["#lobby:example.org"] },
          irc: { accounts: { chat: { host: "irc.example.org" } } },
          "nextcloud-talk": { apiUser: "alice" },
          nostr: { profile: { about: "bot" } },
          clickclack: { workspace: "Alice Research" },
          slack: {
            slashCommand: { name: "helpdesk" },
          },
          raft: { profile: "work" },
          sms: { aliases: { channel: "username:Alice.42", to: "username:Bob.42" } },
        },
      },
      { env: {}, stateDir: tempDir },
    );

    expect(sanitized).toEqual({
      channels: {
        discord: {
          voice: { tts: { providers } },
          mentionPatterns: { allowIn: { redacted: true, count: 1 } },
        },
        signal: { accountUuid: "<redacted>", name: "<redacted>" },
        x: { failureRoute: { channel: "discord", to: "<redacted>" } },
        modelByChannel: { slack: { "<identifier#2>": "openai/gpt-5.5" } },
        matrix: { autoJoinAllowlist: { redacted: true, count: 1 } },
        irc: { accounts: { "<identifier#1>": "<redacted>" } },
        "nextcloud-talk": { apiUser: "<redacted>" },
        nostr: { profile: "<redacted>" },
        clickclack: { workspace: "<redacted>" },
        slack: {
          slashCommand: { name: "helpdesk" },
        },
        raft: { profile: "<redacted>" },
        sms: { aliases: { "<identifier#2>": "<redacted>", "<identifier#3>": "<redacted>" } },
      },
    });
  });

  it("keeps chat settings and hides values that should have been maps", () => {
    const sanitized = sanitizeSupportConfigValue(
      {
        channels: {
          modelByChannel: { googlechat: "Private Lobby", slack: { lobby: "openai/gpt-5.5" } },
          slack: { channels: { chat: { requireMention: false } }, users: "Alice" },
          madeup: { users: { alice: { enabled: true }, bob: { enabled: false } } },
          discord: {
            execApprovals: { target: "dm" },
            voice: { agentSession: { mode: "target", target: "channel:123" } },
          },
        },
      },
      { env: {}, stateDir: tempDir },
    );

    expect(sanitized).toEqual({
      channels: {
        modelByChannel: {
          googlechat: "<redacted>",
          slack: { "<identifier#3>": "openai/gpt-5.5" },
        },
        slack: { channels: { "<identifier#4>": { requireMention: false } }, users: "<redacted>" },
        madeup: {
          users: { "<identifier#1>": { enabled: true }, "<identifier#2>": { enabled: false } },
        },
        discord: {
          execApprovals: { target: "dm" },
          voice: { agentSession: { mode: "target", target: "<redacted>" } },
        },
      },
    });
  });

  it("hides at least as much in channel settings as in other settings", () => {
    type Schema = Record<string, unknown>;
    const redaction = { env: {}, stateDir: tempDir };
    const wrongValues = ["Zebra", 424242, ["Zebra"], [{ note: "Zebra" }], { note: "Zebra" }, null];
    const exposed = new Set<string>();
    let checked = 0;
    const visit = (schema: Schema, trail: string[], wrap: (value: unknown) => unknown) => {
      for (const value of wrongValues) {
        const isHidden = (section: string) =>
          !/Zebra|424242/u.test(
            JSON.stringify(sanitizeSupportConfigValue({ [section]: wrap(value) }, redaction)),
          );
        checked += 1;
        // A chat may be called "chat". Its settings stay readable like those of any other chat.
        if (trail.at(-1)?.endsWith("chat") && typeof value === "object" && !Array.isArray(value)) {
          continue;
        }
        if (isHidden("other") && !isHidden("channels")) {
          exposed.add(`${trail.join(".")} = ${JSON.stringify(value)}`);
        }
      }
      if (trail.length > 8) {
        return;
      }
      const options = [schema, schema.anyOf, schema.oneOf, schema.allOf].flat() as Schema[];
      for (const option of options.filter(Boolean)) {
        for (const [key, child] of Object.entries(option.properties ?? {})) {
          visit(child, [...trail, key], (value) => wrap({ [key]: value }));
        }
        const free = option.additionalProperties;
        for (const name of free && typeof free === "object" ? ["lobby", "chat", "users"] : []) {
          const entry = name === "lobby" ? (free as Schema) : {};
          visit(entry, [...trail, name], (value) => wrap({ [name]: value }));
        }
      }
    };
    const map = (additionalProperties: Schema) => ({ type: "object", additionalProperties });
    visit(map(map({ type: "string" })), ["modelByChannel"], (value) => ({ modelByChannel: value }));
    for (const { channelId, schema } of GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA) {
      for (const id of [channelId, "madeup"]) {
        visit(schema, [id], (value) => ({ [id]: value }));
      }
    }
    visit({}, ["modelByChannel", "googlechat"], (value) => ({
      modelByChannel: { googlechat: value },
    }));

    expect(checked).toBeGreaterThan(10_000);
    expect([...exposed]).toEqual([]);
  });

  it.each([
    ["channels.signal.groups.x.y@g.toolsBySender.q.r@s", "channels.signal.groups.<redacted>"],
    [
      'channels.slack.channels["a.b.C1"].requireMention: must be boolean',
      "channels.slack.channels.<redacted>: must be boolean",
    ],
    [
      'channels["nextcloud-talk"].rooms.lobby.requireMention: must be boolean',
      'channels["nextcloud-talk"].rooms.<redacted>: must be boolean',
    ],
    [
      'channels.madeup["place-1"].x: must be boolean',
      "channels.madeup.<redacted>: must be boolean",
    ],
    [
      'channels.line.groups["Team: Alpha"].requireMention: must be boolean',
      "channels.line.groups.<redacted>: must be boolean",
    ],
    [
      "channels.line.groups.Team: Alpha.toolsBySender.bob: Untyped keys",
      "channels.line.groups.<redacted>",
    ],
    [
      "channels.slack.channels.lobby.bindings.acp: Legacy channel-local ACP bindings were removed; use top-level bindings[] entries.",
      "channels.slack.channels.<redacted>: Legacy channel-local ACP bindings were removed; use top-level bindings[] entries.",
    ],
    [
      "channels.slack.users.lobby.bindings.acp: Legacy channel-local ACP bindings were removed",
      "channels.slack.users.<redacted>: Legacy channel-local ACP bindings were removed",
    ],
    [
      "reload refused, channels.line.groups.lobby is not allowed",
      "reload refused, channels.line.groups.<redacted>",
    ],
    [
      "channels.irc.groups.lobby.x: invalid; channels.slack.accounts.work.dms.bob: required",
      "channels.irc.groups.<redacted>: invalid; channels.slack.accounts.<redacted>: required",
    ],
    [
      'channels.slack: must not have additional properties: "requireMentions", "place-1"',
      "channels.slack: must not have additional properties: <redacted>",
    ],
    [
      'channels.slack: must not have additional properties: "zebrahaus"',
      "channels.slack: must not have additional properties: <redacted>",
    ],
    [
      'tools.web: Unrecognized key: "x_search", gateway.port: must be integer',
      'tools.web: Unrecognized key: "x_search", gateway.port: must be integer',
    ],
    [
      'channels.slack: Unrecognized key: "place-1"; tools.web: Unrecognized key: "x_search"',
      'channels.slack: Unrecognized key: <redacted>; tools.web: Unrecognized key: "x_search"',
    ],
    ['Unrecognized key: "place-1"', "Unrecognized key: <redacted>"],
    [
      'gateway: must not have additional properties: "prot"',
      'gateway: must not have additional properties: "prot"',
    ],
    [
      'config reload skipped (invalid config): gateway: Unrecognized key: "prot"',
      'config reload skipped (invalid config): gateway: Unrecognized key: "prot"',
    ],
    [
      'channels.slack: Unrecognized key: "zebrahaus", gateway: Unrecognized key: "prot"',
      'channels.slack: Unrecognized key: <redacted>, gateway: Unrecognized key: "prot"',
    ],
    [
      'config reload skipped (invalid config): Unrecognized key: "zebrahaus"',
      "config reload skipped (invalid config): Unrecognized key: <redacted>",
    ],
    [
      'agents.list[0].tools: Unrecognized key: "alow"',
      'agents.list[0].tools: Unrecognized key: "alow"',
    ],
    [
      'channels.slack: Unrecognized key: "say "hi" to C1"',
      "channels.slack: Unrecognized key: <redacted>",
    ],
    [
      "Set channels.slack.enabled to true. Then restart.",
      "Set channels.slack.enabled to true. Then restart.",
    ],
    ["channels.slack.botToken: missing", "channels.slack.botToken: missing"],
    [
      "config change detected; evaluating reload (channels.matrix.groups.Team: Alpha)",
      "config change detected; evaluating reload (channels.matrix.groups.<redacted>",
    ],
    [
      "config.patch write actor=cli changedPaths=channels.line.groups.Team: Alpha,gateway.port",
      "config.patch write actor=cli changedPaths=channels.line.groups.<redacted>",
    ],
    [
      "config hot reload applied (channels.slack.enabled, gateway.port)",
      "config hot reload applied (channels.slack.enabled, gateway.port)",
    ],
    [
      "channels.modelByChannel.nextcloud-talk.lobby: invalid",
      "channels.modelByChannel.nextcloud-talk.<redacted>: invalid",
    ],
    [
      "channels.matrix.accounts.team.dm.allowFrom: empty, set channels.matrix.accounts.team.dm.policy",
      "channels.matrix.accounts.<redacted>: empty, set channels.matrix.accounts.<redacted>",
    ],
    [
      "channels.slack.channels.general.x: must be boolean, gateway.port: must be integer",
      "channels.slack.channels.<redacted>: must be boolean, gateway.port: must be integer",
    ],
    [
      'channels.matrix.dm.policy="allowlist" but channels.matrix.dm.allowFrom is empty',
      'channels.matrix.dm.policy="allowlist" but channels.matrix.dm.allowFrom is empty',
    ],
    ["channels.madeup.places.x.y@g.z: invalid", "channels.madeup.places.<redacted>"],
    [
      "channels.modelByChannel.slack.lobby: invalid",
      "channels.modelByChannel.slack.<redacted>: invalid",
    ],
    ["channels.modelByChannel.slack. PrivateLobby", "channels.modelByChannel.slack.<redacted>"],
    ["channels.modelByChannel. slack.lobby: invalid", "channels.modelByChannel.<redacted>"],
    [
      "config change detected; evaluating reload (channels.line.groups. Team Alpha)",
      "config change detected; evaluating reload (channels.line.groups.<redacted>",
    ],
    ["Set channels.slack.groups.* first.", "Set channels.slack.groups.* first."],
    ["channels.line.groups.Team: Alpha: must be boolean", "channels.line.groups.<redacted>"],
    [
      "config change detected; evaluating reload (channels.line.groups.Team:  Alpha)",
      "config change detected; evaluating reload (channels.line.groups.<redacted>",
    ],
    [
      'channels.feishu.defaultAccount="lobby" does not match a configured account key',
      "channels.feishu.defaultAccount=<redacted> does not match a configured account key",
    ],
    ["channels.modelByChannel.team_chat.lobby", "channels.modelByChannel.<redacted>"],
    ["channels.madeup.foo_bar.lobby: invalid", "channels.madeup.<redacted>: invalid"],
    ["starting provider, 3 channels ready", "starting provider, 3 channels ready"],
  ])("cleans config paths in %s", (text, expected) => {
    const redaction = { env: {}, stateDir: tempDir };

    expect(sanitizeSupportSnapshotValue(text, redaction)).toBe(expected);
  });

  it.each([
    "Update refused: configuration is invalid. - channels.slack.channels.lobby.x: must be boolean",
    'channels.slack.channels.lobby: Unrecognized key: "place-1"',
    "config change detected; evaluating reload (channels.matrix.groups.lobby)",
  ])("keeps config paths in the owner's message %s", (text) => {
    const redaction = { env: {}, stateDir: tempDir };

    expect(redactSupportString(text, redaction)).toBe(text);
    expect(redactSupportDiagnosticLine(text, redaction)).toBe(text);
  });

  it("cleans config paths in path fields and keeps file paths intact for masking", () => {
    const stateDir = path.join(tempDir, "Clients: Acme");
    const redaction = { env: {}, stateDir };

    expect(
      sanitizeSupportSnapshotValue(
        {
          issues: [{ path: "channels.line.groups.Team:  Alpha" }],
          cli: { path: path.join(stateDir, "openclaw.json") },
        },
        redaction,
      ),
    ).toEqual({
      issues: [{ path: "channels.line.groups.<redacted>" }],
      cli: { path: "$OPENCLAW_STATE_DIR/openclaw.json" },
    });
  });

  it("keeps hiding a state folder that is named like a config path", () => {
    const stateDir = "/srv/privco/channels.slack.dev";
    const text = `Invalid config at ${stateDir}/openclaw.json: channels.irc.groups.lobby: invalid`;

    expect(sanitizeSupportSnapshotValue({ reason: text }, { env: {}, stateDir })).toEqual({
      reason:
        "Invalid config at $OPENCLAW_STATE_DIR/openclaw.json: channels.irc.groups.<redacted>: invalid",
    });
  });

  it.each([
    "channels.irc.groups.lobby: invalid; ".repeat(20_000),
    "config change ".repeat(20_000) + "channels.irc.groups.lobby",
  ])("cleans every config path in a very long line", (text) => {
    const startedAt = performance.now();
    const cleaned = hideConfigNames(text, { env: {}, stateDir: "/srv/state" });

    expect(cleaned).not.toContain("lobby");
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it("covers every free-form name in the bundled channel schemas", () => {
    const readable = new Set([
      "personas", // Voice settings chosen by the owner.
      "providers", // Speech provider names.
      "stickerSets", // Sticker collections, no people or chats.
    ]);
    // Hidden as a whole: channels named like message content, sign-in settings, tool rules, aliases.
    const hiddenWhole =
      /^(?:googlechat|imessage|synology-chat)\b|\.authorization\.|\.(?:toolsBySender|(?:mentionA|a)liases)$/u;
    const uncovered = new Set<string>();
    const withoutSettings = new Set<string>();
    let covered = 0;
    const visit = (
      schema: Record<string, unknown> | undefined,
      trail: string[],
      wrap: (value: unknown) => unknown,
    ) => {
      if (!schema || trail.length > 14) {
        return;
      }
      for (const branch of ["anyOf", "oneOf", "allOf"]) {
        for (const option of (schema[branch] as Record<string, unknown>[] | undefined) ?? []) {
          visit(option, trail, wrap);
        }
      }
      visit(schema.items as Record<string, unknown> | undefined, trail, (value) => wrap([value]));
      for (const [key, child] of Object.entries(schema.properties ?? {})) {
        const untyped = Object.keys(child).length === 0;
        visit(
          untyped ? { additionalProperties: { type: "unknown" } } : child,
          [...trail, key],
          (value) => wrap({ [key]: value }),
        );
      }
      const free = schema.additionalProperties;
      if (free && typeof free === "object" && Object.keys(free).length > 0) {
        const sanitized = sanitizeSupportConfigValue(
          { channels: wrap({ Zebra: { enabled: true } }) },
          { env: {}, stateDir: tempDir },
        );
        const name = trail.at(-1) ?? "";
        if (!readable.has(name) && !readable.has(trail.at(-2) ?? "")) {
          covered += 1;
          if (JSON.stringify(sanitized).includes("Zebra")) {
            uncovered.add(trail.join("."));
          }
          if (
            !hiddenWhole.test(trail.join(".")) &&
            !/"enabled":true|<truncated>/u.test(JSON.stringify(sanitized))
          ) {
            withoutSettings.add(trail.join("."));
          }
        }
        visit(free as Record<string, unknown>, [...trail, "*"], (value) => wrap({ "1": value }));
      }
    };
    for (const { channelId, schema } of GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA) {
      visit(schema, [channelId], (value) => ({ [channelId]: value }));
    }

    expect(covered).toBeGreaterThan(50);
    expect([...uncovered]).toEqual([]);
    expect([...withoutSettings]).toEqual([]);
  });

  it("retains config value sanitization around credential argument pairs", () => {
    const redaction = { env: { HOME: tempDir }, stateDir: tempDir };
    const opaque = "Zx81SyntheticOpaqueCredential4f9a0c2e77b1";
    expect(
      sanitizeSupportConfigValue(
        {
          args: ["--token", "--dash-prefixed-value", "--port", "8080"],
          extraArgs: [`--password-file=${opaque}\n${opaque}`, "__OPENCLAW_REDACTED__"],
          mcpArgs: ["--url", `https://user:${opaque}@mcp.example/sse`, `${tempDir}/config.json`],
          values: [
            "--token",
            { args: ["--api-key", opaque] },
            "harmless",
            ["--github-pat", opaque],
          ],
        },
        redaction,
      ),
    ).toEqual({
      args: ["--token", "<redacted>", "--port", "8080"],
      extraArgs: ["--password-file=<redacted>", "<redacted>"],
      mcpArgs: [
        "--url",
        "https://<redacted>:<redacted>@mcp.example/sse",
        "$OPENCLAW_STATE_DIR/config.json",
      ],
      values: [
        "--token",
        { args: ["--api-key", "<redacted>"] },
        "harmless",
        ["--github-pat", "<redacted>"],
      ],
    });
  });

  it("masks standalone host and nickname fields without matching adjacent diagnostic names", () => {
    const redaction = { env: {}, stateDir: tempDir };
    const input = {
      host: "irc.private.example.invalid",
      hostname: "machine.private.example.invalid",
      HOSTNAME: "upper.private.example.invalid",
      bindHost: "gateway.private.example.invalid",
      "bind-host": "hyphen.private.example.invalid",
      bind_host: "underscore.private.example.invalid",
      nick: "private_irc_nick",
      nickname: "private_display_nick",
      NICKNAME: "private_upper_nick",
      hostCount: 2,
      hostStatus: "ready",
      ghost: "visible",
      nicknameEnabled: true,
      url: "https://public.example/diagnostics",
    };
    const expected = {
      host: "<redacted>",
      hostname: "<redacted>",
      HOSTNAME: "<redacted>",
      bindHost: "<redacted>",
      "bind-host": "<redacted>",
      bind_host: "<redacted>",
      nick: "<redacted>",
      nickname: "<redacted>",
      NICKNAME: "<redacted>",
      hostCount: 2,
      hostStatus: "ready",
      ghost: "visible",
      nicknameEnabled: true,
      url: "https://public.example/diagnostics",
    };

    expect(sanitizeSupportConfigValue(input, redaction)).toEqual(expected);
    expect(sanitizeSupportSnapshotValue(input, redaction)).toEqual(expected);
  });

  it("blocks prototype keys and caps support sanitizer width", () => {
    const redaction = {
      env: {
        HOME: tempDir,
        OPENCLAW_STATE_DIR: tempDir,
      },
      stateDir: tempDir,
    };
    const wideSnapshot: Record<string, unknown> = {
      ["__proto__"]: "polluted",
      constructor: "polluted",
      prototype: "polluted",
    };
    for (let index = 0; index < 1005; index += 1) {
      wideSnapshot[`field${String(index).padStart(4, "0")}`] = index;
    }

    const snapshot = sanitizeSupportSnapshotValue(wideSnapshot, redaction) as Record<
      string,
      unknown
    >;

    expect(Object.getPrototypeOf(snapshot)).toBe(null);
    expect(Object.hasOwn(snapshot, "__proto__")).toBe(false);
    expect(snapshot.constructor).toBeUndefined();
    expect(snapshot.prototype).toBeUndefined();
    expect(snapshot.field0000).toBe(0);
    expect(snapshot.field0999).toBe(999);
    expect(snapshot.field1000).toBeUndefined();
    expect(snapshot["<truncated>"]).toEqual({
      truncated: true,
      count: 1008,
      limit: 1000,
    });

    const array = sanitizeSupportConfigValue(
      Array.from({ length: 1005 }, (_entry, index) => ({ name: `item-${index}` })),
      redaction,
    ) as Record<string, unknown>;

    expect(Array.isArray(array)).toBe(false);
    expect((array.items as unknown[]).length).toBe(1000);
    expect(array.truncated).toBe(true);
    expect(array.count).toBe(1005);
    expect(array.limit).toBe(1000);
  });

  it("redacts support text identifiers without hiding useful URL hosts", () => {
    const fakeAwsKey = ["ASIA", "IOSFODNN7EXAMPLE"].join("");
    const fakeAwsSecretKey = fakeAwsSecretAccessKey();
    const fakeJwt = [
      "eyJhbGciOiJIUzI1NiIs",
      "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4i",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    ].join(".");
    const jwtWithAwsSecretShapedSegment = [
      "eyJheaderabcd",
      fakeJwtAwsSecretShapedSegment(),
      "signatureabcd123456",
    ].join(".");
    const awsShapedDataUrl = `data:application/octet-stream;base64,${Array.from(
      { length: 40 },
      (_entry, index) => (["A", "b", "9", "+"] as const)[index % 4] ?? "A",
    ).join("")}`;
    const vendorToken = `gAAAA${"b".repeat(24)}`;
    const vendorShapedDataUrl = `data:application/octet-stream;base64,${vendorToken}`;
    const cases = [
      [
        "project top-level /synthetic/skills/example/SKILL.md",
        "project top-level /synthetic/skills/example/SKILL.md",
      ],
      ["vendor ghp_abcdefghij", "vendor ***"],
      [`vendor ${vendorToken}`, "vendor gAAAAb…bbbb"],
      [vendorShapedDataUrl, vendorShapedDataUrl],
      ["é123456:fixtureonlyabcdefghij", "é123456…ghij"],
      [
        "connect wss://support-user:support-password@gateway.example/ws?token=short-token&ok=1",
        "connect wss://<redacted>:<redacted>@gateway.example/ws?token=<redacted>&ok=1",
      ],
      [
        "connect https://gateway.example/ws?access-token=short-token",
        "connect https://gateway.example/ws?access-token=<redacted>",
      ],
      [
        "connect https://gateway.example/ws?hook-token=hook-secret",
        "connect https://gateway.example/ws?hook-token=<redacted>",
      ],
      ["connect https://token@gateway.example/ws", "connect https://<redacted>@gateway.example/ws"],
      ["auth Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==", "auth Basic <redacted>"],
      ["Cookie: sid=secret; theme=light", "Cookie: <redacted>"],
      [`aws ${fakeAwsKey}`, "aws <redacted-aws-key>"],
      [`aws secret ${fakeAwsSecretKey}`, "aws secret <redacted-aws-secret-key>"],
      [
        `aws padded secret ${fakeAwsSecretAccessKeyWithPadding()}`,
        "aws padded secret <redacted-aws-secret-key>",
      ],
      [`data ${awsShapedDataUrl}`, `data ${awsShapedDataUrl}`],
      [`jwt ${fakeJwt}`, "jwt <redacted-jwt>"],
      [`jwt ${jwtWithAwsSecretShapedSegment}`, "jwt <redacted-jwt>"],
      [`provider ${fakeFlyTokenWithAwsShapedBody()}`, "provider FlyV1 …tail"],
      [`provider ${fakeCommaDelimitedFlyTokenWithAwsShapedBody()}`, "provider FlyV1 …tail"],
      [`commit ${fakeCommitHash()}`, `commit ${fakeCommitHash()}`],
      [`id ${fakeLowercaseBase36Identifier()}`, `id ${fakeLowercaseBase36Identifier()}`],
      ["email alice@example.com", "email <redacted-email>"],
      ["matrix @support-user:matrix.example.com", "matrix <redacted-matrix-user>"],
      ["room !support-room:matrix.example.com", "room <redacted-matrix-room>"],
      ["event $F0Zlxky8bavuqH6MK75Av_c7UWFLp550WTQ1EA-F0KM", "event <redacted-matrix-event>"],
      ["event $UPPERCASEMATRIXEVENTID", "event <redacted-matrix-event>"],
      ["event $OPENCLAW_STATE_DIR_PRIVATE", "event <redacted-matrix-event>"],
      ["event $OPENCLAW_STATE_DIR1", "event <redacted-matrix-event>"],
      ["event $PREFIX_OPENCLAW_STATE_DIR", "event <redacted-matrix-event>"],
      ["notify @support_bot now", "notify <redacted-handle> now"],
      ["notify @openclaw now", "notify <redacted-handle> now"],
      ["package @private_team/codex", "package <redacted-handle>/codex"],
      ["package @openclaw_private/codex", "package <redacted-handle>/codex"],
      ["phone 15555551212", "phone <redacted-id>"],
      [
        `config password = ${["support", "password", "1234567890"].join("-")}`,
        "config password = suppor…7890",
      ],
      [
        ["config password", " = ", '"', ["support", "password", "1234567890"].join("-"), '"'].join(
          "",
        ),
        'config password = "suppor…7890"',
      ],
      [
        `config db_password = ${["support", "password", "1234567890"].join("-")}`,
        "config db_password = suppor…7890",
      ],
      [
        `config readonly_db_password = ${["support", "password", "1234567890"].join("-")}`,
        "config readonly_db_password = suppor…7890",
      ],
      [
        `config jdbc.password=${["support", "password", "1234567890"].join("-")}`,
        "config jdbc.password=suppor…7890",
      ],
    ] as const;

    for (const [input, expected] of cases) {
      expect(redactTextForSupport(input)).toBe(expected);
    }
  });

  it("removes channel IDs and keeps build and run identifiers", () => {
    const hex = "e7a8f3b2c1d4e5f6a7b8c9d0e1f2a3b4";
    const channelIds = [
      hex.toUpperCase(),
      `qqbot:c2c:${hex}`,
      `ROBOT1.0_${"aB3-_.".repeat(9)}!`,
      `ou_${hex}`,
      `oc_${hex}`,
      `om_${hex}`,
      "U0ABCDEF123",
      "C0ABCDEF123",
      "D024BE91L",
      "agent:main:slack:channel:c0abcdef123",
      "agent:main:slack:direct:u0abcdef123",
      "agent:main:slack:slash:u0abcdef123",
      "slack:direct:team:t0abcdef123:user:u0abcdef123",
      "slack:channel:team:t0abcdef123:c0abcdef123",
      "agent:main:slack:channel:c0abcdef123:thread:1766834000.123456",
      "1766834000.123456",
      `npub1${"q".repeat(58)}`,
    ];
    const kept = [
      fakeCommitHash().slice(0, 12),
      fakeCommitHash(),
      `sha256:${hex}${hex}`,
      "sha512-4LCcse/U2MHZ63HAJVE+v71o7yOdIe4cZ70Wpf8D/IyjDKYQLV5GD46B+hSTjJsvV5PztjvHoU580EftxjDZFQ==",
      "2026.12.21-release-65b513ad4024-2026-12-25T07-14-20.000Z",
      hex,
      "49663ec3-27f8-489b-8a4c-b29a82edfcd2",
      "C9633DB3-8DCE-4A0B-8C79-D2DEAF4A2680",
      "UNAUTHORIZED",
      "agent:main:slack:channel:general",
      "agent:main:discord:channel:design2026-team",
      "CONFIG_VERSION_2026",
    ];
    for (const id of channelIds) {
      const sanitized = redactTextForSupport(`sender=${id} done`);
      expect(sanitized).toContain("<redacted-id> done");
      expect(sanitized).not.toContain(id);
      expect(sanitized).not.toMatch(/[a-z]0abcdef123|123456/iu);
    }
    for (const value of kept) {
      expect(redactTextForSupport(`value ${value} done`)).toBe(`value ${value} done`);
    }
  });

  it.each(["@openclaw/codex", "@openclaw/codex@latest", "@openclaw/codex@2026.9.3"])(
    "preserves install guidance for %s beside private diagnostics across support handoffs",
    (packageSpec) => {
      const redaction = { env: {}, stateDir: tempDir };
      const command = `openclaw plugins install ${packageSpec}`;
      const input =
        `Unable to resolve Codex doctor health API: install the official Codex plugin with ${command}\n` +
        `Config: ${tempDir}/openclaw.json; contact @support_bot or alice@example.com\n` +
        "Endpoint: https://gateway.example/ws?token=synthetic-secret&ok=1";
      const expected =
        `Unable to resolve Codex doctor health API: install the official Codex plugin with ${command}\n` +
        "Config: $OPENCLAW_STATE_DIR/openclaw.json; contact <redacted-handle> or <redacted-email>\n" +
        "Endpoint: https://gateway.example/ws?token=<redacted>&ok=1";

      const sanitized = redactSupportString(input, redaction);

      expect(sanitized).toBe(expected);
      expect(redactSupportString(sanitized, redaction)).toBe(expected);
    },
  );

  it("truncates support strings without splitting UTF-16 surrogate pairs", () => {
    const redaction = {
      env: {
        HOME: tempDir,
        OPENCLAW_STATE_DIR: tempDir,
      },
      stateDir: tempDir,
    };
    const truncationSuffix = "...<truncated>";

    expect(redactSupportString("abcd😀tail", redaction, { maxLength: 5 })).toBe(
      `abcd${truncationSuffix}`,
    );

    const redactedPathPrefix = `$OPENCLAW_STATE_DIR${path.sep}`;
    expect(
      redactSupportString(path.join(tempDir, "abcd😀tail"), redaction, {
        maxLength: redactedPathPrefix.length + 5,
      }),
    ).toBe(`${redactedPathPrefix}abcd${truncationSuffix}`);
  });

  it("redacts absolute path prefixes after the working directory disappears", () => {
    const home = path.join(os.tmpdir(), "support-redaction-home");
    const stateDir = path.join(home, ".openclaw");
    const redaction = { env: { HOME: home }, stateDir };
    const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw Object.assign(new Error("uv_cwd"), { code: "ENOENT" });
    });
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(redactSupportString(`failed at ${stateDir}/logs/gateway.log`, redaction)).toBe(
          "failed at $OPENCLAW_STATE_DIR/logs/gateway.log",
        );
      }
    } finally {
      cwd.mockRestore();
    }
  });

  it("redacts Windows USERPROFILE paths when HOME is unset", () => {
    const userProfile = "C:\\Users\\support-user";
    const stateDir = `${userProfile}\\AppData\\Roaming\\openclaw`;
    const redaction = {
      env: {
        USERPROFILE: userProfile,
        OPENCLAW_STATE_DIR: stateDir,
      },
      stateDir,
    };

    expect(redactSupportString(`${stateDir}\\logs\\gateway.log`, redaction)).toBe(
      "$OPENCLAW_STATE_DIR\\logs\\gateway.log",
    );
    expect(
      redactSupportString(`failed at ${userProfile}\\Documents\\snapshot-error.txt`, redaction),
    ).toBe("failed at ~\\Documents\\snapshot-error.txt");
    expect(
      redactSupportString(
        "failed at c:\\users\\support-user\\Documents\\snapshot-error.txt",
        redaction,
      ),
    ).toBe("failed at ~\\Documents\\snapshot-error.txt");

    const status = sanitizeSupportSnapshotValue(
      {
        service: {
          command: {
            programArguments: [
              "node",
              `${userProfile}\\openclaw\\dist\\index.js`,
              "--config",
              `${stateDir}\\openclaw.json`,
              `--aws-secret-access-key=${fakeAwsSecretAccessKey()}`,
              "--awsSecretAccessKey",
              fakeAwsSecretAccessKey(),
            ],
            sourcePath: "c:\\users\\support-user\\AppData\\Local\\openclaw\\gateway-service.json",
          },
        },
      },
      redaction,
    );
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("support-user");
    expect(serialized).not.toContain(fakeAwsSecretAccessKey());
    expect(serialized).toContain("~\\\\openclaw\\\\dist\\\\index.js");
    expect(serialized).toContain("$OPENCLAW_STATE_DIR\\\\openclaw.json");
    expect(serialized).toContain("--aws-secret-access-key=<redacted>");
    expect(serialized).toContain("--awsSecretAccessKey");
    expect(serialized).toContain("~\\\\AppData\\\\Local\\\\openclaw\\\\gateway-service.json");
  });
});

it("preserves exact typed lease guidance without widening maintenance prose", () => {
  const context = { env: {}, stateDir: "/synthetic/state" };
  const guidance =
    "Doctor could not enter maintenance. An agent database is in use. Stop the Gateway and other OpenClaw processes or reboot, then rerun openclaw doctor --fix.";
  expect(redactPublicSupportDiagnosticLine(guidance, context)).toBe(guidance);
  for (const input of [
    guidance + " /private/state.db token=fixture-only-token alice@example.invalid",
    "Doctor could not enter maintenance. OpenClawAgentDatabaseLeaseActiveError: private message",
  ]) {
    for (const prefix of ["", "DoctorMaintenanceRefusalError: "]) {
      expect(redactPublicSupportDiagnosticLine(`${prefix}${input}`, context)).toBe(
        `${prefix}Doctor could not enter maintenance.`,
      );
    }
  }
  expect(
    redactPublicSupportDiagnosticLine(
      "Error: Doctor could not enter maintenance. Error: The update parent owns Gateway activation. /private/state.db",
      context,
    ),
  ).toBe(
    "Error: Doctor could not enter maintenance. Error: The update parent owns Gateway activation.",
  );
});

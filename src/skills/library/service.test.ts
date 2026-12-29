import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { SKILL_LIBRARY_MAX_FILE_BYTES } from "../../../packages/gateway-protocol/src/schema/skill-library.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import {
  closeOpenClawStateDatabaseAsync as closeDatabase,
  openOpenClawStateDatabase as openDatabase,
} from "../../state/openclaw-state-db.js";
import {
  linkEmail,
  setDisplayName,
  setUserProfileRole,
} from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { resolveSkillCommandInvocation } from "../discovery/chat-command-invocation.js";
import {
  listSkillCommandsForWorkspace as workspaceCommands,
  listSkillCommandsForAgents as agentCommands,
  prepareSkillCommandsForAgents as prepareAgentCommands,
} from "../discovery/chat-commands.js";
import { buildWorkspaceSkillCommandSpecs as buildCommandSpecs } from "../discovery/command-specs.js";
import { buildSkillSnapshot as buildSnapshot } from "../loading/workspace-skill-prompt.js";
import { SkillLibraryError } from "../skill-library-error.js";
import { createFixtureSkillEntry } from "../test-support/test-helpers.js";
import { skillLibraryRevisionDir as revisionDir } from "./paths.js";
import { loadSkillLibrarySelection as loadSelection } from "./selection.js";
import {
  content,
  draft,
  expectCode,
  expectSingleWinner,
  useSkillLibraryFixture,
  zipBytes,
} from "./service.test-support.js";

const { fixture, tempDirs } = useSkillLibraryFixture();
const contentHash = createHash("sha256").update(content).digest("hex");
const revisionDirectory = (pin: { skillId: string; revision: string }, env: NodeJS.ProcessEnv) =>
  revisionDir(pin.skillId, pin.revision, env);

async function publishedFixture() {
  const context = fixture();
  return { ...context, saved: (await context.lib.save()).entry };
}
async function selectedFixture() {
  const context = await publishedFixture();
  return { ...context, pins: await context.lib.seed() };
}

it("resolves /skill by the Skill Library import slug while keeping the generated command identity", async () => {
  const { options, stateDir, lib } = fixture();
  await lib.save(draft("triage-2"));
  const pins = await lib.seed();
  const pin = expectDefined(pins[0], "selected library skill");
  const entries = loadSelection(pins, options);
  const bundle = path.join(stateDir, "bundle");
  for (const [file, body] of [
    [
      ".claude-plugin/plugin.json",
      JSON.stringify({
        name: "slug-collision",
        commands: { triage: { source: "./actions/triage.md" } },
      }),
    ],
    ["actions/triage.md", "Bundle triage: $ARGUMENTS"],
  ] as const) {
    const target = path.join(bundle, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, body);
  }
  const commands = buildCommandSpecs(stateDir, {
    entries: [...entries, createFixtureSkillEntry("triage")],
    skillFilter: [pin.name, "triage_2"],
    config: {
      plugins: {
        allow: ["slug-collision"],
        load: { paths: [bundle] },
        entries: { "slug-collision": { enabled: true } },
      },
    },
  });
  const snapshot = await buildSnapshot(stateDir, { entries });
  expect(commands[0]).toMatchObject({
    name: pin.name,
    skillName: pin.name,
    librarySlug: "triage-2",
  });
  for (const commandBodyNormalized of ["/skill triage-2", "/skill triage_2", `/${pin.name}`]) {
    const invocation = resolveSkillCommandInvocation({
      commandBodyNormalized,
      skillCommands: commands,
    });
    expect(invocation?.command.name).toBe(pin.name);
  }
  expect(snapshot.prompt).toContain(`<name>${pin.name}</name>`);
  expect(snapshot.prompt).not.toContain("<name>triage-2</name>");
});
it("resolves /skill to the current slug after a rename and keeps the pin-time generated identity", async () => {
  const { options, stateDir, lib, saved, pins } = await selectedFixture();
  await lib.save({
    ...draft("renamed-guide"),
    skillId: saved.skillId,
    expectedRevision: saved.revision,
  });
  const entries = loadSelection(pins, options);
  const commands = buildCommandSpecs(stateDir, { entries });
  expect(commands[0]).toMatchObject({
    name: pins[0]!.name,
    skillName: pins[0]!.name,
    librarySlug: "renamed-guide",
  });
  const renamed = resolveSkillCommandInvocation({
    commandBodyNormalized: "/skill renamed-guide",
    skillCommands: commands,
  });
  expect(renamed?.command.name).toBe(pins[0]!.name);
  expect(
    resolveSkillCommandInvocation({
      commandBodyNormalized: "/skill guide",
      skillCommands: commands,
    }),
  ).toBeNull();
  const snapshot = await buildSnapshot(stateDir, { entries });
  expect(snapshot.prompt).toContain(`<name>${pins[0]!.name}</name>`);
});
it("materializes without a librarySlug after the library entry row is soft-removed", async () => {
  const { options, stateDir, pins, saved, lib } = await selectedFixture();
  await lib.change({ skillId: saved.skillId, revision: saved.revision }, "remove");
  const entries = loadSelection(pins, options);
  expect(entries[0]).not.toHaveProperty("librarySlug");
  const commands = buildCommandSpecs(stateDir, { entries });
  expect(commands[0]).not.toHaveProperty("librarySlug");
  const invocation = resolveSkillCommandInvocation({
    commandBodyNormalized: `/skill ${pins[0]!.name}`,
    skillCommands: commands,
  });
  expect(invocation?.command.name).toBe(pins[0]!.name);
  expect(
    resolveSkillCommandInvocation({
      commandBodyNormalized: "/skill guide",
      skillCommands: commands,
    }),
  ).toBeNull();
});
it("materializes without a librarySlug after the library entry row is deleted", async () => {
  const { options, stateDir, pins } = await selectedFixture();
  expect(loadSelection(pins, options)[0]?.librarySlug).toBe("guide");
  const db = requireNativeSqliteDatabase(openDatabase(options).db);
  db.prepare("DELETE FROM skill_library_entries WHERE skill_id = ?").run(pins[0]!.skillId);
  await closeDatabase();
  const entries = loadSelection(pins, options);
  expect(entries[0]).not.toHaveProperty("librarySlug");
  const commands = buildCommandSpecs(stateDir, { entries });
  expect(commands[0]).not.toHaveProperty("librarySlug");
  const invocation = resolveSkillCommandInvocation({
    commandBodyNormalized: `/skill ${pins[0]!.name}`,
    skillCommands: commands,
  });
  expect(invocation?.command.name).toBe(pins[0]!.name);
});

it.each([
  ["heading", "# Friendly Title", "Friendly Title"],
  ["metadata fallback", "Plain introduction", "Guide"],
])(
  "keeps the %s separate from the selected command identity",
  async (_label, heading, displayName) => {
    const { options, stateDir, lib } = fixture();
    await lib.save({
      ...draft("long---skill---name"),
      content: content.replace("# Guide", heading),
    });
    const pins = await lib.seed();
    const entries = loadSelection(pins, options);
    const snapshot = await buildSnapshot(stateDir, { entries });
    const commands = buildCommandSpecs(stateDir, { entries });
    expect(pins[0]!.name).toMatch(/^s_long_skil_[a-f0-9]{20}$/);
    expect(commands[0]).toMatchObject({
      name: pins[0]!.name,
      skillName: pins[0]!.name,
      displayName,
    });
    expect(snapshot.prompt).toContain(`<name>${pins[0]!.name}</name>`);
    const copied = {
      ...entries[0]!,
      skill: { ...entries[0]!.skill, source: "openclaw-workspace" },
    };
    await expect(buildSnapshot(stateDir, { entries: [copied, ...entries] })).rejects.toThrow(
      "ambiguous",
    );
    expect(() => buildCommandSpecs(stateDir, { entries: [copied, ...entries] })).toThrow(
      "ambiguous",
    );
  },
);
it("discovers pinned commands through the loader without leaking them into workspace state", async () => {
  const { options, stateDir, lib, saved, pins } = await selectedFixture();
  const updated = await lib.revise(saved, `${content}\nUpdated`);
  const originalPin = expectDefined(pins[0], "original selected revision");
  const mixedRevisions = [
    { ...originalPin, revision: updated.entry.revision },
    originalPin,
    originalPin,
  ];
  expect(loadSelection(mixedRevisions, options).map((entry) => entry.skill.filePath)).toEqual(
    mixedRevisions.map((pin) => path.join(revisionDirectory(pin, options.env), "SKILL.md")),
  );
  expect(() =>
    loadSelection([originalPin, { ...originalPin, revision: "0".repeat(64) }], options),
  ).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    const cfg = { agents: { defaults: { skills: [] } } };
    const discover = (overrides: Partial<Parameters<typeof workspaceCommands>[0]> = {}) =>
      workspaceCommands({
        workspaceDir: stateDir,
        cfg,
        agentId: "main",
        sessionEntry: { skillLibrarySelections: pins },
        ...overrides,
      });
    const commands = discover({ skillFilter: [saved.name] });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      name: saved.name,
      skillFile: expect.stringContaining(saved.revision),
    });
    expect(discover()).toEqual([]);
    expect(discover({ includeAllowlistHidden: true })).toContainEqual(commands[0]);
    expect(
      discover({
        includeAllowlistHidden: true,
        cfg: { ...cfg, skills: { entries: { [saved.name]: { enabled: false } } } },
      }).map((entry) => entry.name),
    ).not.toContain(saved.name);
    expect(discover({ sessionEntry: undefined, skillFilter: [saved.name] })).toEqual([]);
    const agentParams = {
      cfg: {
        agents: {
          defaults: { skills: [saved.name] },
          entries: { main: { workspace: stateDir } },
        },
      },
      agentIds: ["main"],
      sessionEntry: { skillLibrarySelections: pins },
    };
    expect(agentCommands(agentParams)).toEqual(commands);
    expect(await prepareAgentCommands(agentParams)).toEqual(commands);
    expect(await prepareAgentCommands({ ...agentParams, sessionEntry: undefined })).toEqual([]);
  });
});

it.each(["oversized", "hardlinked", ...(process.platform === "win32" ? [] : ["symlink"])])(
  "rejects %s instructions before caching a selected revision",
  async (replacement) => {
    const { options, stateDir, saved, pins } = await selectedFixture();
    const alias = path.join(tempDirs.make("skill-library-alias-"), "state");
    if (replacement === "symlink") {
      await fs.symlink(stateDir, alias, "dir");
    }
    const readOptions =
      replacement === "symlink"
        ? { ...options, env: { ...options.env, OPENCLAW_STATE_DIR: alias } }
        : options;
    const directory = revisionDirectory(saved, readOptions.env);
    const filePath = path.join(directory, "SKILL.md");
    const target = path.join(directory, "instructions.md");
    if (replacement === "oversized") {
      await fs.chmod(filePath, 0o600);
      await fs.appendFile(filePath, "a".repeat(SKILL_LIBRARY_MAX_FILE_BYTES));
    } else if (replacement === "hardlinked") {
      await fs.link(filePath, path.join(directory, "linked.md"));
    } else {
      await fs.rename(filePath, target);
      await fs.symlink("instructions.md", filePath);
    }
    expect(() => loadSelection(pins, readOptions)).toThrow(
      "Pinned skill instructions could not be read",
    );
    await fs.unlink(filePath);
    if (replacement === "symlink") {
      await fs.rename(target, filePath);
    } else {
      await fs.writeFile(filePath, content);
    }
    expect(loadSelection(pins, readOptions)[0]?.skill).toMatchObject({
      filePath,
      contentHash,
    });
  },
);

it("retains selected content hashes after disk changes without loading revision manifests", async () => {
  const { options, pins } = await selectedFixture();
  const db = requireNativeSqliteDatabase(openDatabase(options).db);
  db.setAuthorizer((action, table, column) =>
    action === constants.SQLITE_READ &&
    table === "skill_library_revisions" &&
    column === "files_json"
      ? constants.SQLITE_DENY
      : constants.SQLITE_OK,
  );
  try {
    const [selected] = loadSelection(pins, options);
    expect(selected?.skill.contentHash).toBe(contentHash);
    const filePath = expectDefined(selected, "selected revision").skill.filePath;
    await fs.chmod(filePath, 0o600);
    await fs.writeFile(filePath, `${content}\nChanged after selection`);
    expect(loadSelection(pins, options)[0]?.skill.contentHash).toBe(contentHash);
  } finally {
    db.setAuthorizer(null);
  }
});

it("enforces independent read/write/transfer checks and preserves a removed session pin", async () => {
  const { options, alice, admin, actor, lib, saved, pins: selection } = await selectedFixture();
  const bob = actor(ensureProfileForEmail("bob@example.test", options).id);
  const { skillId, revision } = saved;
  const anonymousAdmin = actor(undefined, true);
  const expectAnonymousReadOnly = async () => {
    const read = await lib.read(skillId, anonymousAdmin);
    expect(read).toMatchObject({ content, entry: { canEdit: false } });
    expect(await lib.list(anonymousAdmin)).toMatchObject({
      defaultTarget: "workspace",
      canManageWorkspace: true,
      entries: [expect.objectContaining({ skillId, canEdit: false })],
    });
    await expectCode(
      lib.save({ ...draft(), skillId, expectedRevision: revision }, anonymousAdmin),
      "IDENTITY_REQUIRED",
    );
    await expectCode(lib.change(saved, "remove", anonymousAdmin), "IDENTITY_REQUIRED");
  };
  await expectAnonymousReadOnly();
  const privateRead = lib.read(skillId, bob);
  await expect(privateRead).rejects.toBeInstanceOf(SkillLibraryError);
  await expectCode(privateRead, "NOT_FOUND");
  await expectCode(lib.save(draft(), actor()), "IDENTITY_REQUIRED");
  await lib.change({ skillId, revision }, "share");
  expect((await lib.read(skillId, bob)).content).toBe(content);
  await expect(lib.change({ skillId, revision }, "remove", bob)).rejects.toThrow(
    "Only the skill's owner",
  );
  await expect(lib.change({ skillId, revision }, "transfer")).rejects.toThrow("administrator");
  const transferred = await lib.change({ skillId, revision }, "transfer", admin);
  expect(transferred.entry).toMatchObject({
    skillId,
    revision,
    ownerProfileId: null,
    ownerLabel: "Team",
    authorProfileId: alice.profileId,
    shared: true,
    canEdit: true,
  });
  await expectAnonymousReadOnly();
  expect((await lib.list(actor(undefined, true), { scope: "mine" })).entries).toEqual([]);
  const removed = await lib.change({ skillId, revision }, "remove", admin);
  expect(removed).toMatchObject({ state: "removed", entry: { removed: true } });
  expect((await lib.read(skillId, admin)).entry).toEqual(removed.entry);
  expect((await lib.list(bob)).entries).toEqual([]);
  expect(loadSelection(selection, options)[0]?.skill.filePath).toContain(revision);
  await expect(
    lib.select([], { action: "attach", sessionKey: "session", skillId }, bob),
  ).rejects.toThrow("Removed skill");
});

it("returns committed flags and relinquishes personal edit access on transfer", async () => {
  const { admin, lib, saved } = await publishedFixture();
  for (const [action, shared, enabled] of [
    ["disable", false, false],
    ["share", true, false],
    ["enable", true, true],
    ["unshare", false, true],
  ] as const) {
    const receipt = await lib.change(saved, action);
    expect(receipt.entry).toMatchObject({ shared, enabled });
    expect((await lib.read(saved.skillId)).entry).toEqual(receipt.entry);
  }
  const personalAdmin = { ...admin, namespace: "personal" as const };
  const transferred = await lib.change(saved, "transfer", personalAdmin);
  expect(transferred.entry).toMatchObject({ ownerProfileId: null, shared: true, canEdit: false });
  expect((await lib.read(saved.skillId, personalAdmin)).entry).toEqual(transferred.entry);
});

it("makes identical saves a no-op, rejects racing writers, and leaves existing pins on the old bytes", async () => {
  const { alice, lib, saved, pins } = await selectedFixture();
  const { skillId, revision } = saved;
  expect((await lib.revise(saved, content)).state).toBe("unchanged");
  const edits = await Promise.allSettled(
    ["first", "second"].map((body) =>
      lib.revise(saved, content.replace("A reusable test procedure", `${body} revision`)),
    ),
  );
  expectSingleWinner(edits, "CONFLICT");
  expect((await lib.read(skillId, alice, pins[0]!.revision)).content).toBe(content);
  const current = (await lib.read(skillId)).entry;
  expect(current.revision).not.toBe(revision);
  expect(current.description).not.toBe(saved.description);
  const staleMutation = lib.change({ skillId, revision }, "disable");
  await expect(staleMutation).rejects.toMatchObject({
    code: "CONFLICT",
    currentRevision: current.revision,
  });
  const refreshed = await lib.select(pins, { action: "refresh", sessionKey: "session" });
  expect(refreshed[0]?.revision).toBe(current.revision);
  const rolledBack = await lib.mutate({
    skillId,
    expectedRevision: current.revision,
    action: "rollback",
    revision,
  });
  expect(rolledBack.entry).toMatchObject({ revision, description: saved.description });
  expect(await lib.read(skillId)).toMatchObject({ content, entry: rolledBack.entry });
});

it("publishes eval prose but refuses dynamic execution and literal credentials", async () => {
  const { lib } = fixture();
  const slug = "eval-guide";
  const prose = [
    "---\nname: eval-guide\ndescription: Review a test result\n---",
    "Self-eval (notes)",
    "## Calibration eval (decision confidence)\n",
  ].join("\n\n");
  const saved = await lib.save({ slug, expectedRevision: null, content: prose });
  expect(saved.state).toBe("published");
  const revision = { slug, skillId: saved.entry.skillId, expectedRevision: saved.entry.revision };
  const policyBlock = expect.objectContaining({
    code: "POLICY_BLOCKED",
    message: expect.stringContaining("Skill security scan found critical issues."),
  });

  const fenced = lib.save({ ...revision, content: prose + "\n```js\neval(payload)\n```\n" });
  await expect(fenced).rejects.toBeInstanceOf(SkillLibraryError);
  await expect(fenced).rejects.toThrow(policyBlock);

  const script = lib.save({
    ...revision,
    content: prose,
    files: [{ path: "scripts/helper.js", content: "foo-eval (payload)", encoding: "utf8" }],
  });
  await expect(script).rejects.toBeInstanceOf(SkillLibraryError);
  await expect(script).rejects.toThrow(policyBlock);

  const token = `ghp_${"a".repeat(36)}`;
  const credential = lib.save({ ...revision, content: `${prose}\nCredential example: ${token}\n` });
  await expect(credential).rejects.toThrow(/recognized literal credential in SKILL\.md/);
  await expect(credential).rejects.not.toBeInstanceOf(SkillLibraryError);

  await expect(lib.read(saved.entry.skillId)).resolves.toMatchObject({
    content: prose,
    entry: { revision: saved.entry.revision },
  });
});

it("rejects lost authority after asynchronous publication work without publishing a pointer", async () => {
  const { alice, lib } = fixture();
  let live = true;
  const authority = {
    ...alice,
    assertCurrent: () => {
      if (!live) {
        throw new Error("retired run");
      }
    },
  };
  const saving = lib.save(draft(), authority);
  live = false;
  await expect(saving).rejects.toThrow("retired run");
  expect((await lib.list()).entries).toEqual([]);
});

it("leaves no skill files behind when a new skill's name is refused", async () => {
  const { stateDir, lib } = fixture();
  const race = await Promise.allSettled([lib.save(), lib.save()]);
  expectSingleWinner(race, "NAME_CONFLICT");
  await expectCode(lib.save(), "NAME_CONFLICT");
  const [entry] = (await lib.list()).entries;
  expect(await fs.readdir(path.join(stateDir, "skill-library"))).toEqual([entry?.skillId]);
});

it.each(["canonical", "merged"] as const)(
  "retains same-name skills and permissions for a %s actor after profile merge",
  async (actorKind) => {
    const { options, alice, actor, lib } = fixture();
    const bob = actor(ensureProfileForEmail("bob@example.test", options).id);
    const a = await lib.save();
    const b = await lib.save(draft(), bob);
    setDisplayName(alice.profileId!, "Alice 雪 · 🦞", options);
    await expectCode(lib.save(), "NAME_CONFLICT");
    linkEmail("bob@example.test", alice.profileId!, options);
    const authority = actorKind === "canonical" ? alice : bob;
    const entries = (await lib.list(authority, { scope: "mine" })).entries;
    expect(entries.map((entry) => entry.skillId).toSorted()).toEqual(
      [a.entry.skillId, b.entry.skillId].toSorted(),
    );
    expect(new Set(entries.map((entry) => entry.name)).size).toBe(2);
    expect(entries.every((entry) => entry.ownerLabel === "Alice 雪 · 🦞")).toBe(true);
    expect(entries.every((entry) => entry.canEdit)).toBe(true);
    expect((await lib.read(b.entry.skillId)).entry.ownerProfileId).toBe(alice.profileId);
    setUserProfileRole(alice.profileId!, "viewer", options);
    const viewer: GatewayOperatorRoleDefinition = {
      sessions: { others: "none" },
      agents: "*",
      scopes: ["operator.read"],
    };
    const viewerEntries = (
      await lib.list({
        ...authority,
        getConfig: () => ({ gateway: { roles: { default: "viewer", definitions: { viewer } } } }),
      })
    ).entries;
    expect(viewerEntries.map((entry) => entry.skillId)).toEqual(
      entries.map((entry) => entry.skillId),
    );
    expect(viewerEntries.every((entry) => !entry.canEdit)).toBe(true);
  },
);

it.each(["created_at", "updated_at", "avatar"] as const)(
  "preserves native %s errors on either actor merge row",
  async (column) => {
    const { options, alice, actor, lib } = fixture();
    const source = actor(ensureProfileForEmail("source@example.test", options).id);
    await lib.save();
    linkEmail("source@example.test", alice.profileId!, options);
    const { db } = openDatabase(options);
    if (column === "avatar") {
      db.exec(`
        CREATE TABLE untyped_profiles AS SELECT * FROM user_profiles;
        DROP TABLE user_profiles;
        ALTER TABLE untyped_profiles RENAME TO user_profiles;
      `);
    }
    for (const profileId of [source.profileId!, alice.profileId!]) {
      db.prepare(`UPDATE user_profiles SET ${column} = ? WHERE id = ?`).run(
        9223372036854775807n,
        profileId,
      );
      let nativeError: unknown;
      try {
        db.prepare("SELECT * FROM user_profiles WHERE id = ?").get(profileId);
      } catch (error) {
        nativeError = error;
      }
      assert.ok(nativeError instanceof Error, "Expected native SQLite INTEGER conversion failure");
      await expect(lib.list(source)).rejects.toThrow(
        expect.objectContaining({
          name: nativeError.name,
          message: nativeError.message,
          ...("code" in nativeError ? { code: nativeError.code } : {}),
        }),
      );
      db.prepare(`UPDATE user_profiles SET ${column} = 1 WHERE id = ?`).run(profileId);
    }
  },
);

it("reads published executable metadata from the manifest and detects changed resource bytes", async () => {
  const { options, lib, saved } = await publishedFixture();
  const directory = revisionDirectory(saved, options.env);
  const script = path.join(directory, "scripts/task.sh");
  await fs.chmod(script, 0o400);
  const read = await lib.read(saved.skillId);
  expect(read.files.find((file) => file.path === "scripts/task.sh")?.executable).toBe(true);
  expect(read.entry.revision).toBe(saved.revision);
  await fs.chmod(script, 0o600);
  await fs.writeFile(script, "changed");
  await expect(lib.read(saved.skillId)).rejects.toThrow("integrity verification");
});
it("checks prerequisites without borrowing another skill's config key", async () => {
  const { options, stateDir, lib } = fixture();
  const saved = await lib.save({
    slug: "prerequisite",
    expectedRevision: null,
    content:
      '---\nname: prerequisite\ndescription: Requires explicitly configured inputs\nmetadata: {"openclaw":{"skillKey":"someone-elses-key","requires":{"env":["OPENCLAW_SKILL_LIBRARY_FIXTURE_REQUIRED"],"config":["channels.fixture.enabled"]}}}\n---\n# Prerequisite\n',
  });
  const selected = loadSelection(await lib.seed(), options);
  expect(selected[0]?.metadata?.skillKey).toBe(saved.entry.name);
  expect(selected[0]?.metadata?.requires).toMatchObject({
    env: ["OPENCLAW_SKILL_LIBRARY_FIXTURE_REQUIRED"],
    config: ["channels.fixture.enabled"],
  });
  const snapshot = await buildSnapshot(stateDir, {
    entries: selected,
    config: {
      skills: {
        entries: {
          "someone-elses-key": {
            env: { OPENCLAW_SKILL_LIBRARY_FIXTURE_REQUIRED: "fixture-value" },
          },
        },
      },
    },
  });
  expect(snapshot.skills).toEqual([]);
});
it("binds ZIP uploads to the owner and ignores archive order and timestamps for revision identity", async () => {
  const { actor, options, lib } = fixture();
  const bob = actor(ensureProfileForEmail("bob@example.test", options).id);
  const { default: JSZip } = await import("jszip");
  const revisions: string[] = [];
  const script = "#!/bin/sh\nprintf ready";
  const resourcePath = `${"nested/".repeat(15)}data.bin`;
  for (const index of [0, 1]) {
    const zip = new JSZip();
    const files: Array<[string, string | Buffer]> = [
      ["SKILL.md", content],
      [resourcePath, Buffer.from([0, 255, 128])],
      ["scripts/task.sh", script],
    ];
    for (const [file, bytes] of index ? files.toReversed() : files) {
      zip.file(`wrapped/${file}`, bytes, {
        date: new Date(2020 + index, 0, 1),
        unixPermissions: file.endsWith(".sh") ? 0o100755 : 0o100644,
      });
    }
    const bytes = await zip.generateAsync({ type: "nodebuffer", platform: "UNIX" });
    const begun = await lib.begin(bytes, `zip-${index}`);
    await expectCode(lib.chunk(begun.uploadId, bytes, bob), "NOT_FOUND");
    await expect(lib.chunk(begun.uploadId, bytes)).resolves.toEqual({
      ...begun,
      offset: bytes.length,
    });
    await expectCode(lib.commit(begun.uploadId, bob), "NOT_FOUND");
    const saved = await lib.commit(begun.uploadId);
    assert.ok("entry" in saved, "Expected publication receipt");
    revisions.push(saved.entry.revision);
    const read = await lib.read(saved.entry.skillId);
    expect(read.content).toBe(content);
    expect(read.files).toEqual([
      { path: resourcePath, content: "AP+A", encoding: "base64", executable: false },
      {
        path: "scripts/task.sh",
        content: script,
        encoding: "utf8",
        executable: true,
      },
    ]);
    expect(await lib.commit(begun.uploadId)).toMatchObject({
      state: "unchanged",
      entry: { skillId: saved.entry.skillId },
    });
  }
  expect(revisions[0]).toBe(revisions[1]);
});
it("reserves pending import capacity for other profiles without counting completed receipts", async () => {
  const { actor, options, lib } = fixture();
  const bob = actor(ensureProfileForEmail("bob@example.test", options).id);
  const charlie = actor(ensureProfileForEmail("charlie@example.test", options).id);
  const bytes = await zipBytes();
  const completed = await lib.begin(bytes, "completed");
  await lib.chunk(completed.uploadId, bytes);
  const receipt = await lib.commit(completed.uploadId);
  assert.ok("entry" in receipt, "Expected completed import receipt");
  for (let index = 0; index < 15; index++) {
    await lib.begin(bytes, `alice-pending-${index}`);
  }
  const profileRace = await Promise.allSettled(
    ["first", "second"].map((slug) => lib.begin(bytes, slug)),
  );
  expectSingleWinner(profileRace, "LIMIT");
  await expectCode(lib.begin(bytes, "over-profile-limit"), "LIMIT");
  for (let index = 0; index < 15; index++) {
    await lib.begin(bytes, `bob-pending-${index}`, bob);
  }
  const globalRace = await Promise.allSettled(
    [bob, charlie].map((authority) => lib.begin(bytes, "last-slot", authority)),
  );
  expectSingleWinner(globalRace, "LIMIT");
  await expectCode(lib.begin(bytes, "over-global-limit", charlie), "LIMIT");
  await expect(lib.commit(completed.uploadId)).resolves.toMatchObject({
    state: "unchanged",
    entry: { skillId: receipt.entry.skillId },
  });
  expect((await lib.list()).entries.map((entry) => entry.skillId)).toEqual([receipt.entry.skillId]);
});

it("counts merged upload owners together while preserving completion and expiry", async () => {
  const { alice, actor, options, lib } = fixture();
  const bob = actor(ensureProfileForEmail("bob@example.test", options).id);
  const bytes = await zipBytes();
  const begun = await lib.begin(bytes, "before-merge", bob);
  for (let index = 0; index < 8; index++) {
    await lib.begin(bytes, `alice-${index}`);
    await lib.begin(bytes, `bob-${index}`, bob);
  }
  linkEmail("bob@example.test", alice.profileId!, options);
  for (const authority of [alice, bob]) {
    await expectCode(lib.begin(bytes, "after-merge", authority), "LIMIT");
  }
  await lib.chunk(begun.uploadId, bytes);
  await expect(lib.commit(begun.uploadId, bob)).resolves.toMatchObject({
    state: "published",
    entry: { ownerProfileId: alice.profileId },
  });
  await expectCode(lib.begin(bytes, "still-full"), "LIMIT");
  openDatabase(options).db.prepare("UPDATE skill_library_uploads SET expires_at = 1").run();
  await expect(lib.begin(bytes, "after-expiry", bob)).resolves.toMatchObject({ offset: 0 });
  await expectCode(lib.commit(begun.uploadId), "NOT_FOUND");
});

it("rejects a compressed oversized ZIP member at extraction before publishing a skill", async () => {
  const { lib } = fixture();
  const bytes = await zipBytes(true);
  expect(bytes.length).toBeLessThan(4096);
  const begun = await lib.begin(bytes, "oversized");
  await expect(lib.chunk(begun.uploadId, bytes)).resolves.toEqual({
    ...begun,
    offset: bytes.length,
  });
  await expect(lib.commit(begun.uploadId)).rejects.toMatchObject({
    code: "INVALID_BUNDLE",
    message:
      "failed to extract archive: ArchiveLimitError: archive entry extracted size exceeds limit",
  });
  expect((await lib.list()).entries).toEqual([]);
  expect(await lib.seed()).toEqual([]);
});
it("bounds growing team defaults without stopping session creation", async () => {
  const { actor, options, lib } = fixture();
  const bob = actor(ensureProfileForEmail("bob@example.test", options).id);
  for (let index = 0; index < 65; index += 1) {
    const saved = await lib.save({ slug: `team-${index}`, content, expectedRevision: null });
    await lib.change(saved.entry, "share");
  }
  const library = await lib.list(bob);
  const selected = await lib.seed(bob);
  expect(library.defaultSelectionNotice).toContain("detach");
  expect(selected).toHaveLength(64);
  const ordered = selected.toReversed();
  expect(loadSelection(ordered, options).map((entry) => entry.skill.name)).toEqual(
    ordered.map((pin) => pin.name),
  );
  const omitted = library.entries.find(
    (entry) => !selected.some((pin) => pin.skillId === entry.skillId),
  )!;
  const fewer = await lib.select(
    selected,
    { sessionKey: "test", action: "detach", skillId: selected[0]!.skillId },
    bob,
  );
  expect(
    await lib.select(
      fewer,
      { sessionKey: "test", action: "attach", skillId: omitted.skillId },
      bob,
    ),
  ).toHaveLength(64);
});

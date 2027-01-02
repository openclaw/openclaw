import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillsLibraryReadResult } from "../../packages/gateway-protocol/src/index.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { registerSkillsLibraryCli } from "./skills-library-cli.js";

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  writeJson: vi.fn(),
  writeStdout: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(),
}));
vi.mock("./gateway-rpc.runtime.js", () => ({ callGatewayFromCliRuntime: mocks.call }));
vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: {
    log: vi.fn(),
    error: mocks.error,
    writeJson: mocks.writeJson,
    writeStdout: mocks.writeStdout,
    exit: mocks.exit,
  },
}));
const skillId = "11111111-1111-4111-8111-111111111111";
const revision = "a".repeat(64);
const read: SkillsLibraryReadResult = {
  entry: {
    skillId,
    slug: "checklist",
    name: "s_checklist_11111111111141118111",
    description: "A checklist",
    ownerProfileId: "profile-alice",
    ownerLabel: "Alice",
    authorProfileId: "profile-alice",
    shared: false,
    enabled: true,
    removed: false,
    revision,
    createdAt: 1,
    updatedAt: 1,
    canEdit: true,
  },
  content: "---\nname: checklist\ndescription: A checklist\n---\nOriginal content\n",
  files: [
    { path: "assets/raw.bin", content: "AAH+/w==", encoding: "base64", executable: true },
    { path: "notes.txt", content: "keep\r\n", encoding: "utf8" },
  ],
  revisions: [{ revision, createdAt: 1 }],
};
const receipt = {
  state: "published",
  target: "personal",
  entry: read.entry,
  sessionActivation: "new-sessions",
  nextAction: "Start a new session.",
};
let directory: string;
function cli() {
  const program = new Command().exitOverride();
  registerSkillsLibraryCli(program.command("skills").option("--json", "JSON", false));
  return program;
}
async function parse(args: string[]) {
  await cli().parseAsync(["skills", "library", ...args], { from: "user" });
}

beforeEach(async () => {
  vi.clearAllMocks();
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "skill-library-cli-"));
  await fs.writeFile(
    path.join(directory, "SKILL.md"),
    "---\nname: checklist\ndescription: Updated checklist\n---\nUpdated\n",
  );
  mocks.call.mockImplementation(async (method: string) => {
    if (method === "skills.library.read") {
      return read;
    }
    if (method === "skills.library.list") {
      return {
        entries: [read.entry],
        profileId: "profile-alice",
        multipleProfiles: true,
        defaultTarget: "personal",
        canManageWorkspace: false,
        defaultSelectionLimit: 64,
      };
    }
    if (method === "skills.library.activate") {
      return { sessionKey: "agent:main:shared", selections: [], sessionActivation: "next-turn" };
    }
    return receipt;
  });
});
afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

describe("skills library CLI", () => {
  it.each(["list", "create", "import", "rollback", "refresh"])(
    "inherits connection and JSON options before or after %s",
    async (name) => {
      const args =
        name === "list"
          ? []
          : name === "create" || name === "import"
            ? [directory, "--slug", "checklist"]
            : name === "refresh"
              ? ["--session", "agent:main:shared"]
              : [
                  skillId,
                  "--expected-revision",
                  revision,
                  ...(name === "rollback" ? ["--revision", "b".repeat(64)] : []),
                ];
      const flags = "--url ws://127.0.0.1:12345 --port 12345 --timeout 14000 --json".split(" ");
      for (const command of [
        [...flags, name, ...args],
        [name, ...args, ...flags],
      ]) {
        mocks.call.mockClear();
        await parse(command);
        expect(mocks.call).toHaveBeenCalled();
        for (const call of mocks.call.mock.calls) {
          expect(call[1]).toMatchObject({
            url: "ws://127.0.0.1:12345",
            port: "12345",
            timeout: "14000",
            json: true,
          });
        }
        expect(mocks.writeJson).toHaveBeenCalled();
      }
    },
  );

  it("replaces complete directory bundles and explicitly deletes requested support files", async () => {
    await fs.mkdir(path.join(directory, "assets"));
    await fs.writeFile(path.join(directory, "assets", "new.bin"), Buffer.from([0, 255, 13, 10]));
    await parse(["update", skillId, directory, "--expected-revision", revision, "--json"]);
    expect(mocks.call.mock.calls.at(-1)?.[2]).toMatchObject({
      files: [{ path: "assets/new.bin", content: "AP8NCg==", encoding: "base64" }],
    });
    mocks.call.mockImplementation(async (method: string) =>
      method === "skills.library.read"
        ? { ...read, entry: { ...read.entry, revision: "b".repeat(64) } }
        : receipt,
    );
    await parse([
      "update",
      skillId,
      path.join(directory, "SKILL.md"),
      "--expected-revision",
      revision,
      "--delete-file",
      "notes.txt",
      "--json",
    ]);
    expect(mocks.call.mock.calls.at(-1)?.[2]).toMatchObject({
      expectedRevision: revision,
      files: [read.files[0]],
    });
  });

  it("prints complete supporting files and retained revisions in human read output", async () => {
    await parse(["read", skillId]);
    const output = mocks.writeStdout.mock.calls[0]?.[0];
    expect(output).toContain(read.content);
    expect(output).toContain("AAH+/w==");
    expect(output).toContain("base64, executable");
    expect(output).toContain(revision);
  });

  it("prints the canonical removal receipt without inferring readiness", async () => {
    const nextAction =
      "Existing sessions retain their pinned revision. Create a new skill to add it to future sessions.";
    mocks.call.mockResolvedValue({ ...receipt, state: "removed", nextAction });
    await parse(["remove", skillId, "--expected-revision", revision]);
    const output = mocks.writeStdout.mock.calls[0]?.[0];
    expect(output).toContain("removed: checklist (personal, owner Alice)");
    expect(output).toContain(nextAction);
    expect(output).not.toContain("Available in new sessions");
    expect(output).not.toContain("ready");
  });

  it("lists a session projection and reads only its exact pin", async () => {
    const sessionKey = "agent:main:alice-session";
    await parse(["list", "--session", sessionKey, "--json"]);
    expect(mocks.call).toHaveBeenLastCalledWith(
      "skills.library.list",
      expect.anything(),
      { scope: "all", sessionKey },
      undefined,
    );
    await parse(["read", skillId, "--session", sessionKey, "--revision", revision, "--json"]);
    expect(mocks.call).toHaveBeenLastCalledWith(
      "skills.library.read",
      expect.anything(),
      { skillId, sessionKey, revision },
      undefined,
    );
    expect(mocks.writeJson).toHaveBeenLastCalledWith(read);
    const work = new AsyncWorkScope();
    mocks.call.mockImplementationOnce(async () => {
      work.beginClose();
      return read;
    });
    await work.run(() => parse(["read", skillId, "--session", sessionKey, "--revision", revision]));
    expect(mocks.writeStdout).not.toHaveBeenCalled();
    mocks.call.mockClear();
    await parse(["read", skillId, "--session", sessionKey]);
    expect(mocks.error).toHaveBeenCalledWith(
      expect.stringContaining("--session requires --revision"),
    );
    expect(mocks.call).not.toHaveBeenCalled();
  });

  it("sanitizes remote-controlled fields in human list output but keeps raw values in JSON", async () => {
    const nameInjection = "\u001b]52;c;QQ==\u0007red\u001b[2J\r\nforged\tname";
    const slugInjection = "a\u001b]52;c;QQ==\u0007b\r\nforged\tentry";
    const ownerInjection = "b\u001b[2Jc";
    const injection = {
      ...read.entry,
      name: nameInjection,
      slug: slugInjection,
      ownerLabel: ownerInjection,
    };
    const listResult = {
      entries: [injection],
      profileId: "profile-alice",
      multipleProfiles: true,
      defaultTarget: "personal",
      canManageWorkspace: false,
      defaultSelectionLimit: 64,
      session: { sessionKey: nameInjection, selections: [injection], attachable: [injection] },
    };
    mocks.call.mockResolvedValue(listResult);
    await parse(["list"]);
    const listOut = mocks.writeStdout.mock.calls[0]?.[0] ?? "";
    expect(listOut.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
    expect(listOut).not.toContain("\u001b]52;c;QQ==");
    expect(listOut).toContain("ab\\r\\nforged\\tentry");
    expect(listOut).toContain("owner=bc");
    mocks.call.mockClear();
    mocks.writeStdout.mockClear();
    mocks.call.mockResolvedValue({
      ...read,
      entry: injection,
      files: [{ path: nameInjection, content: "raw\r\ncontent", encoding: "utf8" }],
    });
    await parse(["read", skillId]);
    const readOut = mocks.writeStdout.mock.calls[0]?.[0] ?? "";
    expect(readOut.split("--- SKILL.md ---")[0]?.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
    expect(readOut).not.toContain("\u001b]52;c;QQ==");
    expect(readOut).toContain("Command: red\\r\\nforged\\tname");
    expect(readOut).toContain(read.content);
    expect(readOut).toContain("--- red\\r\\nforged\\tname (utf8) ---\nraw\r\ncontent");
    mocks.call.mockClear();
    mocks.writeStdout.mockClear();
    mocks.call.mockResolvedValue(listResult);
    await parse(["list", "--json"]);
    expect(mocks.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        entries: [
          expect.objectContaining({
            name: nameInjection,
            slug: slugInjection,
            ownerLabel: ownerInjection,
          }),
        ],
      }),
    );
  });

  it("sanitizes receipt and activation metadata", async () => {
    const unsafe = "Alice\u001b]0;title\u0007\u001b[2J\r\nAdmin\tgroup";
    const safe = "Alice\\r\\nAdmin\\tgroup";
    mocks.call.mockResolvedValue({
      ...receipt,
      state: "removed",
      entry: { ...read.entry, ownerLabel: unsafe },
    });
    await parse(["remove", skillId, "--expected-revision", revision]);
    const removed = mocks.writeStdout.mock.lastCall?.[0] ?? "";
    expect(removed.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
    expect(removed).toContain(`owner ${safe}`);

    mocks.call.mockResolvedValue({
      sessionKey: unsafe,
      selections: [{ ...read.entry, name: unsafe }],
      sessionActivation: "next-turn",
    });
    await parse(["attach", "--session", "agent:main:test", "--skill-id", skillId]);
    const attached = mocks.writeStdout.mock.lastCall?.[0] ?? "";
    expect(attached.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
    expect(attached).toContain(`Queued for next turn: ${safe}`);
    expect(attached).toContain(`${skillId}  ${safe}  ${revision}`);
  });

  it("imports a directory named x.zip as a complete bundle", async () => {
    const bundle = path.join(directory, "x.zip");
    await fs.mkdir(bundle);
    const content = "---\nname: checklist\ndescription: Checklist\n---\nCheck it.\n";
    await fs.writeFile(path.join(bundle, "SKILL.md"), content);
    await fs.writeFile(path.join(bundle, "notes.txt"), "Keep these notes.\r\n");
    await parse(["import", bundle, "--slug", "checklist", "--json"]);
    expect(mocks.call).toHaveBeenCalledExactlyOnceWith(
      "skills.library.save",
      expect.anything(),
      expect.objectContaining({
        content,
        files: [
          {
            path: "notes.txt",
            content: Buffer.from("Keep these notes.\r\n").toString("base64"),
            encoding: "base64",
            executable: false,
          },
        ],
      }),
      undefined,
    );
  });

  it("uses private upload begin/chunk/commit for ZIP imports", async () => {
    const zip = path.join(directory, "bundle.ZIP");
    const bytes = Buffer.from([80, 75, 3, 4, 1]);
    await fs.writeFile(zip, bytes);
    mocks.call.mockImplementation(async (_method, _opts, params) =>
      params.action === "begin"
        ? { uploadId: skillId, offset: 0, maxChunkBytes: 3 }
        : params.action === "chunk"
          ? {
              uploadId: skillId,
              offset: params.offset + Buffer.from(params.data, "base64").length,
              maxChunkBytes: 3,
            }
          : receipt,
    );
    await parse(["import", zip, "--slug", "checklist", "--json"]);
    expect(mocks.call.mock.calls.map((call) => call[0])).toEqual(
      Array(4).fill("skills.library.upload"),
    );
    expect(mocks.call.mock.calls.map((call) => call[2].action)).toEqual([
      "begin",
      "chunk",
      "chunk",
      "commit",
    ]);
    expect(
      Buffer.concat(
        mocks.call.mock.calls
          .filter((call) => call[2].action === "chunk")
          .map((call) => Buffer.from(call[2].data, "base64")),
      ),
    ).toEqual(bytes);
  });

  it.each([
    ["create", () => [directory, "--slug", "checklist"], "skills.library.save"],
    [
      "update",
      () => [skillId, path.join(directory, "SKILL.md"), "--expected-revision", revision],
      "skills.library.save",
    ],
    ["remove", () => [skillId, "--expected-revision", revision], "skills.library.mutate"],
    ["import", () => [directory, "--slug", "checklist"], "skills.library.save"],
  ])("rejects malformed receipt replies for %s", async (name, args, method) => {
    for (const reply of [null, {}, { ...receipt, entry: {} }, { ...receipt, state: "failed" }]) {
      for (const json of [false, true]) {
        vi.clearAllMocks();
        mocks.call.mockImplementation(async (calledMethod: string) =>
          calledMethod === "skills.library.read" ? read : reply,
        );
        await parse([name, ...args(), ...(json ? ["--json"] : [])]);
        expect(mocks.call.mock.calls.at(-1)?.[0]).toBe(method);
        expect(mocks.error).toHaveBeenCalledWith(
          expect.stringContaining("did not confirm publication"),
        );
        expect(mocks.exit).toHaveBeenCalledWith(1);
        expect(mocks.writeStdout).not.toHaveBeenCalled();
        expect(mocks.writeJson).not.toHaveBeenCalled();
      }
    }
  });

  const start = { uploadId: "u1", offset: 0, maxChunkBytes: 4 };
  const done = { ...start, offset: 2 };
  it.each([
    [null, null, 1, "did not open the upload"],
    [{ ...start, uploadId: " " }, null, 1, "did not open the upload"],
    [{ ...start, offset: undefined }, null, 1, "did not open the upload"],
    [{ ...start, maxChunkBytes: 0 }, null, 1, "did not open the upload"],
    [{ ...start, offset: 3 }, null, 1, "did not open the upload"],
    [start, null, 2, "acknowledgement did not match"],
    [done, null, 2, "did not confirm publication"],
    [done, { ...receipt, entry: {} }, 2, "did not confirm publication"],
    [done, { ...receipt, sessionActivation: undefined }, 2, "did not confirm publication"],
    [
      done,
      { ...receipt, entry: { skillId, slug: "checklist", revision, ownerLabel: "Alice" } },
      2,
      "did not confirm publication",
    ],
    [done, { ...receipt, state: "failed" }, 2, "did not confirm publication"],
    [done, { ...receipt, target: "workspace" }, 2, "did not confirm publication"],
  ])("stops ZIP import after invalid reply %j -> %j", async (begin, second, calls, message) => {
    const zip = path.join(directory, "bundle.zip");
    await fs.writeFile(zip, "PK");
    for (const json of [false, true]) {
      vi.clearAllMocks();
      mocks.call.mockResolvedValue(second).mockResolvedValueOnce(begin);
      await parse(["import", zip, "--slug", "checklist", ...(json ? ["--json"] : [])]);
      expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining(message));
      expect(mocks.exit).toHaveBeenCalledWith(1);
      expect(mocks.writeStdout).not.toHaveBeenCalled();
      expect(mocks.writeJson).not.toHaveBeenCalled();
      expect(mocks.call).toHaveBeenCalledTimes(calls);
    }
  });

  it("targets an exact session and skill without workspace overrides", async () => {
    await parse([
      "attach",
      "--session",
      "agent:main:shared",
      "--skill-id",
      skillId,
      "--revision",
      revision,
      "--json",
    ]);
    expect(mocks.call).toHaveBeenCalledWith(
      "skills.library.activate",
      expect.anything(),
      { action: "attach", sessionKey: "agent:main:shared", skillId, revision },
      undefined,
    );
  });

  it.each([
    [
      "refresh --skill-id",
      ["refresh", "--session", "agent:main:shared", "--skill-id", ""],
      "--skill-id must not be blank",
    ],
    [
      "attach --revision",
      ["attach", "--session", "agent:main:shared", "--skill-id", skillId, "--revision", ""],
      "--revision must not be blank",
    ],
    ["read --revision", ["read", skillId, "--revision", ""], "--revision must not be blank"],
    [
      "import --version local",
      ["import", "./local-skill", "--slug", "checklist", "--version", ""],
      "--version must not be blank",
    ],
    [
      "import --version clawhub",
      ["import", "owner/calendar", "--slug", "checklist", "--clawhub", "--version", "   "],
      "--version must not be blank",
    ],
  ])(
    "rejects an explicitly blank %s instead of dropping it to the omitted default",
    async (_label, args, message) => {
      await parse(args);
      expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining(message));
      expect(mocks.call).not.toHaveBeenCalled();
    },
  );
});

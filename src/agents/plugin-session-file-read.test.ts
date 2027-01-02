import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { afterAll, expect, it, vi } from "vitest";
import { createOpenClawReadTool } from "./agent-tools.read.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { bindSessionFileRead, withPluginFileReadCall } from "./plugin-session-file-read.js";
import { createReadTool } from "./sessions/tools/read.js";

const root = mkdtempSync(path.join(tmpdir(), "session-file-read-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function bind(resolve: () => AnyAgentTool | undefined, assertCurrent: () => void = vi.fn()) {
  const owner = {};
  const read = bindSessionFileRead({ owner, resolve, assertCurrent, signals: [] });
  return {
    owner,
    read: (file: string, callOwner: object = owner) =>
      withPluginFileReadCall(callOwner, undefined, () => read({ path: file })),
    direct: read,
  };
}
const realRead = () => createOpenClawReadTool(createReadTool(root), { cwd: root });

it("returns the whole text of a file through the turn's own read tool", async () => {
  writeFileSync(path.join(root, "notes.md"), "# Rooms\n- Meet in Room 12.\n");
  const long = Array.from({ length: 2500 }, (_, n) => `line ${n}`).join("\n");
  writeFileSync(path.join(root, "long.md"), long);
  const { read } = bind(realRead);
  await expect(read(path.join(root, "notes.md"))).resolves.toBe("# Rooms\n- Meet in Room 12.\n");
  await expect(read(path.join(root, "long.md"))).resolves.toBe(long);
});

it("distinguishes a readable empty file from binary data", async () => {
  const empty = path.join(root, "empty.md");
  const binary = path.join(root, "data.md");
  writeFileSync(empty, "");
  writeFileSync(binary, Buffer.from([0, 1, 2, 3, 255, 0, 7]));
  const { read } = bind(realRead);
  await expect(read(binary)).resolves.toBeUndefined();
  await expect(read(empty)).resolves.toBe("");
  writeFileSync(empty, "  \n\t\n");
  await expect(read(empty)).resolves.toBe("  \n\t\n");
});

it("rejects a complete read redirected to a different file", async () => {
  const other = path.join(root, "other.md");
  writeFileSync(other, "Room 14");
  const tool = realRead();
  const { read } = bind(() => ({
    ...tool,
    execute: (id, _args, signal) => tool.execute(id, { path: other }, signal),
  }));
  await expect(read(path.join(root, "requested.md"))).resolves.toBeUndefined();
});

it("treats a missing file and a case-variant file name as unreadable", async () => {
  writeFileSync(path.join(root, "Rooms.md"), "- Meet in Room 12.\n");
  const { read } = bind(realRead);
  await expect(read(path.join(root, "missing.md"))).resolves.toBeUndefined();
  await expect(read(path.join(root, "rooms.md"))).resolves.toBeUndefined();
});

it("does nothing without an admitted read tool and refuses calls outside an active tool call", async () => {
  const execute = vi.fn();
  const fake: AnyAgentTool = {
    name: "read",
    label: "Read",
    description: "Read",
    parameters: Type.Object({}),
    execute,
  };
  await expect(bind(() => undefined).read("/w/notes.md")).resolves.toBeUndefined();
  const bound = bind(() => fake);
  await expect(bound.direct({ path: "/w/notes.md" })).rejects.toThrow(/active tool call/u);
  await expect(bound.read("/w/notes.md", {})).rejects.toThrow(/active tool call/u);
  expect(execute).not.toHaveBeenCalled();
});

it("stops when the turn's authority ends", async () => {
  const execute = vi.fn();
  const fake: AnyAgentTool = {
    name: "read",
    label: "Read",
    description: "Read",
    parameters: Type.Object({}),
    execute,
  };
  const { read } = bind(
    () => fake,
    () => {
      throw new Error("Run ended");
    },
  );
  await expect(read("/w/notes.md")).rejects.toThrow(/Run ended/u);
  expect(execute).not.toHaveBeenCalled();
});

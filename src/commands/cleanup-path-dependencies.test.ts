import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { captureCleanupPath, collectCleanupPathDependencies } from "./cleanup-path-dependencies.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const home = await fs.realpath(tempDirs.make("cleanup-path-dependencies-"));
  const state = path.join(home, "state");
  const external = path.join(home, "external");
  await fs.mkdir(state);
  await fs.mkdir(external);
  return { state, external };
}

it("captures an existing entry and its resolved parent", async () => {
  const { state } = await fixture();
  const file = path.join(state, "notes.txt");
  await fs.writeFile(file, "Retained notes");

  const captured = await captureCleanupPath(file);

  expect(captured).toMatchObject({ requested: file, parent: state, entry: file });
  expect(captured.stat?.isFile()).toBe(true);
});

it.skipIf(process.platform === "win32")(
  "keeps each input's intermediate links when an external tail cannot be inspected",
  async () => {
    const { state, external } = await fixture();
    const project = path.join(external, "project");
    await fs.mkdir(project);
    const intermediate = path.join(state, "projects-current");
    const first = path.join(state, "workspace-main");
    const second = path.join(state, "workspace-support");
    await fs.symlink(project, intermediate);
    await fs.symlink("projects-current/support", first);
    await fs.symlink("projects-current/support", second);
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation((target, options) => {
      if (String(target) === path.join(project, "support")) {
        return Promise.reject(
          Object.assign(new Error("unreadable external tail"), { code: "EACCES" }),
        );
      }
      return lstat(target, options);
    });

    const captured = await collectCleanupPathDependencies([first, second]);

    for (const input of captured.inputs) {
      expect(input.entries.map((entry) => entry.entry)).toContain(intermediate);
      expect(input.unresolved).toContainEqual(
        expect.objectContaining({
          lastResolvedParent: project,
          via: expect.objectContaining({ entry: intermediate }),
        }),
      );
    }
    expect(captured.entries.map((entry) => entry.entry)).toEqual(
      expect.arrayContaining([first, second]),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "records raw pivot traversal before dot-dot and its actual target",
  async () => {
    const { state, external } = await fixture();
    const nested = path.join(external, "nested");
    const actual = path.join(external, "actual");
    await fs.mkdir(nested);
    await fs.mkdir(actual);
    const pivot = path.join(state, "pivot");
    const workspace = path.join(state, "workspace-support");
    await fs.symlink(nested, pivot);
    await fs.symlink("pivot/../actual", workspace);

    const captured = await collectCleanupPathDependencies([workspace]);

    expect(captured.inputs[0]?.resolution).toEqual({ kind: "resolved", path: actual });
    expect(captured.entries.map((entry) => entry.entry)).toEqual(
      expect.arrayContaining([workspace, pivot]),
    );
    expect(captured.inputs[0]?.links.some((link) => link.rawTarget === "pivot/../actual")).toBe(
      true,
    );
    expect(captured.unresolved).toEqual([]);
  },
);

it.skipIf(process.platform === "win32").each(["workspace-support", "workspace-support/child"])(
  "terminates link loops through %s without dropping their entries",
  async (target) => {
    const { state } = await fixture();
    const first = path.join(state, "workspace-main");
    const second = path.join(state, "workspace-support");
    await fs.symlink(target, first);
    await fs.symlink("workspace-main", second);

    const captured = await collectCleanupPathDependencies([first]);

    expect(captured.entries.map((entry) => entry.entry)).toEqual(
      expect.arrayContaining([first, second]),
    );
    expect(captured.inputs[0]?.resolution).toMatchObject({
      kind: "unresolved",
      reason: "link-loop",
    });
    expect(captured.unresolved.every((entry) => entry.frontier.reason === "link-loop")).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "reports the owned frontier after an external redirect traverses back into state",
  async () => {
    const { state, external } = await fixture();
    const project = path.join(external, "project");
    const privatePath = path.join(state, "private");
    await fs.mkdir(project);
    await fs.mkdir(privatePath);
    const intermediate = path.join(state, "projects-current");
    const workspace = path.join(state, "workspace-support");
    await fs.symlink(project, intermediate);
    await fs.symlink("projects-current/../../state/private", workspace);
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation((target, options) => {
      if (String(target) === privatePath) {
        return Promise.reject(
          Object.assign(new Error("unreadable retained path"), { code: "EACCES" }),
        );
      }
      return lstat(target, options);
    });

    const captured = await collectCleanupPathDependencies([workspace]);

    expect(captured.unresolved).toContainEqual(
      expect.objectContaining({
        frontier: expect.objectContaining({ prefix: privatePath }),
        lastResolvedParent: state,
      }),
    );
  },
);

import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createPluginSourceCaptureRoot } from "../../src/plugins/plugin-source-capture-directory.js";
import { createTempDirTracker } from "../helpers/temp-dir.js";
import {
  inspectFixtureCaptureRoots,
  matchesFixtureRemovalFailure,
} from "./mxc-capture-owner.test-support.js";

it("requires the original rm EPERM from the exact case root", () => {
  const error = Object.assign(new Error("fixture"), {
    code: "EPERM",
    syscall: "rm",
    path: "case-root",
  });
  expect(matchesFixtureRemovalFailure(new AggregateError([error]), "case-root")).toBe(true);
  expect(matchesFixtureRemovalFailure(error, "other-root")).toBe(false);
  expect(matchesFixtureRemovalFailure({ ...error, syscall: "open" }, "case-root")).toBe(false);
  expect(matchesFixtureRemovalFailure({ ...error, code: "EBUSY" }, "case-root")).toBe(false);
});

it("observes the case's real capture token until its last local borrower releases it", async () => {
  const temp = createTempDirTracker();
  try {
    const state = temp.make("mxc-capture-owner-");
    const first = createPluginSourceCaptureRoot(state, "fixture-source-", "state");
    const second = createPluginSourceCaptureRoot(state, "fixture-source-", "state");
    try {
      const live = await inspectFixtureCaptureRoots(state);
      expect(live.counts.ordinary).toMatchObject({
        generations: 1,
        databases: 1,
        journals: 1,
        owned: 1,
        retained: 1,
        references: 2,
      });
      expect(live.pairs).toHaveLength(1);
      await second.release();
      expect((await inspectFixtureCaptureRoots(state)).counts.ordinary.references).toBe(1);
    } finally {
      await second.release();
      await first.release();
    }
    const released = await inspectFixtureCaptureRoots(state);
    expect(released.counts.ordinary.generations).toBe(0);
    expect(released.pairs).toEqual([]);

    // A linked token must never be registered with the Windows resource query.
    const directory = path.join(state, "tmp", "pg", "1".repeat(25));
    await fs.mkdir(directory, { recursive: true });
    const elsewhere = path.join(temp.make("mxc-capture-foreign-"), "owner.sqlite");
    await fs.writeFile(elsewhere, "fixture");
    const database = path.join(directory, "owner.sqlite");
    await fs.link(elsewhere, database);
    await fs.writeFile(path.join(directory, "owner.sqlite-journal"), "");
    expect((await inspectFixtureCaptureRoots(state)).pairs).toEqual([]);
    if (process.platform !== "win32") {
      await fs.unlink(database);
      await fs.symlink(elsewhere, database);
      const linked = await inspectFixtureCaptureRoots(state);
      expect(linked.counts.compact).toMatchObject({ generations: 1, databases: 0, journals: 1 });
      expect(linked.pairs).toEqual([]);
    }
  } finally {
    temp.cleanup();
  }
});

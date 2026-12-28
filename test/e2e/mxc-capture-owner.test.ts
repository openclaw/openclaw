import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { useSandboxRegistryState } from "../../src/agents/sandbox/registry.test-support.js";
import { createPluginCache, retirePluginCache } from "../../src/plugins/plugin-cache.js";
import {
  inheritPluginNativeAdmissions,
  nativeAdmissionStateFor,
  retainNativePath,
} from "../../src/plugins/plugin-native-admission-state.js";
import { withPluginSourceCaptureStorage } from "../../src/plugins/plugin-source-capture-context.js";
import {
  createPluginSourceCaptureRoot,
  retainPluginSourceCaptureInstance,
} from "../../src/plugins/plugin-source-capture-directory.js";
import { createTempDirTracker } from "../helpers/temp-dir.js";
import { withMxcFixtureGateway } from "./mxc-autoreview-gateway.test-support.js";
import {
  describeFixtureClaimHistory,
  inspectFixtureCaptureRoots,
  matchesFixtureRemovalFailure,
  observeFixtureClaimOwnership,
} from "./mxc-capture-owner.test-support.js";

describe("managed MXC registry and cache ownership", () => {
  const fixture = useSandboxRegistryState("mxc-registry-retirement-");
  it("preserves a reported cache failure alongside a failed post-retirement observation", async () => {
    const cache = createPluginCache();
    cache.retireRegistryLoads = async () => ({
      cleanupCount: 1,
      failures: [{ pluginId: "fixture", hookId: "fixture", error: new Error("fixture cleanup") }],
    });
    const diagnosticError = new Error("fixture post-retirement observation failed");
    await expect(
      withMxcFixtureGateway(
        fixture.root,
        path.join(fixture.root, "agent"),
        cache,
        {
          async beforeRetirement() {},
          async afterRetirement() {
            throw diagnosticError;
          },
        },
        async () => {},
      ),
    ).rejects.toMatchObject({
      errors: [
        new Error("Reviewer fixture plugin cache retirement failed for 1 resources."),
        diagnosticError,
      ],
    });
  });
  it("releases an actual case-cache borrower even if its pre-retirement observation fails", async () => {
    const cache = createPluginCache();
    using observer = observeFixtureClaimOwnership(fixture.root);
    const capture = createPluginSourceCaptureRoot(fixture.root, "observed-source-", "state");
    const generation = path.dirname(path.dirname(capture.directory));
    const observedFailure = new Error("fixture observation failed");
    const order: string[] = [];
    try {
      await expect(
        withMxcFixtureGateway(
          fixture.root,
          path.join(fixture.root, "agent"),
          cache,
          {
            async beforeRetirement() {
              order.push("observation");
              expect(observer.counts(generation, cache).caseCache).toBe(1);
              throw observedFailure;
            },
            async afterRetirement(summary) {
              order.push("retired");
              expect(summary.failures).toBe(0);
              expect(observer.counts(generation, cache).caseCache).toBe(0);
            },
          },
          async (owned) => {
            withPluginSourceCaptureStorage({ stateDir: fixture.root, placement: "state" }, () => {
              retainNativePath(
                nativeAdmissionStateFor(cache),
                path.join(capture.directory, "fixture"),
              );
            });
            owned.defer(() => {
              order.push("registry");
            });
          },
        ),
      ).rejects.toBe(observedFailure);
      expect(order).toEqual(["registry", "observation", "retired"]);
    } finally {
      await capture.release();
    }
  });
});

describe("sandbox state removal after runtime owner retirement", () => {
  let capture: ReturnType<typeof createPluginSourceCaptureRoot> | undefined;
  let journal: string | undefined;
  // Registered before the file fixture, like the installed runtime's outer afterEach.
  afterEach(async () => {
    expect(journal).toBeDefined();
    expect((await fs.lstat(journal!)).isFile()).toBe(true);
    await capture?.release();
  });
  const state = useSandboxRegistryState("mxc-owner-order-", undefined, {
    async afterRuntimeTeardown() {
      expect((await fs.stat(state.root)).isDirectory()).toBe(true);
      await expect(fs.lstat(journal!)).rejects.toMatchObject({ code: "ENOENT" });
    },
  });
  it("keeps a real SQLite capture token intact until its case owner releases it", async () => {
    capture = createPluginSourceCaptureRoot(state.root, "fixture-source-", "state");
    const observation = await inspectFixtureCaptureRoots(state.root);
    expect(observation.pairs).toHaveLength(1);
    journal = observation.pairs[0]?.[1];
  });
});

describe("sandbox state retention after a failed runtime hook", () => {
  const ownerFailure = "fixture runtime owner did not retire";
  let errors: string[] = [];
  let removalStarted = false;
  afterEach(() => {
    throw new Error(ownerFailure);
  });
  const state = useSandboxRegistryState("mxc-owner-failure-", undefined, {
    async afterRuntimeTeardown() {
      removalStarted = true;
    },
  });
  it.fails("keeps the original owner error and the case's recovery state", async ({
    onTestFinished,
    task,
  }) => {
    await fs.writeFile(path.join(state.root, "recovery"), "recoverable");
    onTestFinished(() => {
      errors = task.result?.errors?.map((error) => error.message) ?? [];
    });
  });
  afterAll(async () => {
    try {
      expect(errors).toEqual([ownerFailure]);
      expect(removalStarted).toBe(false);
      expect(await fs.readFile(path.join(state.root, "recovery"), "utf8")).toBe("recoverable");
    } finally {
      await fs.rm(state.root, { recursive: true, force: true });
    }
  });
});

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

it("reports the two actual admission borrowers until their last pin releases", async () => {
  const temp = createTempDirTracker();
  try {
    const stateDir = temp.make("capture-admission-owners-");
    let phase = "registration";
    using observer = observeFixtureClaimOwnership(stateDir, () => phase);
    const capture = createPluginSourceCaptureRoot(stateDir, "fixture-", "state");
    const generation = path.dirname(path.dirname(capture.directory));
    try {
      await using first = createPluginCache();
      await using second = createPluginCache();
      withPluginSourceCaptureStorage({ stateDir, placement: "state" }, () => {
        const state = nativeAdmissionStateFor(first);
        retainNativePath(state, path.join(capture.directory, "fixture"));
        phase = "tool resolution";
        inheritPluginNativeAdmissions(first, second);
      });
      expect(observer.counts(generation, first)).toMatchObject({
        caseCache: 1,
        operationCache: 1,
        boundPins: 1,
        pinnedReferences: 1,
        attemptedNativeLoads: 0,
        borrowers: [
          { id: 1, phase: "registration", role: "case" },
          { id: 2, phase: "tool resolution", role: "operation" },
        ],
      });
      await retirePluginCache(first, undefined, { waitForSettlement: true });
      expect(observer.counts(generation, first)).toMatchObject({
        caseCache: 0,
        operationCache: 1,
        borrowers: [{ id: 2, phase: "tool resolution", role: "operation" }],
        boundPins: 1,
        pinnedReferences: 1,
      });
      await retirePluginCache(second, undefined, { waitForSettlement: true });
      expect(observer.counts(generation, first)).toMatchObject({
        caseCache: 0,
        operationCache: 0,
        borrowers: [],
        boundPins: 0,
        pinnedReferences: 0,
      });
    } finally {
      await capture.release();
    }
  } finally {
    temp.cleanup();
  }
});

it("observes the case's real capture token until its last local borrower releases it", async () => {
  const temp = createTempDirTracker();
  try {
    const state = temp.make("mxc-capture-owner-");
    const journals = new Set<string>();
    using observer = observeFixtureClaimOwnership(state);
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
      expect(describeFixtureClaimHistory(live.pairs, journals, observer)).toMatchObject([
        { id: 1, layout: "ordinary", paired: true, ownership: { references: 2 } },
      ]);
      await second.release();
      expect((await inspectFixtureCaptureRoots(state)).counts.ordinary.references).toBe(1);
    } finally {
      await second.release();
      await first.release();
    }
    const released = await inspectFixtureCaptureRoots(state);
    expect(released.counts.ordinary.generations).toBe(0);
    expect(released.pairs).toEqual([]);
    expect(describeFixtureClaimHistory(released.pairs, journals, observer)).toMatchObject([
      { id: 1, layout: "ordinary", paired: false, ownership: { references: 0, owned: false } },
    ]);

    const compact = retainPluginSourceCaptureInstance(state, "state", "compact-generation");
    try {
      const contents = compact.createDirectory("p");
      const generation = path.dirname(path.dirname(contents));
      const journal = path.join(generation, "owner.sqlite-journal");
      const live = await inspectFixtureCaptureRoots(state);
      expect(live.counts.compact).toMatchObject({ databases: 1, journals: 1, owned: 1 });
      expect(live.pairs).toEqual([[path.join(generation, "owner.sqlite"), journal]]);
      expect(describeFixtureClaimHistory(live.pairs, journals, observer)[1]).toMatchObject({
        id: 2,
        layout: "compact",
        paired: true,
        ownership: { references: 1 },
      });
      await compact.releaseAsync();
      await expect(fs.lstat(journal)).rejects.toMatchObject({ code: "ENOENT" });
      const final = await inspectFixtureCaptureRoots(state);
      expect(describeFixtureClaimHistory(final.pairs, journals, observer)[1]).toMatchObject({
        id: 2,
        layout: "compact",
        paired: false,
        ownership: { references: 0 },
      });
    } finally {
      await compact.releaseAsync();
    }

    // A linked token must never be registered with the Windows resource query.
    const directory = path.join(state, "tmp", "plugin-captures", "1".repeat(25));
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

import { afterAll, beforeAll, expect, test } from "vitest";
import { createLocaleFinalizerHarness } from "./control-ui-locale-finalizer.test-support.js";

const it = test.skipIf(process.platform === "win32");
const harness = createLocaleFinalizerHarness();
if (process.platform !== "win32") {
  beforeAll(() => harness.prepare());
  afterAll(() => harness.cleanup());
}
type Result = Awaited<ReturnType<typeof harness.run>>;
const id = (key: string) => "localeWorkflowProof." + key;
const delta = ["edit", "add"].map(id);
const translated = (r: Result, key: string, locale = "sv") =>
  r.memory(locale).find((entry) => entry.segment_id === id(key))?.translated;
const noEffects = (r: Result) =>
  expect(r).toMatchObject({ workerRequests: [], providerRequests: [], publicationCalls: [] });
const validated = (r: Result) => {
  expect(r.failure).toBe("");
};
const copies = {
  keep: "worker::Keep locale proof",
  edit: "finalizer::New locale proof {name}",
  add: "finalizer::Latest locale proof",
};
it.each([false, true])(
  "re-pins main and defers only if it moves again: %s",
  async (movesAgain) => {
    const r = await harness.run({
      publish: true,
      advanceDuringCheckout: true,
      advanceAfterCatchup: movesAgain,
    });
    validated(r);
    expect(r).toMatchObject({ sourceAtSetup: r.fresh, admittedSource: r.fresh });
    expect(r.workerRequests).toHaveLength(1);
    expect(r.workerRequests[0]?.ids).toEqual(["keep", "edit", "remove"].map(id));
    expect(r.providerRequests.length).toBeGreaterThanOrEqual(22);
    expect(r.providerRequests[0]?.proof).toEqual({
      [id("edit")]: "New locale proof {name}",
      [id("add")]: "Latest locale proof",
    });
    for (const request of r.providerRequests.slice(0, 22)) {
      expect(request.ids).toEqual(delta);
    }
    if (!movesAgain) {
      for (const [key, value] of Object.entries(copies)) {
        expect(translated(r, key)).toBe(value);
      }
    }
    expect(translated(r, "remove")).toBeUndefined();
    expect(r.publication.branchExists, r.publication.summary).toBe(true);
    expect(r.publicationCalls.some((call) => call.startsWith("pr create "))).toBe(true);
    expect(r.publication.mainHead).toBe(movesAgain ? r.later : r.fresh);
    expect(r.publication.mergeCalls).not.toContain("--auto --squash");
    expect(r.publication.summary).not.toContain("Requested squash merge");
    expect(r.publication.summary).not.toContain("Squash auto-merge already enabled");
    expect(r.tipParents).toEqual([r.publication.branchHead, r.publication.mainHead]);
    if (movesAgain) {
      expect(r.publication.summary).toContain(
        "Deferred stale generated output because generator inputs changed on main.",
      );
      expect(r.previousCandidateIsAncestor).toBe(false);
      expect(
        r.trace.find((entry) => entry.step === "Catch up control UI locale attempt 2")?.status,
      ).toBe(0);
      expect(
        r.trace.find((entry) => entry.step === "Catch up control UI locale attempt 3")?.status,
      ).toBe("skipped");
      expect(r.providerRequests).toHaveLength(44);
      expect(r.steps.publish_2?.outputs.result).toBe("published");
      expect(translated(r, "add")).toBe("finalizer::Later locale proof");
    } else {
      expect(r.steps.publish?.outputs.result).toBe("published");
      expect(r.publication.summary).toContain(
        "control-ui-locale-refresh: attempt=1 result=published",
      );
      expect(
        r.trace.find((entry) => entry.step === "Catch up control UI locale attempt 2")?.status,
      ).toBe("skipped");
      expect(r.providerRequests).toHaveLength(22);
      const entries = r
        .publishedMemory("sv")
        .filter((entry) => entry.segment_id.startsWith(id("")));
      expect(
        Object.fromEntries(entries.map((entry) => [entry.segment_id, entry.translated])),
      ).toEqual(Object.fromEntries(Object.entries(copies).map(([key, value]) => [id(key), value])));
    }
  },
  180_000,
);

it.each([
  [undefined, copies.keep, false],
  ["metadata", "finalizer::Keep locale proof", true],
] as const)(
  "preserves full-refresh worker compatibility: %s",
  async (change, expected, retranslatesKeep) => {
    const r = await harness.run({ fullRefresh: true, change });
    validated(r);
    const workerIds = r.workerRequests.flatMap((request) => request.ids);
    expect(workerIds).toHaveLength(26);
    expect(new Set(workerIds).size).toBe(26);
    expect(workerIds).toContain(id("keep"));
    expect(r.providerRequests.flatMap((request) => request.ids).includes(id("keep"))).toBe(
      retranslatesKeep,
    );
    expect(translated(r, "keep")).toBe(expected);
    // Forced replay must not overwrite this compatible sibling.
    expect(translated(r, "keep", "fr")).toBe("canonical::Keep locale proof");
  },
);

it("keeps a canonical correction through catch-up", async () => {
  const r = await harness.run({ change: "canonical" });
  validated(r);
  expect(translated(r, "keep")).toBe("Canonical correction");
});

it.each([
  { repository: "fork/openclaw", ref: "refs/heads/main" },
  { repository: "openclaw/openclaw", ref: "refs/heads/topic" },
])("rejects provenance before effects: $repository $ref", async (provenance) => {
  const r = await harness.run({ ...provenance, publish: true });
  noEffects(r);
  expect(r.publication.branchExists).toBe(false);
});

it("propagates failed publisher admission before effects", async () => {
  const r = await harness.run({ preflightAllowed: false, publish: true });
  expect(r.failure).toContain("Repository auto-merge must be enabled");
  noEffects(r);
});

it("does not restore same-run memory when generator policy moves", async () => {
  const r = await harness.run({ publish: true, advancePolicy: true });
  validated(r);
  expect(r.steps.attempt_2?.outputs.skipped).not.toBe("true");
  expect(r.steps.publish_2?.outputs.result).toBe("published");
  expect(translated(r, "keep")).not.toBe("worker::Keep locale proof");
});

it("stops a locale retry when dependency inputs move", async () => {
  const r = await harness.run({ publish: true, advanceDependency: true });
  validated(r);
  expect(r.steps.attempt_2?.outputs.skipped).toBe("true");
  expect(
    r.trace.find((entry) => entry.step === "Replace generated locale pull request 2")?.status,
  ).toBe("skipped");
  expect(r.providerRequests).toHaveLength(22);
});

it("reuses generated memory when only extension source moves", async () => {
  const r = await harness.run({ publish: true, advanceExtension: true });
  validated(r);
  expect(r.publication.branchExists).toBe(true);
  expect(r.publication.mergeCalls).not.toContain("--auto --squash");
  expect(r.steps.publish_2?.outputs.result).toBe("published");
  expect(r.catchupFiles.some((file) => file.endsWith(".ts"))).toBe(false);
  expect(r.catchupFiles.some((file) => file.endsWith(".tm.jsonl"))).toBe(true);
  expect(r.providerRequests).toHaveLength(22);
  expect(r.providerRequests.some((request) => request.ids.includes(id("keep")))).toBe(false);
});

it("stops publishing after four deferred attempts", async () => {
  const r = await harness.run({
    publish: true,
    advanceDuringCheckout: true,
    advanceEveryPublish: true,
  });
  validated(r);
  expect(r.steps.publish_4?.outputs.result).toBe("deferred");
  expect(r.publication.mergeCalls).not.toContain("--auto");
  expect(r.publication.mergeCalls).not.toContain("--squash");
  expect(r.failure).toBe("");
  expect(r.trace.at(-1)).toMatchObject({
    step: "Warn when the control UI locale snapshot was not published",
    status: 0,
  });
}, 300_000);

it("fails a locale retry when RUNNER_TEMP is unset", async () => {
  const r = await harness.run({
    publish: true,
    advanceAfterCatchup: true,
    advanceDuringCheckout: true,
    unsetRunnerTemp: true,
  });
  expect(r.failure).toContain("RUNNER_TEMP");
  expect(
    r.trace.find((entry) => entry.step === "Catch up control UI locale attempt 2")?.status,
  ).not.toBe(0);
  expect(
    r.trace.find((entry) => entry.step === "Catch up control UI locale attempt 3")?.status,
  ).toBe("skipped");
});

it.each([
  ["foreign-run", "does not belong to this source and workflow attempt"],
  ["path", "invalid or duplicate memory path"],
  ["fallback", "fallback-containing locale artifact"],
] as const)("rejects %s before finalizer effects", async (artifactFault, error) => {
  const r = await harness.run({ artifactFault, publish: true });
  expect(r.workerRequests.length).toBeGreaterThan(0);
  expect(r).toMatchObject({
    providerRequests: [],
    publicationCalls: [expect.stringContaining("api --method GET repos/openclaw/openclaw/pulls")],
    publication: { branchExists: false },
  });
  expect(r.failure).toContain(error);
});

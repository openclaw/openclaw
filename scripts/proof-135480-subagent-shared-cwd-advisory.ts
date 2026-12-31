import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

type SpawnedContextModule = typeof import("../src/agents/spawned-context.js");
type SessionAccessorModule = typeof import("../src/config/sessions/session-accessor.js");
type SubagentListModule = typeof import("../src/agents/subagents/registry/subagent-list.js");
type SubagentRegistryQueriesModule =
  typeof import("../src/agents/subagents/registry/subagent-registry-queries.js");
type SubagentsCommandModule =
  typeof import("../src/auto-reply/reply/commands-subagents/action-list.js");
type SubagentListTestSupportModule =
  typeof import("../src/agents/subagents/registry/subagent-list.test-support.js");
type SubagentRunRecord =
  import("../src/agents/subagents/registry/subagent-registry.types.js").SubagentRunRecord;
type SubagentRunReadRecord =
  import("../src/agents/subagents/registry/subagent-registry-read.types.js").SubagentRunReadRecord;
type OpenClawConfig = import("../src/config/types.openclaw.js").OpenClawConfig;

let failures = 0;

function check(label: string, run: () => void): void {
  try {
    run();
    console.log(`   ✓ ${label}`);
  } catch (error) {
    failures += 1;
    console.log(`   ✗ ${label}`);
    console.log(`     ${error instanceof Error ? error.message : String(error)}`);
  }
}

function makeRun(suffix: string, now: number, options?: { ended?: boolean }): SubagentRunRecord {
  return {
    runId: `run-${suffix}`,
    childSessionKey: `agent:main:subagent:${suffix}`,
    controllerSessionKey: "agent:main:main",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: `work inside ${suffix}`,
    cleanup: "keep",
    createdAt: now - 120_000,
    execution: options?.ended
      ? {
          status: "terminal",
          startedAt: now - 120_000,
          endedAt: now - 60_000,
          outcome: { status: "ok" },
        }
      : { status: "running", startedAt: now - 120_000 },
  } as SubagentRunRecord;
}

async function main(): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-proof-135480-"));
  process.env.OPENCLAW_HOME = path.join(root, "home");
  await fs.mkdir(process.env.OPENCLAW_HOME, { recursive: true });

  const { resolveExplicitSpawnedCwd } =
    (await import("../src/agents/spawned-context.js")) as SpawnedContextModule;
  const { upsertSessionEntryCore } =
    (await import("../src/config/sessions/session-accessor.js")) as SessionAccessorModule;
  const { buildSubagentList, captureSubagentListReadContext, readSubagentListSessionEntries } =
    (await import("../src/agents/subagents/registry/subagent-list.js")) as SubagentListModule;
  const { buildSubagentRunReadIndexFromRuns } =
    (await import("../src/agents/subagents/registry/subagent-registry-queries.js")) as SubagentRegistryQueriesModule;
  const { handleSubagentsListAction } =
    (await import("../src/auto-reply/reply/commands-subagents/action-list.js")) as SubagentsCommandModule;
  const { expectedSharedCwdPath } =
    (await import("../src/agents/subagents/registry/subagent-list.test-support.js")) as SubagentListTestSupportModule;

  const buildReadContext = (runs: SubagentRunRecord[], recentMinutes: number) => {
    const readIndex = buildSubagentRunReadIndexFromRuns<SubagentRunReadRecord>({
      runs: new Map<string, SubagentRunReadRecord>(),
      inMemoryRuns: [],
    });
    return captureSubagentListReadContext(
      runs,
      readIndex,
      new Map<string, SubagentRunRecord>(),
      recentMinutes,
    );
  };

  const createChildSession = async (params: {
    storePath: string;
    sessionKey: string;
    requestedCwd?: string;
    persistCwd?: boolean;
    senderRestricted?: boolean;
  }) => {
    const spawnedCwd = resolveExplicitSpawnedCwd(params.requestedCwd);
    await upsertSessionEntryCore({ storePath: params.storePath, sessionKey: params.sessionKey }, {
      spawnedBy: "agent:main:main",
      completionOwnerSessionKey: "agent:main:main",
      parentSessionKey: "agent:main:main",
      ...(spawnedCwd && params.persistCwd !== false ? { spawnedCwd } : {}),
      ...(params.senderRestricted
        ? { inheritedToolPolicySource: "sender", sessionRoot: spawnedCwd }
        : {}),
      inheritedToolPolicyVersion: 1,
    } as never);
    return spawnedCwd;
  };

  const listFor = async (storePath: string, runs: SubagentRunRecord[]) => {
    const cfg = { session: { store: storePath } } as OpenClawConfig;
    const context = buildReadContext(runs, 30);
    const list = buildSubagentList({
      context,
      sessionEntries: await readSubagentListSessionEntries(cfg, context),
    });
    const text = await handleSubagentsListAction({
      params: { cfg },
      readContext: { list: context },
    } as never);
    return { list, text };
  };

  const groupFor = (list: ReturnType<SubagentListModule["buildSubagentList"]>, runId: string) => {
    const groupId = list.active.find((item) => item.runId === runId)?.sharedCwdGroupId;
    return list.sharedCwdGroups.find((group) => group.id === groupId);
  };

  const now = Date.now();

  console.log("── scenario 1: PRE-FIX CONTROL — ACP children with no persisted cwd ──");
  {
    const store = path.join(root, "sessions-acp-prefix.json");
    const dir = path.join(root, "acp-shared");
    await fs.mkdir(dir, { recursive: true });
    const runs = [makeRun("acp-prefix-a", now), makeRun("acp-prefix-b", now)];
    for (const run of runs) {
      await createChildSession({
        storePath: store,
        sessionKey: run.childSessionKey,
        requestedCwd: dir,
        persistCwd: false,
      });
    }
    const { list } = await listFor(store, runs);
    console.log(`   two live ACP children in ${dir}, field not persisted`);
    check("no advisory — this is the false negative the PR fixes", () => {
      assert.equal(list.active.length, 2);
      for (const run of runs) {
        assert.equal(groupFor(list, run.runId), undefined);
      }
    });
  }

  console.log("── scenario 2: POST-FIX — the same ACP children, cwd persisted ──");
  {
    const store = path.join(root, "sessions-acp-postfix.json");
    const dir = path.join(root, "acp-shared-post");
    await fs.mkdir(dir, { recursive: true });
    const runs = [makeRun("acp-post-a", now), makeRun("acp-post-b", now)];
    for (const run of runs) {
      await createChildSession({
        storePath: store,
        sessionKey: run.childSessionKey,
        requestedCwd: dir,
      });
    }
    const { list, text } = await listFor(store, runs);
    const first = groupFor(list, runs[0]!.runId);
    console.log(`   run ${runs[0]!.runId} group: ${JSON.stringify(first)}`);
    check("both ACP rows refer to one exact group summary", () => {
      assert.deepEqual(first, {
        id: 1,
        path: expectedSharedCwdPath(dir),
        runCount: 2,
        runIds: runs.map((run) => run.runId),
      });
      assert.equal(list.active[0]?.sharedCwdGroupId, 1);
      assert.equal(list.active[1]?.sharedCwdGroupId, 1);
    });
    check("the /subagents text surface emits the directory once", () => {
      const rendered = JSON.stringify(text);
      assert.equal(rendered.split(expectedSharedCwdPath(dir)).length, 2);
    });
  }

  console.log("── scenario 3: cross-runtime — one native child, one ACP child ──");
  {
    const store = path.join(root, "sessions-cross-runtime.json");
    const dir = path.join(root, "cross-runtime-shared");
    await fs.mkdir(dir, { recursive: true });
    const nativeRun = makeRun("native-child", now);
    const acpRun = makeRun("acp-child", now);
    for (const run of [nativeRun, acpRun]) {
      await createChildSession({
        storePath: store,
        sessionKey: run.childSessionKey,
        requestedCwd: dir,
      });
    }
    const { list } = await listFor(store, [nativeRun, acpRun]);
    check("the native and ACP rows refer to the same group", () => {
      assert.equal(list.active.find((item) => item.runId === nativeRun.runId)?.sharedCwdGroupId, 1);
      assert.equal(list.active.find((item) => item.runId === acpRun.runId)?.sharedCwdGroupId, 1);
      assert.deepEqual(
        groupFor(list, nativeRun.runId)?.runIds,
        [nativeRun.runId, acpRun.runId].toSorted(),
      );
    });
  }

  console.log("── scenario 4: symlink alias to one real checkout ──");
  {
    const store = path.join(root, "sessions-alias.json");
    const realDir = path.join(root, "alias-real");
    const linkDir = path.join(root, "alias-link");
    await fs.mkdir(realDir, { recursive: true });
    await fs.symlink(realDir, linkDir, "dir");
    const canonical = await fs.realpath(realDir);
    const realRun = makeRun("alias-real-run", now);
    const linkRun = makeRun("alias-link-run", now);
    await createChildSession({
      storePath: store,
      sessionKey: realRun.childSessionKey,
      requestedCwd: realDir,
    });
    await createChildSession({
      storePath: store,
      sessionKey: linkRun.childSessionKey,
      requestedCwd: linkDir,
    });
    const { list } = await listFor(store, [realRun, linkRun]);
    console.log(`   ${linkDir} -> ${canonical}`);
    console.log(`   alias group: ${JSON.stringify(groupFor(list, linkRun.runId))}`);
    check("aliased runs group together and report the canonical directory", () => {
      assert.deepEqual(groupFor(list, realRun.runId), {
        id: 1,
        path: expectedSharedCwdPath(canonical),
        runCount: 2,
        runIds: [realRun.runId, linkRun.runId].toSorted(),
      });
      assert.equal(list.active.find((item) => item.runId === linkRun.runId)?.sharedCwdGroupId, 1);
    });
  }

  console.log("── scenario 5: inherited workspace stays silent ──");
  {
    const store = path.join(root, "sessions-inherited.json");
    const runs = [makeRun("inherited-a", now), makeRun("inherited-b", now)];
    for (const run of runs) {
      await createChildSession({ storePath: store, sessionKey: run.childSessionKey });
    }
    const { list } = await listFor(store, runs);
    check("no advisory for children that named no directory", () => {
      assert.equal(list.active.length, 2);
      for (const run of runs) {
        assert.equal(groupFor(list, run.runId), undefined);
      }
    });
  }

  console.log("── scenario 6: distinct directories stay silent ──");
  {
    const store = path.join(root, "sessions-distinct.json");
    const runA = makeRun("distinct-a", now);
    const runB = makeRun("distinct-b", now);
    const dirA = path.join(root, "distinct-a-dir");
    const dirB = path.join(root, "distinct-b-dir");
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });
    await createChildSession({
      storePath: store,
      sessionKey: runA.childSessionKey,
      requestedCwd: dirA,
    });
    await createChildSession({
      storePath: store,
      sessionKey: runB.childSessionKey,
      requestedCwd: dirB,
    });
    const { list } = await listFor(store, [runA, runB]);
    check("two different checkouts are not reported as a collision", () => {
      assert.equal(groupFor(list, runA.runId), undefined);
      assert.equal(groupFor(list, runB.runId), undefined);
    });
  }

  console.log("── scenario 7: deleted directory falls back to lexical grouping ──");
  {
    const store = path.join(root, "sessions-deleted.json");
    const dir = path.join(root, "deleted-tree");
    await fs.mkdir(dir, { recursive: true });
    const runs = [makeRun("deleted-a", now), makeRun("deleted-b", now)];
    for (const run of runs) {
      await createChildSession({
        storePath: store,
        sessionKey: run.childSessionKey,
        requestedCwd: dir,
      });
    }
    await fs.rm(dir, { recursive: true, force: true });
    const { list } = await listFor(store, runs);
    console.log(`   ${dir} removed after spawn; advisory still resolves`);
    check("grouping survives an unresolvable directory without throwing", () => {
      for (const run of runs) {
        assert.equal(groupFor(list, run.runId)?.path, expectedSharedCwdPath(dir));
      }
    });
  }

  console.log("── scenario 8: model-context bound at the supported child maximum ──");
  {
    const PATH_MAX = 72;
    const deepDir = path.join(
      root,
      "home/operator/projects/worktrees/openclaw-feat-subagent-shared-cwd-advisory/packages/agent-core",
    );
    await fs.mkdir(deepDir, { recursive: true });
    assert.ok(deepDir.length > PATH_MAX, "scenario needs a path longer than the display cap");

    const measure = async (childCount: number) => {
      const store = path.join(root, `sessions-bound-${childCount}.json`);
      const runs = Array.from({ length: childCount }, (_unused, i) =>
        makeRun(`bound-${childCount}-${String(i).padStart(2, "0")}`, now),
      );
      for (const run of runs) {
        await createChildSession({
          storePath: store,
          sessionKey: run.childSessionKey,
          requestedCwd: deepDir,
        });
      }
      const { list } = await listFor(store, runs);
      const modelVisible = JSON.stringify({
        sharedCwdGroupTotal: list.sharedCwdGroupTotal,
        sharedCwdGroups: list.sharedCwdGroups,
        active: list.active.map(({ line: _line, ...view }) => view),
        recent: list.recent.map(({ line: _line, ...view }) => view),
        text: list.text,
      });
      return { list, runs, modelVisible };
    };

    const at20 = await measure(20);
    const at50 = await measure(50);
    for (const [childCount, m] of [
      [20, at20],
      [50, at50],
    ] as const) {
      console.log(
        `   ${String(childCount).padStart(2)} children sharing one cwd: ${m.modelVisible.length} B model-visible, ${m.list.sharedCwdGroups.length} directory summary`,
      );
    }

    check("one summary reports the exact group size with a fixed run-id sample", () => {
      assert.equal(at20.list.sharedCwdGroups.length, 1);
      assert.equal(at20.list.sharedCwdGroups[0]?.runCount, 20);
      assert.equal(at20.list.sharedCwdGroups[0]?.runIds.length, 3);
      assert.equal(at50.list.sharedCwdGroups.length, 1);
      assert.equal(at50.list.sharedCwdGroups[0]?.runCount, 50);
      assert.equal(at50.list.sharedCwdGroups[0]?.runIds.length, 3);
    });
    check("only the sampled members carry row-level group references", () => {
      assert.equal(
        at20.list.active.filter((item) => item.sharedCwdGroupId !== undefined).length,
        3,
      );
      assert.equal(
        at50.list.active.filter((item) => item.sharedCwdGroupId !== undefined).length,
        3,
      );
    });
    check(`the reported directory is capped at ${PATH_MAX} characters`, () => {
      const reported = at20.list.sharedCwdGroups[0]?.path ?? "";
      assert.ok(reported.length <= PATH_MAX, `reported path was ${reported.length} characters`);
      assert.ok(reported.startsWith("..."), `expected a truncation marker: ${reported}`);
      assert.ok(reported.endsWith("packages/agent-core"), `lost the path tail: ${reported}`);
      assert.ok(
        !at20.modelVisible.includes(deepDir),
        "the full path reached the model-visible payload",
      );
    });
    check("the text view emits the group once with its true size", () => {
      assert.ok(at20.list.text.includes("[cwd 1] 20 live runs:"));
      assert.equal(at20.list.text.split(at20.list.sharedCwdGroups[0]!.path).length, 2);
    });
    const alphaDir = path.join(deepDir, "openclaw-worktree-alpha");
    const betaDir = path.join(deepDir, "openclaw-worktree-beta");
    await fs.mkdir(alphaDir, { recursive: true });
    await fs.mkdir(betaDir, { recursive: true });
    const siblingStore = path.join(root, "sessions-bound-siblings.json");
    const alphaRuns = ["sib-alpha-a", "sib-alpha-b"].map((suffix) => makeRun(suffix, now));
    const betaRuns = ["sib-beta-a", "sib-beta-b"].map((suffix) => makeRun(suffix, now));
    for (const [runs, dir] of [
      [alphaRuns, alphaDir],
      [betaRuns, betaDir],
    ] as const) {
      for (const run of runs) {
        await createChildSession({
          storePath: siblingStore,
          sessionKey: run.childSessionKey,
          requestedCwd: dir,
        });
      }
    }
    const siblingList = (await listFor(siblingStore, [...alphaRuns, ...betaRuns])).list;
    const alphaAdvisory = groupFor(siblingList, alphaRuns[0]!.runId);
    const betaAdvisory = groupFor(siblingList, betaRuns[0]!.runId);
    console.log(`   sibling alpha reports: ${alphaAdvisory?.path}`);
    console.log(`   sibling beta  reports: ${betaAdvisory?.path}`);
    check("sibling checkouts past the display cap remain distinct groups", () => {
      assert.equal(alphaAdvisory?.runCount, 2);
      assert.equal(betaAdvisory?.runCount, 2);
      assert.notEqual(
        alphaAdvisory?.path,
        betaAdvisory?.path,
        "the display cap collapsed two distinct directories into one label",
      );
    });

    const manyStore = path.join(root, "sessions-bound-many-groups.json");
    const manyRuns: SubagentRunRecord[] = [];
    for (let groupIndex = 0; groupIndex < 25; groupIndex += 1) {
      const dir = path.join(root, `many-group-${String(groupIndex).padStart(2, "0")}`);
      for (let runIndex = 0; runIndex < 2; runIndex += 1) {
        const run = makeRun(`many-${groupIndex}-${runIndex}`, now);
        manyRuns.push(run);
        await createChildSession({
          storePath: manyStore,
          sessionKey: run.childSessionKey,
          requestedCwd: dir,
        });
      }
    }
    const manyList = (await listFor(manyStore, manyRuns)).list;
    check("50 children across 25 shared directories emit only eight summaries", () => {
      assert.equal(manyList.sharedCwdGroupTotal, 25);
      assert.equal(manyList.sharedCwdGroups.length, 8);
      assert.equal(
        manyList.active.filter((item) => item.sharedCwdGroupId !== undefined).length,
        16,
      );
      assert.ok(manyList.text.includes("shared working directories (8/25 shown):"));
    });

    const summarizeMany = async (input: SubagentRunRecord[]) => {
      const list = (await listFor(manyStore, input)).list;
      return JSON.stringify({
        total: list.sharedCwdGroupTotal,
        groups: list.sharedCwdGroups,
        assignments: list.active
          .map((item) => `${item.runId}=${item.sharedCwdGroupId ?? "none"}`)
          .toSorted(),
      });
    };
    const inOrderSummary = await summarizeMany(manyRuns);
    const reversedSummary = await summarizeMany(manyRuns.toReversed());
    const interleavedSummary = await summarizeMany([
      ...manyRuns.filter((_unused, i) => i % 2 === 1),
      ...manyRuns.filter((_unused, i) => i % 2 === 0),
    ]);
    console.log(
      `   reported directories: ${manyList.sharedCwdGroups.map((group) => path.basename(group.path)).join(", ")}`,
    );
    check("permuting equal-timestamp runs leaves the whole report identical", () => {
      assert.equal(reversedSummary, inOrderSummary);
      assert.equal(interleavedSummary, inOrderSummary);
    });
  }

  console.log("── scenario 9: the reader/advisory metadata key contract ──");
  {
    const store = path.join(root, "sessions-key-contract.json");
    const dir = path.join(root, "key-contract-shared");
    await fs.mkdir(dir, { recursive: true });
    const runs = [makeRun("key-contract-a", now), makeRun("key-contract-b", now)];
    for (const run of runs) {
      await createChildSession({
        storePath: store,
        sessionKey: run.childSessionKey,
        requestedCwd: dir,
      });
    }
    const cfg = { session: { store } } as OpenClawConfig;
    const context = buildReadContext(runs, 30);
    const selection = await readSubagentListSessionEntries(cfg, context);
    console.log(
      `   reader selection keys: ${[...selection.keys()].join(", ")} (run ids: ${runs
        .map((run) => run.runId)
        .join(", ")}; session keys: ${runs.map((run) => run.childSessionKey).join(", ")})`,
    );
    const list = buildSubagentList({ context, sessionEntries: selection });
    check("the advisory consumes that selection under the same key", () => {
      assert.equal(list.sharedCwdGroupTotal, 1);
      assert.equal(list.sharedCwdGroups[0]?.runCount, runs.length);
      assert.ok(list.active.every((item) => item.sharedCwdGroupId === 1));
    });
  }

  console.log("── scenario 10: sender-restricted helpers are not an explicit request ──");
  {
    const store = path.join(root, "sessions-restricted.json");
    const requesterRoot = path.join(root, "restricted-root");
    await fs.mkdir(requesterRoot, { recursive: true });
    const restricted = [makeRun("restricted-a", now), makeRun("restricted-b", now)];
    for (const run of restricted) {
      await createChildSession({
        storePath: store,
        sessionKey: run.childSessionKey,
        requestedCwd: requesterRoot,
        senderRestricted: true,
      });
    }
    const cfg = { session: { store } } as OpenClawConfig;
    const restrictedContext = buildReadContext(restricted, 30);
    const restrictedSelection = await readSubagentListSessionEntries(cfg, restrictedContext);
    console.log(
      `   restricted entries persist spawnedCwd=${restrictedSelection.get(restricted[0]!.runId)?.spawnedCwd} inheritedToolPolicySource=${restrictedSelection.get(restricted[0]!.runId)?.inheritedToolPolicySource}`,
    );
    check("the enforced working directory is still on the entry, not cleared", () => {
      for (const run of restricted) {
        assert.equal(restrictedSelection.get(run.runId)?.spawnedCwd, path.resolve(requesterRoot));
        assert.equal(restrictedSelection.get(run.runId)?.sessionRoot, path.resolve(requesterRoot));
      }
    });
    const { list: restrictedList, text: restrictedText } = await listFor(store, restricted);
    check("two restricted helpers in one root produce no advisory", () => {
      assert.equal(restrictedList.sharedCwdGroupTotal, 0);
      assert.deepEqual(restrictedList.sharedCwdGroups, []);
      assert.ok(restrictedList.active.every((item) => item.sharedCwdGroupId === undefined));
      assert.equal(restrictedList.text.includes("shared working directories"), false);
      assert.equal(JSON.stringify(restrictedText).includes("shared working directories"), false);
      assert.equal(JSON.stringify(restrictedText).includes("shared cwd group"), false);
    });

    const controlStore = path.join(root, "sessions-restricted-control.json");
    const control = [makeRun("restricted-control-a", now), makeRun("restricted-control-b", now)];
    for (const run of control) {
      await createChildSession({
        storePath: controlStore,
        sessionKey: run.childSessionKey,
        requestedCwd: requesterRoot,
      });
    }
    const { list: controlList } = await listFor(controlStore, control);
    check("the same directory without the policy marker is still reported", () => {
      assert.equal(controlList.sharedCwdGroupTotal, 1);
      assert.equal(controlList.sharedCwdGroups[0]?.path, expectedSharedCwdPath(requesterRoot));
      assert.equal(controlList.sharedCwdGroups[0]?.runCount, control.length);
    });
  }

  await fs.rm(root, { recursive: true, force: true });

  if (failures > 0) {
    console.log(`\n${failures} runtime assertion(s) FAILED.`);
    process.exit(1);
  }
  console.log("\nAll runtime assertions passed.");
  process.exit(0);
}

await main();

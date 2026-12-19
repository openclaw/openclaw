import { describe, expect, it } from "vitest";
import { readApplyPatchSummary } from "./apply-patch-summary.js";
import { createUncheckedFileChanges, readFileCheckEvidence } from "./unchecked-file-changes.js";

const ran = (toolCallOrdinal: number) => ({
  toolName: "exec",
  command: { exited: true },
  toolCallOrdinal,
});
const wrote = (toolCallOrdinal: number, ...changedPaths: string[]) => ({
  toolName: "apply_patch",
  changedPaths,
  toolCallOrdinal,
});
const background = (toolCallOrdinal: number, sessionId: string) => ({
  toolName: "exec",
  command: { exited: false, sessionIds: [sessionId] },
  toolCallOrdinal,
});
const polled = (toolCallOrdinal: number, sessionId: string) => ({
  toolName: "process",
  command: { exited: true, sessionIds: [sessionId] },
  toolCallOrdinal,
});

describe("readFileCheckEvidence", () => {
  it("reads changed files from file tools and finished commands from shell tools", () => {
    expect(
      readFileCheckEvidence("write", { path: "a.py" }, { details: { changed: true } }),
    ).toEqual({ changedPaths: ["a.py"] });
    expect(
      readFileCheckEvidence(
        "apply_patch",
        { input: "" },
        { details: { summary: { added: ["b.py"], modified: ["a.py"], deleted: ["a.py"] } } },
      ),
    ).toEqual({ changedPaths: ["b.py", "a.py"] });
    expect(
      readFileCheckEvidence("exec", { command: "pytest" }, { details: { exitCode: 1 } }),
    ).toEqual({ command: { exited: true } });
    expect(
      readFileCheckEvidence(
        "exec",
        { command: "pytest" },
        { details: { status: "running", sessionId: "s1" } },
      ),
    ).toEqual({ command: { exited: false, sessionIds: ["s1"] } });
    expect(
      readFileCheckEvidence(
        "process",
        { action: "poll" },
        { details: { exitCode: 0, sessionId: "s1" } },
      ),
    ).toEqual({ command: { exited: true, sessionIds: ["s1"] } });
  });

  it("ignores unchanged writes and Code Mode cells", () => {
    expect(
      readFileCheckEvidence("write", { path: "a.py" }, { details: { changed: false } }),
    ).toEqual({});
    expect(
      readFileCheckEvidence("edit", { path: "a.py" }, { details: { changed: false } }),
    ).toEqual({});
    expect(
      readFileCheckEvidence("exec", { code: "return 1" }, { details: { exitCode: 0 } }),
    ).toEqual({});
  });

  it("reads apply_patch changes through the shared patch summary decoder", () => {
    const result = {
      details: { summary: { added: ["b.py", 7], modified: ["a.py", ""], deleted: [] } },
    };
    const summary = readApplyPatchSummary(result);

    expect(readFileCheckEvidence("apply_patch", { input: "" }, result)).toEqual({
      changedPaths: [...(summary?.added ?? []), ...(summary?.modified ?? [])],
    });
    expect(readFileCheckEvidence("apply_patch", { input: "" }, { details: {} })).toEqual({});
  });
});

describe("createUncheckedFileChanges", () => {
  it("counts background exits reported by process list from each session's start", () => {
    const listed = (...sessions: Record<string, unknown>[]) =>
      readFileCheckEvidence("process", { action: "list" }, { details: { sessions } });
    expect(
      listed(
        { sessionId: "s1", status: "completed", exitCode: 0 },
        { sessionId: "s2", status: "running" },
      ),
    ).toEqual({ command: { exited: true, sessionIds: ["s1"] } });

    const stale = createUncheckedFileChanges();
    stale.observe(background(0, "s1"));
    stale.observe(wrote(1, "a.py"));
    stale.observe({
      toolName: "process",
      toolCallOrdinal: 2,
      ...listed({ sessionId: "s1", exitCode: 0 }),
    });
    expect(stale.takeNotice()).toContain("(a.py)");

    const fresh = createUncheckedFileChanges();
    fresh.observe(ran(0));
    fresh.observe(wrote(1, "a.py"));
    fresh.observe(background(2, "s2"));
    fresh.observe({
      toolName: "process",
      toolCallOrdinal: 3,
      ...listed({ sessionId: "unknown", exitCode: 0 }, { sessionId: "s2", exitCode: 0 }),
    });
    expect(fresh.takeNotice()).toBeUndefined();
  });

  it("reports files changed after the last command once", () => {
    const changes = createUncheckedFileChanges();
    changes.observe(wrote(0, "a.py"));
    changes.observe(ran(1));
    changes.observe(wrote(2, "a.py", "b.py"));

    expect(changes.takeNotice()).toBe(
      "Runtime notice: 2 files changed after your last command ran (a.py, b.py). Re-run the relevant check, or say these changes are untested. Reply with the corrected final answer.",
    );
    changes.observe(wrote(3, "c.py"));
    expect(changes.takeNotice()).toBeUndefined();
  });

  it("stays silent when a command ran after the last change", () => {
    const changes = createUncheckedFileChanges();
    changes.observe(ran(0));
    changes.observe(wrote(1, "a.py"));
    changes.observe(ran(2));

    expect(changes.takeNotice()).toBeUndefined();
  });

  it("stays silent when the run never ran a command", () => {
    const changes = createUncheckedFileChanges();
    changes.observe(wrote(0, "notes.md"));

    expect(changes.takeNotice()).toBeUndefined();
  });

  it("orders by call start, so a command started before a change does not clear it", () => {
    const changes = createUncheckedFileChanges();
    changes.observe(ran(0));
    changes.observe(wrote(2, "a.py"));
    changes.observe(ran(1));

    expect(changes.takeNotice()).toContain("(a.py)");
  });

  it("orders a background command by its start, not by when it was polled", () => {
    const stale = createUncheckedFileChanges();
    stale.observe(background(0, "tests"));
    stale.observe(wrote(1, "a.py"));
    stale.observe(polled(2, "tests"));
    stale.observe(polled(3, "tests"));
    expect(stale.takeNotice()).toContain("(a.py)");

    const fresh = createUncheckedFileChanges();
    fresh.observe(wrote(0, "a.py"));
    fresh.observe(background(1, "tests"));
    fresh.observe(polled(2, "tests"));
    expect(fresh.takeNotice()).toBeUndefined();
  });

  it("does not count a poll of a command it never saw start", () => {
    const changes = createUncheckedFileChanges();
    changes.observe(ran(0));
    changes.observe(wrote(1, "a.py"));
    changes.observe(polled(2, "unknown"));

    expect(changes.takeNotice()).toContain("(a.py)");
  });

  it("does not credit a command that started before a concurrent change settled", () => {
    const changes = createUncheckedFileChanges();
    changes.observe(ran(0), 1);
    changes.observe(wrote(1, "a.py"), 3);
    changes.observe(ran(2), 3);
    expect(changes.takeNotice()).toContain("(a.py)");

    const after = createUncheckedFileChanges();
    after.observe(wrote(0, "a.py"), 1);
    after.observe(ran(1), 2);
    expect(after.takeNotice()).toBeUndefined();
  });

  it("lists at most five files", () => {
    const changes = createUncheckedFileChanges();
    changes.observe(ran(0));
    changes.observe(wrote(1, "1", "2", "3", "4", "5", "6", "7"));

    expect(changes.takeNotice()).toContain(
      "7 files changed after your last command ran (1, 2, 3, 4, 5, and 2 more)",
    );
  });
});

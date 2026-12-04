import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { explainShellCommand } from "./command-explainer/extract.js";
import {
  declaredWorkdirReadings,
  guardStepWorkdirReadings,
  rawNamesRelativeSqlite3Target,
  workdirReadingsKey,
  type WorkdirReading,
} from "./exec-control-command-guard-workdir.js";

// The unit suite of the workdir module. It pins the reading a guarded step runs under, so the
// branch- and scope-semantics of the module are visible without going through the guard:
//
// - the scope's entry reading is always retained;
// - a chain of literal `cd`s is resolved link by link, so the last one decides it;
// - a reachable branch (an `or` successor, or a later `cd` in a conditional line) is added,
//   never overwritten;
// - a `cd` moves its own scope only, and `eval` shares the caller's scope;
// - anything unprovable reads as `unknown`.

const tempRoot = fs.mkdtempSync(
  path.join(fs.realpathSync.native(process.env.TMPDIR ?? "/tmp"), "guard-workdir-"),
);
const workdir = path.join(tempRoot, "t");
const stateDir = path.join(workdir, "state");
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(path.join(workdir, "elsewhere"), { recursive: true });

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/** The readings of the guarded step (the last one in source order), as readable labels. */
async function readingsOf(command: string): Promise<string> {
  const explanation = await explainShellCommand(command);
  const steps = [...(explanation?.topLevelCommands ?? []), ...(explanation?.nestedCommands ?? [])]
    .map((step, index) => ({ step, index }))
    .toSorted((left, right) => left.step.span.startIndex - right.step.span.startIndex)
    .map((entry) => entry.step);
  const byStep: readonly WorkdirReading[][] = guardStepWorkdirReadings(
    steps,
    declaredWorkdirReadings({ workdir }),
    explanation?.operators ?? [],
    explanation?.shapes ?? [],
    command,
  );
  const last = steps.at(-1);
  const index = last ? steps.lastIndexOf(last) : -1;
  const readings = index >= 0 ? (byStep[index] ?? []) : [];
  return readings
    .map((reading) => (reading.kind === "known" ? reading.dir.replace(workdir, "<WORKDIR>") : "?"))
    .join(",");
}

describe("exec control command guard workdir readings", () => {
  it("keeps the declared workdir while no cd runs", async () => {
    await expect(readingsOf("sqlite3 state/openclaw.sqlite .tables")).resolves.toBe("<WORKDIR>");
    await expect(readingsOf("echo hi")).resolves.toBe("<WORKDIR>");
  });

  it("resolves a literal cd chain link by link, so the last cd decides it", async () => {
    await expect(readingsOf("cd state && sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,<WORKDIR>/state",
    );
    await expect(readingsOf("cd state && cd /tmp && sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,/tmp",
    );
    await expect(readingsOf("cd state; cd /tmp; sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,/tmp",
    );
    await expect(readingsOf("cd /tmp && sqlite3 x.sqlite .tables")).resolves.toBe("<WORKDIR>,/tmp");
  });

  it("adds a reachable branch instead of overwriting it", async () => {
    // The then-branch reaches the state tree, the else-branch does not have to be reachable for
    // the tree to be part of the answer.
    await expect(
      readingsOf("if true; then cd state; else cd /tmp; fi; sqlite3 x.sqlite .tables"),
    ).resolves.toBe("<WORKDIR>,<WORKDIR>/state,/tmp");
    await expect(
      readingsOf("if foo; then cd /tmp; elif bar; then cd state; fi; sqlite3 x.sqlite .tables"),
    ).resolves.toBe("<WORKDIR>,/tmp,<WORKDIR>/state");
    await expect(readingsOf("cd state || cd /tmp; sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,<WORKDIR>/state,/tmp",
    );
    // A single cd in a branch keeps the plain chain behaviour.
    await expect(readingsOf("if foo; then cd /tmp; fi; sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,/tmp",
    );
    await expect(readingsOf("if true; then cd state; fi; sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,<WORKDIR>/state",
    );
  });

  it("moves the caller's scope only for eval, not for sh -c", async () => {
    await expect(readingsOf("eval 'cd state'; sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,<WORKDIR>/state",
    );
    await expect(readingsOf("sh -c 'cd state'; sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>",
    );
  });

  it("moves one shell scope, not the surrounding line", async () => {
    // A subshell's cd never shifts the outer line, while a started scope inherits its reading.
    await expect(readingsOf("(cd state); sqlite3 x.sqlite .tables")).resolves.toBe("<WORKDIR>");
    await expect(readingsOf("( cd state && sqlite3 x.sqlite .tables )")).resolves.toBe(
      "<WORKDIR>,<WORKDIR>/state",
    );
    await expect(readingsOf("sh -c 'cd /tmp'; sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>",
    );
    await expect(readingsOf("cd state; (sqlite3 x.sqlite .tables)")).resolves.toBe(
      "<WORKDIR>,<WORKDIR>/state",
    );
  });

  it("reads a ) inside a comment as text, not as a scope end", async () => {
    await expect(
      readingsOf("cd state; (echo hi # )\ncd /tmp); sqlite3 x.sqlite .tables"),
    ).resolves.toBe("<WORKDIR>,<WORKDIR>/state");
  });

  it("keeps a cd that is not guaranteed to run unknown", async () => {
    await expect(readingsOf("foo && cd state && sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,?",
    );
    await expect(readingsOf("foo || cd state && sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,?",
    );
    await expect(readingsOf("time cd state && sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,?",
    );
    await expect(readingsOf("cd $DIR && sqlite3 x.sqlite .tables")).resolves.toBe("<WORKDIR>,?");
  });

  it("reads quoting as the shell does", async () => {
    // A quoted target is literal: `$'…'` is bash's ANSI-C quoting, `"state "` names the
    // directory with the trailing space, and an unquoted glob is not a name.
    await expect(readingsOf("cd $'/tmp' && sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,/tmp",
    );
    await expect(readingsOf('cd "state " && sqlite3 x.sqlite .tables')).resolves.toBe(
      "<WORKDIR>,<WORKDIR>/state ",
    );
    await expect(readingsOf("cd 'offline[1]' && sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,<WORKDIR>/offline[1]",
    );
    await expect(readingsOf("cd offline[1] && sqlite3 x.sqlite .tables")).resolves.toBe(
      "<WORKDIR>,?",
    );
  });

  it("keys readings by directory and by the unknown marker", () => {
    expect(workdirReadingsKey([{ kind: "known", dir: "/a" }])).toBe("k:/a");
    expect(workdirReadingsKey([{ kind: "known", dir: "/a" }, { kind: "unknown" }])).toBe("k:/a|?");
  });

  it("finds a cd beside a relative database operand in unparseable text", () => {
    expect(rawNamesRelativeSqlite3Target("cd state && sqlite3 openclaw.sqlite .tables")).toBe(true);
    expect(rawNamesRelativeSqlite3Target("cd state && sqlite3 -readonly x.sqlite .tables")).toBe(
      true,
    );
    expect(rawNamesRelativeSqlite3Target("cd state && sqlite3 /abs/openclaw.sqlite .tables")).toBe(
      false,
    );
    expect(rawNamesRelativeSqlite3Target("sqlite3 x.sqlite .tables")).toBe(false);
    // A quoted report that no shell carrier holds is data, not a chain.
    expect(rawNamesRelativeSqlite3Target("printf '%s' 'cd state; sqlite3 x.sqlite'")).toBe(false);
    // A shell carrier's payload is executed, so its chain counts.
    expect(rawNamesRelativeSqlite3Target("sh -c 'cd state && sqlite3 x.sqlite .tables'")).toBe(
      true,
    );
  });

  it("uses the state directory of the fixture for the readings it reports", () => {
    expect(stateDir.endsWith(path.join("t", "state"))).toBe(true);
  });
});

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
// - a chain of literal `cd`s is resolved link by link, so the last one decides it — inside a
//   branch or body just as on the top level;
// - a reachable branch (an `or` successor, or a later `cd` in a conditional line) is added,
//   never overwritten;
// - a `cd` moves its own scope only, and `eval` shares the caller's scope — a payload whose
//   change cannot be handed back reads unknown instead of allowed;
// - anything unprovable reads as `unknown`.

const tempRoot = fs.mkdtempSync(
  path.join(fs.realpathSync.native(process.env.TMPDIR ?? "/tmp"), "guard-workdir-"),
);
const workdir = path.join(tempRoot, "t");
const stateDir = path.join(workdir, "state");
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(path.join(workdir, "other"), { recursive: true });

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/** The readings of the guarded step (the last one in source order), as readable labels. */
async function readingsOf(command: string): Promise<Set<string>> {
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
    (explanation?.risks ?? [])
      .filter((risk) => risk.kind === "function-definition")
      .map((risk) => (risk as { name: string }).name),
  );
  const last = steps.at(-1);
  const readings = last ? (byStep[steps.lastIndexOf(last)] ?? []) : [];
  return new Set(
    readings.map((reading) =>
      reading.kind === "known"
        ? reading.dir.replace(workdir, "<WORKDIR>").replace(tempRoot, "<PARENT>")
        : "?",
    ),
  );
}

describe("exec control command guard workdir readings", () => {
  it("keeps the declared workdir while no cd runs", async () => {
    expect(await readingsOf("sqlite3 state/openclaw.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>"]),
    );
    expect(await readingsOf("echo hi")).toEqual(new Set(["<WORKDIR>"]));
  });

  it("resolves a literal cd chain link by link, so the last cd decides it", async () => {
    expect(await readingsOf("cd state && sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "<WORKDIR>/state"]),
    );
    expect(await readingsOf("cd state && cd /tmp && sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "/tmp"]),
    );
    expect(await readingsOf("cd state; cd /tmp; sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "/tmp"]),
    );
    expect(await readingsOf("cd /tmp && sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "/tmp"]),
    );
  });

  it("adds a reachable branch instead of overwriting it", async () => {
    // The then-branch reaches the state tree; the else-branch does not have to be reachable for
    // the tree to be part of the answer.
    expect(
      await readingsOf("if true; then cd state; else cd /tmp; fi; sqlite3 x.sqlite .tables"),
    ).toEqual(new Set(["<WORKDIR>", "<WORKDIR>/state", "/tmp"]));
    expect(
      await readingsOf(
        "if foo; then cd /tmp; elif bar; then cd state; fi; sqlite3 x.sqlite .tables",
      ),
    ).toEqual(new Set(["<WORKDIR>", "<WORKDIR>/state", "/tmp", "/tmp/state"]));
    expect(await readingsOf("cd state || cd /tmp; sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "<WORKDIR>/state", "/tmp"]),
    );
    // A single cd in a branch keeps the plain chain behaviour.
    expect(await readingsOf("if foo; then cd /tmp; fi; sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "/tmp"]),
    );
    expect(await readingsOf("if true; then cd state; fi; sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "<WORKDIR>/state"]),
    );
  });

  it("resolves a follow-up cd inside a branch link by link", async () => {
    const branchChain = new Set([
      "<WORKDIR>",
      "<WORKDIR>/other",
      "<WORKDIR>/state",
      "<PARENT>/state",
    ]);
    expect(
      await readingsOf("if true; then cd other; cd ../state; fi; sqlite3 openclaw.sqlite .tables"),
    ).toEqual(branchChain);
    expect(
      await readingsOf(
        "for i in 1; do cd other; cd ../state; done; sqlite3 openclaw.sqlite .tables",
      ),
    ).toEqual(branchChain);
    expect(
      await readingsOf(
        "if true; then cd other && cd ../state; fi; sqlite3 openclaw.sqlite .tables",
      ),
    ).toEqual(branchChain);
  });

  it("moves the caller's scope only for eval, not for sh -c", async () => {
    expect(await readingsOf("eval 'cd state'; sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "<WORKDIR>/state"]),
    );
    expect(await readingsOf("sh -c 'cd state'; sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>"]),
    );
  });

  it("keeps an eval payload that changes the caller unknown", async () => {
    // The payload walk reads a composed payload as its own line, so the change cannot be handed
    // back here — it must not read as allowed.
    expect(await readingsOf("eval 'cd state && true'; sqlite3 openclaw.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "?"]),
    );
    expect(
      await readingsOf("eval 'cd other; cd ../state'; sqlite3 openclaw.sqlite .tables"),
    ).toEqual(new Set(["<WORKDIR>", "?"]));
    // A `cd` inside a subshell of the payload stays in that child scope.
    expect(await readingsOf("eval '(cd state)'; sqlite3 openclaw.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>"]),
    );
    // A `cd` inside a `#` comment is not a command at all.
    expect(await readingsOf('eval "true; # cd state"; sqlite3 offline.sqlite .tables')).toEqual(
      new Set(["<WORKDIR>"]),
    );
  });

  it("reads a cd inside a quoted data run of an eval payload as data", async () => {
    // A quoted run that no shell carrier holds is a report, not a command.
    expect(
      await readingsOf(`eval "printf '%s' 'true; cd state'"; sqlite3 offline.sqlite .tables`),
    ).toEqual(new Set(["<WORKDIR>"]));
    // A `cd` inside a carrier's quoted payload is executed in the calling shell, so it still
    // reads unknown (`eval 'a; cd state'`).
    expect(await readingsOf(`eval "x; eval 'a; cd state'"; sqlite3 x.sqlite .tables`)).toEqual(
      new Set(["<WORKDIR>", "?"]),
    );
  });

  it("cannot pin a cd inside a called function body", async () => {
    // A body runs in the caller's shell once the function is called, so its reading is unknown;
    // a body that is never called stays out of the answer.
    expect(await readingsOf("f() { cd state; }; f; sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "?"]),
    );
    expect(await readingsOf("f() { cd state; }; sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>"]),
    );
  });

  it("moves one shell scope, not the surrounding line", async () => {
    // A subshell's cd never shifts the outer line, while a started scope inherits its reading.
    expect(await readingsOf("(cd state); sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>"]),
    );
    expect(await readingsOf("( cd state && sqlite3 x.sqlite .tables )")).toEqual(
      new Set(["<WORKDIR>", "<WORKDIR>/state"]),
    );
    expect(await readingsOf("sh -c 'cd /tmp'; sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>"]),
    );
    expect(await readingsOf("cd state; (sqlite3 x.sqlite .tables)")).toEqual(
      new Set(["<WORKDIR>", "<WORKDIR>/state"]),
    );
  });

  it("reads a ) inside a comment as text, not as a scope end", async () => {
    expect(await readingsOf("cd state; (echo hi # )\ncd /tmp); sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "<WORKDIR>/state"]),
    );
  });

  it("closes a $'…' run at its unescaped quote", async () => {
    // `$'a\''` is the two-character name `a'`; the escaped quote does not end the run, so the
    // subshell ends where it looks like it does and its cd stays inside it.
    expect(await readingsOf("(echo $'a\\''; cd state); sqlite3 openclaw.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>"]),
    );
  });

  it("keeps a cd that is not guaranteed to run unknown", async () => {
    expect(await readingsOf("foo && cd state && sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "?"]),
    );
    expect(await readingsOf("foo || cd state && sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "?"]),
    );
    expect(await readingsOf("time cd state && sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "?"]),
    );
    expect(await readingsOf("cd $DIR && sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "?"]),
    );
  });

  it("reads quoting as the shell does", async () => {
    // A quoted target is literal: `$'…'` is bash's ANSI-C quoting, `"state "` names the
    // directory with the trailing space, and an unquoted glob is not a name.
    expect(await readingsOf("cd $'/tmp' && sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "/tmp"]),
    );
    expect(await readingsOf('cd "state " && sqlite3 x.sqlite .tables')).toEqual(
      new Set(["<WORKDIR>", "<WORKDIR>/state "]),
    );
    expect(await readingsOf("cd 'offline[1]' && sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "<WORKDIR>/offline[1]"]),
    );
    expect(await readingsOf("cd offline[1] && sqlite3 x.sqlite .tables")).toEqual(
      new Set(["<WORKDIR>", "?"]),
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

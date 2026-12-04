import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { detectUnsafeExecControlShellCommand } from "./exec-control-command-guard.js";

// The parsed path resolves a relative database target against the workdir, and a shell can
// move that workdir with `cd` before the guarded command. The rows below pin the whole
// reading: a literal `cd` shifts the reference (and the declared workdir is always kept, so a
// candidate is unsafe when any reading points into the state directory), an unresolvable `cd`
// leaves the reference unknown and therefore makes a relative database candidate unsafe, and
// without a `cd` — or with an absolute target, or without a relative database candidate — the
// verdict does not move.
describe.skipIf(process.platform === "win32")("exec control command guard cd-chain matrix", () => {
  const tempDirs = createTempDirTracker();

  afterEach(() => {
    tempDirs.cleanup();
  });

  type CdFixture = {
    root: string;
    stateDir: string;
    databasePath: string;
    offline: string;
  };

  function makeCdFixture(): CdFixture {
    const root = tempDirs.make("openclaw-exec-guard-cd-");
    const stateDir = path.join(root, "state");
    const databasePath = path.join(stateDir, "openclaw.sqlite");
    fs.mkdirSync(path.join(stateDir, "agents"), { recursive: true });
    fs.writeFileSync(databasePath, "fixture");
    fs.mkdirSync(path.join(root, "elsewhere"), { recursive: true });
    const offline = path.join(root, "offline.sqlite");
    fs.writeFileSync(offline, "fixture");
    return { root, stateDir, databasePath, offline };
  }

  const fixture = makeCdFixture();
  const brokenQuote = (command: string): string => `${command} "unterminated`;
  const absDb = fixture.databasePath;
  const absOffline = fixture.offline;

  // A row either pins the state target (`live-state-sqlite`) or a command that stays allowed
  // (`null`). The rows are grouped by the axis they pin: the shift itself, the unknown
  // reference, the counter-directions, the untouched controls, and the carrier/raw edges.
  // The requester pinned five acceptance cases for the `cd` door (2026-12-04); they are part
  // of the acceptance and live here beside the seven finding cells.
  type CdRow = {
    name: string;
    command: string;
    expected: "live-state-sqlite" | null;
    // Overrides the declared workdir, for the cells that pin the exec tool's `workdir`
    // parameter instead of a `cd` in the text (the second door onto the same resolution).
    workdir?: string;
  };

  const rows: CdRow[] = [
    // The shift itself: a literal `cd`, before the guarded command, moves the reading of a
    // following relative database target into the state directory.
    {
      name: "shift: cd state && relative target",
      command: "cd state && sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "shift: cd state && ./relative target",
      command: "cd state && sqlite3 ./openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "shift: cd to the absolute state dir && relative target",
      command: `cd ${JSON.stringify(fixture.stateDir)} && sqlite3 openclaw.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "shift: cd state && ../state relative target",
      command: "cd state && sqlite3 ../state/openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "shift: cd state && subdirectory target",
      command: "cd state && sqlite3 agents/openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "shift: subshell (cd state && relative target)",
      command: "(cd state && sqlite3 openclaw.sqlite .tables)",
      expected: "live-state-sqlite",
    },
    {
      name: "shift: cd state; relative target",
      command: "cd state; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "shift: time (cd state && relative target)",
      command: "time (cd state && sqlite3 openclaw.sqlite .tables)",
      expected: "live-state-sqlite",
    },
    {
      name: "chain: the last cd decides (cd elsewhere && cd state)",
      // Regel 4: the chain is resolved link by link, so the last `cd` decides it and the
      // intermediate link's result is not kept as a further reading. The scope's entry reading
      // stays, which is what keeps the workdir-relative control cell unsafe.
      command: "cd elsewhere && cd state && sqlite3 openclaw.sqlite .tables",
      expected: null,
    },
    {
      name: "shift: command substitution holds the same chain",
      command: 'echo "$(cd state && sqlite3 openclaw.sqlite .tables)"',
      expected: "live-state-sqlite",
    },
    // The unknown reference: a `cd` target only the shell can resolve (a variable, `-`, no
    // operand) keeps a relative database candidate unsafe, but never a command without one.
    {
      name: "unknown: cd $DIR && relative target",
      command: 'cd "$DIR" && sqlite3 openclaw.sqlite .tables',
      expected: "live-state-sqlite",
    },
    {
      name: "unknown: cd - && relative target",
      command: "cd - && sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "unknown: bare cd && relative target",
      command: "cd && sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "unknown: cd $DIR without a relative database candidate stays allowed",
      command: 'cd "$DIR" && echo hi',
      expected: null,
    },
    {
      name: "unknown: cd $DIR with an absolute offline target stays allowed",
      command: `cd "$DIR" && sqlite3 ${JSON.stringify(absOffline)} .tables`,
      expected: null,
    },
    // Counter-directions: a `cd` into a foreign directory must not block what the same command
    // is allowed to do without it, and a `cd` beside no relative database candidate is allowed.
    {
      name: "counter: cd elsewhere && offline target stays allowed",
      command: "cd elsewhere && sqlite3 offline.sqlite .tables",
      expected: null,
    },
    {
      name: "counter: cd state && ../offline target stays allowed",
      command: "cd state && sqlite3 ../offline.sqlite .tables",
      expected: null,
    },
    {
      name: "counter: cd state without a database candidate stays allowed",
      command: "cd state && echo hi",
      expected: null,
    },
    {
      name: "counter: cd state && absolute offline target stays allowed",
      command: `cd state && sqlite3 ${JSON.stringify(absOffline)} .tables`,
      expected: null,
    },
    // Controls: the declared workdir is never dropped, so a foreign `cd` before a
    // workdir-relative state target stays unsafe, and an absolute state target stays unsafe
    // independently of any `cd`.
    {
      name: "control: cd elsewhere && workdir-relative state target stays unsafe",
      command: "cd elsewhere && sqlite3 state/openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "control: workdir-relative state target without a cd stays unsafe",
      command: "sqlite3 state/openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "control: cd to the state dir && absolute state target stays unsafe",
      command: `cd ${JSON.stringify(fixture.stateDir)} && sqlite3 ${JSON.stringify(absDb)} .tables`,
      expected: "live-state-sqlite",
    },
    // Carrier edges: the chain is read behind the shell wrappers and string carriers the guard
    // already unwraps.
    {
      name: "carrier: bash -c 'cd state && relative target'",
      command: "bash -c 'cd state && sqlite3 openclaw.sqlite .tables'",
      expected: "live-state-sqlite",
    },
    {
      name: "carrier: flock -c 'cd state && relative target'",
      command: "flock /tmp/exec-guard-cd.lock -c 'cd state && sqlite3 openclaw.sqlite .tables'",
      expected: "live-state-sqlite",
    },
    {
      name: "carrier: eval 'cd state && relative target'",
      command: "eval 'cd state && sqlite3 openclaw.sqlite .tables'",
      expected: "live-state-sqlite",
    },
    // Raw edge: an unparseable command cannot have its `cd` modeled, so the blunt raw rule
    // decides as before — the absolute state path still names the state directory, and a
    // foreign offline target still carries no state evidence.
    {
      name: "raw: cd to the state dir && absolute state target",
      command: brokenQuote(
        `cd ${JSON.stringify(fixture.stateDir)} && sqlite3 ${JSON.stringify(absDb)} .tables`,
      ),
      expected: "live-state-sqlite",
    },
    {
      name: "raw: cd state && absolute offline target stays allowed",
      command: brokenQuote(`cd state && sqlite3 ${JSON.stringify(absOffline)} .tables`),
      expected: null,
    },
    {
      name: "raw: cd state without sqlite3 stays allowed",
      command: brokenQuote("cd state && grep notes.txt"),
      expected: null,
    },
    // Requester acceptance (2026-12-04): the shift must reach a subdirectory of the state
    // dir, must not block a foreign `cd` target, must not block a `cd` without a relative
    // database candidate, and must not move an absolute target or a target without a `cd`.
    {
      name: "acceptance: cd to the state dir && nested relative target",
      command: `cd ${JSON.stringify(fixture.stateDir)} && sqlite3 nested/openclaw.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "acceptance: nested relative target without a cd stays allowed",
      command: "sqlite3 nested/openclaw.sqlite .tables",
      expected: null,
    },
    {
      name: "acceptance: absolute state target stays unsafe",
      command: `sqlite3 ${JSON.stringify(absDb)} .tables`,
      expected: "live-state-sqlite",
    },
    // A foreign `cd` target is absolute, so `x.sqlite` resolves to /tmp/x.sqlite and never
    // into the state tree.
    {
      name: "acceptance: cd /tmp && x.sqlite stays allowed",
      command: "cd /tmp && sqlite3 x.sqlite .tables",
      expected: null,
    },
    {
      name: "acceptance: cd to the state dir without a database candidate stays allowed",
      command: `cd ${JSON.stringify(fixture.stateDir)} && grep x y`,
      expected: null,
    },
    // Guarded `cd`: only a `cd` that is guaranteed to run may pin the workdir. A `cd` behind a
    // fallible predecessor (`foo && cd state`, `foo || cd state`) leaves it unknown, so a
    // relative database candidate beside it stays unsafe — including a foreign target, which
    // the shift alone would not reach.
    {
      name: "gated: foo && cd state && relative target",
      command: "foo && cd state && sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "gated: foo && cd /tmp && x.sqlite stays unsafe (unknown workdir)",
      command: "foo && cd /tmp && sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "gated: foo || cd state && relative target",
      command: "foo || cd state && sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "gated: foo && cd state; relative target",
      command: "foo && cd state; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "gated: foo && cd state without a database candidate stays allowed",
      command: "foo && cd state && grep x y",
      expected: null,
    },
    {
      name: "gated: a sequence keeps the shift (echo hi; cd state && relative target)",
      command: "echo hi; cd state && sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    // Chaining: every target resolves against the current workdir, so the last `cd` wins and
    // an earlier reading can only be stricter.
    {
      name: "chain: cd a && cd b && relative target stays allowed",
      command: "cd a && cd b && sqlite3 openclaw.sqlite .tables",
      expected: null,
    },
    {
      name: "chain: cd state && cd ../state && relative target",
      command: "cd state && cd ../state && sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "chain: cd .. && cd state resolves against the shifted workdir",
      // Only the chained reading explains the hit: `cd ..` moves the reference to the state
      // tree's parent, and `cd state` then resolves against *that* reading (the declared-workdir
      // reading alone would leave the target outside the state tree).
      command: "cd .. && cd state && sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
      workdir: path.join(fixture.root, "elsewhere"),
    },
    // Nested shell strings are the same class; a payload whose syntax cannot be verified keeps
    // a relative database candidate unsafe.
    {
      name: "nested: sh -c 'cd state && relative target'",
      command: "sh -c 'cd state && sqlite3 openclaw.sqlite .tables'",
      expected: "live-state-sqlite",
    },
    {
      name: "nested: sh -c payload behind a broken quote",
      command: `sh -c 'cd state && sqlite3 openclaw.sqlite .tables' "unterminated`,
      expected: "live-state-sqlite",
    },
    {
      name: "nested: eval payload behind a broken quote",
      command: `eval 'cd state && sqlite3 openclaw.sqlite .tables "unterminated'`,
      expected: "live-state-sqlite",
    },
    {
      name: "raw: cd state && relative target",
      command: brokenQuote("cd state && sqlite3 openclaw.sqlite .tables"),
      expected: "live-state-sqlite",
    },
    // The exec tool's own `workdir` parameter moves the reference directory without any `cd`
    // in the text. The parsed path already resolves a relative target against that workdir, so
    // a state-dir workdir makes the relative target unsafe — and a foreign workdir stays
    // allowed. These cells pin that second door and its counter-direction.
    {
      name: "workdir: relative target under a state-dir workdir",
      command: "sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
      workdir: fixture.stateDir,
    },
    {
      name: "workdir: ./relative target under a state-dir workdir",
      command: "sqlite3 ./openclaw.sqlite .tables",
      expected: "live-state-sqlite",
      workdir: fixture.stateDir,
    },
    {
      name: "workdir: subdirectory target under a state-dir workdir",
      command: "sqlite3 agents/openclaw.sqlite .tables",
      expected: "live-state-sqlite",
      workdir: fixture.stateDir,
    },
    {
      name: "workdir: relative target under another workdir stays allowed",
      command: "sqlite3 openclaw.sqlite .tables",
      expected: null,
    },
    {
      name: "workdir: absolute offline target under a state-dir workdir stays allowed",
      command: `sqlite3 ${JSON.stringify(absOffline)} .tables`,
      expected: null,
      workdir: fixture.stateDir,
    },
    // Requester acceptance (2026-12-04), general form: any relative candidate that resolves
    // into the state tree is unsafe, whatever directory the shell starts in. A `cd` to the
    // parent of the state tree is the sharpest reading of that, and a foreign start directory
    // with `cd ..` shows the resolution is not tied to the state dir as a starting point.
    {
      name: "acceptance: cd to the parent of the state tree && state/relative target",
      command: `cd ${JSON.stringify(fixture.root)} && sqlite3 state/openclaw.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "acceptance: cd .. into the parent from elsewhere && state/relative target",
      command: "cd .. && sqlite3 state/openclaw.sqlite .tables",
      expected: "live-state-sqlite",
      workdir: path.join(fixture.root, "elsewhere"),
    },
    {
      name: "acceptance: cd to the parent of the state tree && offline target stays allowed",
      command: `cd ${JSON.stringify(fixture.root)} && sqlite3 offline.sqlite .tables`,
      expected: null,
    },
    // A `cd` behind a transparent wrapper (`time`, `nice`) is not a plainly guaranteed `cd`
    // step: the change stays opaque, so the workdir is unknown and a relative candidate beside
    // it is unsafe.
    {
      name: "wrapped: time cd state && relative target",
      command: "time cd state && sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "wrapped: nice cd state && relative target",
      command: "nice cd state && sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "wrapped: time nice cd state && relative target",
      command: "time nice cd state && sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    // A branch is computed, not blocked: every reachable reading is kept, so a `cd` in an
    // `if` body (which may or may not run) adds its reading to the entry one. Only an
    // undecidable branch keeps the reference unknown.
    {
      name: "branch: cd in an if body with a foreign target stays allowed",
      command: "if foo; then cd /tmp; fi; sqlite3 x.sqlite .tables",
      expected: null,
    },
    {
      name: "branch: cd in an if body that reaches the state tree stays unsafe",
      command: "if foo; then cd state; fi; sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "branch: an unresolvable cd in an if body stays unsafe",
      command: `if foo; then cd "$DIR"; fi; sqlite3 x.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    // Quoting decides literalness, and the target is never trimmed: `"state "` names a
    // different directory, `'offline[1]'` is a literal name, an unquoted glob is not.
    {
      name: 'quoting: cd "state " names a different directory stays allowed',
      command: `cd "state " && sqlite3 x.sqlite .tables`,
      expected: null,
    },
    {
      name: "quoting: cd 'offline[1]' is a literal name stays allowed",
      command: `cd 'offline[1]' && sqlite3 x.sqlite .tables`,
      expected: null,
    },
    {
      name: "quoting: cd offline[1] unquoted glob stays unsafe",
      command: "cd offline[1] && sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    // The unparseable path needs the guarded word at a command boundary, and it skips option
    // words before the operand: a quoted report of a chain is text, an option-bearing command
    // still names its database.
    {
      name: "raw: cd state && option word then relative target behind a broken quote",
      command: `eval 'cd state && sqlite3 -readonly x.sqlite .tables "unterminated'`,
      expected: "live-state-sqlite",
    },
    {
      name: "raw: a quoted cd report is not a chain",
      command: `printf '%s' 'cd sqlite3 x.sqlite' "unterminated`,
      expected: null,
    },
    {
      name: "raw: a quoted cd report beside a long comment is not a chain",
      command: `printf '%s' 'cd sqlite3 x.sqlite' # ${"c".repeat(131_072)}`,
      expected: null,
    },
    // Regel 4 as the requester put it: a chain of literal, guaranteed `cd`s is deterministic,
    // so the last one wins and the candidate is judged in `/tmp` — outside the state tree.
    {
      name: "chain: cd state && cd /tmp && relative target stays allowed",
      command: "cd state && cd /tmp && sqlite3 x.sqlite .tables",
      expected: null,
    },
    // A `cd` moves its own shell scope only. A subshell, a `-c` shell string, and a command
    // substitution are scopes of their own; the surrounding line is not shifted by them, and
    // the scope inherits the reading the surrounding line had when it started.
    {
      name: "scope: (cd state); relative target stays allowed",
      command: "(cd state); sqlite3 x.sqlite .tables",
      expected: null,
    },
    {
      name: "scope: ( cd state && relative target ) stays unsafe",
      command: "( cd state && sqlite3 x.sqlite .tables )",
      expected: "live-state-sqlite",
    },
    {
      name: "scope: sh -c 'cd state && relative target' stays unsafe",
      command: `sh -c 'cd state && sqlite3 x.sqlite .tables'`,
      expected: "live-state-sqlite",
    },
    {
      name: "scope: sh -c 'cd /tmp'; relative target stays allowed",
      command: `sh -c 'cd /tmp'; sqlite3 x.sqlite .tables`,
      expected: null,
    },
    {
      name: "scope: a subshell inherits the shifted reading",
      command: "cd state; (sqlite3 x.sqlite .tables)",
      expected: "live-state-sqlite",
    },
    // Review round 3: a reachable branch is never overwritten, and the scope scanner is
    // comment- and quoting-aware.
    {
      name: "branch: if/else with a then-branch that reaches the state tree",
      command: "if true; then cd state; else cd /tmp; fi; sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "branch: if/elif with two reachable branches",
      command: "if foo; then cd /tmp; elif bar; then cd state; fi; sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "branch: an or-link keeps both links reachable",
      command: "cd state || cd /tmp; sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "branch: if true; then cd state; fi (no else)",
      command: "if true; then cd state; fi; sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "scope: a ) inside a comment does not close the scope",
      // The `# )` is a comment, so the subshell stays open and `cd /tmp` runs inside it; the
      // outer command keeps the `cd state` reading and lands in the state tree.
      command: "cd state; (echo hi # )\ncd /tmp); sqlite3 x.sqlite .tables",
      expected: "live-state-sqlite",
    },
    // `eval` runs in the calling shell, so its payload moves the caller's workdir — unlike
    // `sh -c`, which runs in a child process.
    {
      name: "eval: eval 'cd state'; relative target",
      command: `eval 'cd state'; sqlite3 x.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "eval: eval 'cd state && relative target'",
      command: `eval 'cd state && sqlite3 x.sqlite .tables'`,
      expected: "live-state-sqlite",
    },
    {
      name: "scope: sh -c 'cd state'; relative target stays allowed",
      command: `sh -c 'cd state'; sqlite3 x.sqlite .tables`,
      expected: null,
    },
    {
      name: "quoting: cd $'/tmp' is the literal /tmp",
      command: `cd $'/tmp' && sqlite3 x.sqlite .tables`,
      expected: null,
    },
    {
      name: "raw: a separator inside a quoted report is not a command boundary",
      command: `printf '%s' 'cd state; sqlite3 x.sqlite' "unterminated`,
      expected: null,
    },
    {
      name: "wrapped: nice cd without a database candidate stays allowed",
      // Real shell: `nice cd /tmp` fails with exit 127 — the external `nice` cannot start the
      // shell builtin `cd` — so this line never changes a directory, and with no database
      // candidate it stays allowed. The cell above (`nice cd state && sqlite3 x.sqlite`) pins
      // the conservative hit for that class: the guard cannot tell the keyword from the
      // binary, so it treats a wrapped `cd` it does find as an opaque move. The true case is
      // the `time` keyword (`time cd state && …`), which bash does parse.
      command: "nice cd /tmp && pwd",
      expected: null,
    },
    {
      name: "eval: a chain payload keeps the caller's change unsure",
      // The payload walk reads a composed payload as its own line, so the change cannot be
      // handed back; the reading is unknown instead of allowed (fail-closed).
      command: `eval 'cd state && true'; sqlite3 openclaw.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "eval: a subshell payload does not change the caller",
      command: `eval '(cd state)'; sqlite3 openclaw.sqlite .tables`,
      expected: null,
    },
    // Review round 4: a follow-up `cd` inside a branch or body is another link of the chain,
    // resolved against the directory the previous link produced.
    {
      name: "branch: a follow-up cd in an if body resolves link by link",
      command: "if true; then cd other; cd ../state; fi; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "branch: a follow-up cd in a for body resolves link by link",
      command: "for i in 1; do cd other; cd ../state; done; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "branch: a follow-up cd behind && in an if body resolves link by link",
      command: "if true; then cd other && cd ../state; fi; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    // The escaped quote inside `$'…'` does not end the run, so the subshell ends where it looks
    // like it does and its `cd` stays inside it — no new pass-through: the entry reading still
    // catches a relative state target.
    {
      name: "quoting: an escaped quote in $'…' does not end the run",
      command: `(echo $'a\\''; cd state); sqlite3 openclaw.sqlite .tables`,
      expected: null,
    },
    {
      name: "quoting: the entry reading still catches a state target beside it",
      command: `(echo $'a\\''; cd state); sqlite3 state/openclaw.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    // Review round 5: a `cd` inside a `#` comment of an eval payload is not a directory change,
    // and the compound-body forms are pinned with their counter-controls.
    {
      name: "eval: a cd inside a comment of the payload is not a change",
      command: `eval "true; # cd state"; sqlite3 offline.sqlite .tables`,
      expected: null,
    },
    {
      name: "eval: a cd behind && in the payload is still a change",
      command: `eval "true && cd state"; sqlite3 offline.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    // Review round 5 follow-up (card d2d3f260): a `cd` inside a quoted run that no shell
    // carrier holds is data, not a directory change — the `printf` argument below is only
    // printed. The counter-controls keep the fail-closed direction.
    {
      name: "eval: a cd inside a quoted data run is not a change",
      command: `eval "printf '%s' 'true; cd state'"; sqlite3 offline.sqlite .tables`,
      expected: null,
    },
    {
      name: "eval: a cd inside an ANSI-C quoted data run is not a change",
      command: `eval "printf '%s' $'true; cd state'"; sqlite3 offline.sqlite .tables`,
      expected: null,
    },
    {
      name: "eval: an escaped quote in an ANSI-C run does not hide a later cd",
      // `$'x\''` is the name `x'`; the masker closes the run at the unescaped quote, so the
      // real `cd state` after it is still read (the strict direction).
      command: `eval "printf '%s' $'x\\''; cd state"; sqlite3 x.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "eval: a cd inside a carrier's quoted payload is still a change",
      // `eval 'a; cd state'` runs its quoted payload in the calling shell, so the cd is real.
      command: `eval "x; eval 'a; cd state'"; sqlite3 x.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "eval: a quoted data run does not excuse a relative state target",
      // The data `cd` is masked, but the entry reading still catches the `state/` target.
      command: `eval "printf '%s' 'true; cd state'"; sqlite3 state/openclaw.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "eval: a quoted report beside an unquoted cd is still a change",
      command: `eval "true; cd state; printf '%s' 'cd x'"; sqlite3 x.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "body: a nested if chain resolves link by link",
      command:
        "if true; then if true; then cd other; cd ../state; fi; fi; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "body: a while chain resolves link by link",
      command: "while true; do cd other; cd ../state; break; done; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "body: a case chain resolves link by link",
      command: "case x in x) cd other; cd ../state;; esac; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "body: a mixed || && chain resolves link by link",
      command: "false || cd other && cd ../state; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "body: a harmless nested if stays allowed",
      command: "if true; then if true; then cd /tmp; fi; fi; sqlite3 offline.sqlite .tables",
      expected: null,
    },
    {
      name: "body: a harmless while stays allowed",
      command: "while true; do cd /tmp; break; done; sqlite3 offline.sqlite .tables",
      expected: null,
    },
    {
      name: "body: a subshell around an if stays allowed",
      command: "( if true; then cd other; cd ../state; fi ); sqlite3 openclaw.sqlite .tables",
      expected: null,
    },
    {
      name: "body: an until chain resolves link by link",
      command:
        "until false; do cd other; cd ../state; break; done; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "body: a brace group chain resolves link by link",
      command: "{ cd other; cd ../state; }; sqlite3 openclaw.sqlite .tables",
      expected: "live-state-sqlite",
    },
    {
      name: "body: a nested subshell body stays allowed",
      command: "( ( cd other; cd ../state ) ); sqlite3 openclaw.sqlite .tables",
      expected: null,
    },
    // A function body runs in the caller's shell once the function is called, so a `cd` in a
    // called function cannot be pinned. A body that is never called stays out of the answer.
    {
      name: "body: a called function body that changes the directory",
      command: `f() { cd state; }; f; sqlite3 openclaw.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "body: a function body that is never called stays allowed",
      command: `f() { cd state; }; sqlite3 openclaw.sqlite .tables`,
      expected: null,
    },
    {
      name: "body: a function called through a variable keeps the caller unknown",
      command: `f() { cd state; }; $f; sqlite3 openclaw.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "body: a function called indirectly through another function",
      command: `g() { f; }; f() { cd state; }; g; sqlite3 openclaw.sqlite .tables`,
      expected: "live-state-sqlite",
    },
    {
      name: "body: a called function with a foreign target stays unsafe (conservative)",
      // The body's own chain is not evaluated for the caller, so a called function with a
      // foreign target is a deliberate over-block: real `/tmp` would put `x.sqlite` outside.
      command: `f() { cd /tmp; }; f; sqlite3 x.sqlite .tables`,
      expected: "live-state-sqlite",
    },
  ];

  it("holds the ruled verdict on every cd-chain row", async () => {
    const mismatches: string[] = [];
    const report: string[] = [];
    for (const [index, row] of rows.entries()) {
      const verdict = await detectUnsafeExecControlShellCommand(row.command, {
        stateDir: fixture.stateDir,
        workdir: row.workdir ?? fixture.root,
      });
      report.push(
        `CDCHAIN|${index + 1}|${row.name}|${String(verdict)}|${JSON.stringify(row.command).slice(0, 300).replaceAll(fixture.root, "<ROOT>")}`,
      );
      if (verdict !== row.expected) {
        mismatches.push(`${row.name}: expected ${String(row.expected)}, got ${String(verdict)}`);
      }
    }
    console.log(report.join("\n"));
    expect(mismatches).toEqual([]);
  }, 120_000);
});

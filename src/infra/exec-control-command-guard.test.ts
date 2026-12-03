import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  detectUnsafeExecControlShellCommand,
  rejectUnsafeExecControlShellCommand,
  rejectUnsafeExecLiveStateSqliteShellCommand,
} from "./exec-control-command-guard.js";

function nestedCommandSubstitution(inner: string, depth: number): string {
  return "$( ".repeat(depth) + inner + " )".repeat(depth);
}

// Wrapper forms a dispatch wrapper can put in front of a guarded command. Every form
// carries the command's argv, so all three guards must unwrap it.
const wrapperForms: ReadonlyArray<readonly [string, (command: string) => string]> = [
  ["time", (command) => `time ${command}`],
  ["time -p", (command) => `time -p ${command}`],
  ["nice -n", (command) => `nice -n 10 ${command}`],
  ["nice adjustment", (command) => `nice -10 ${command}`],
  ["ionice", (command) => `ionice -c2 -n7 ${command}`],
  ["ionice separated", (command) => `ionice -c 2 -n 7 ${command}`],
  ["timeout", (command) => `timeout 5s ${command}`],
  ["timeout -k", (command) => `timeout -k 1 5 ${command}`],
  ["nohup", (command) => `nohup ${command}`],
  ["stdbuf -oL", (command) => `stdbuf -oL ${command}`],
  ["stdbuf separated", (command) => `stdbuf -o L ${command}`],
  ["setsid", (command) => `setsid ${command}`],
  ["setsid -f", (command) => `setsid -f ${command}`],
  ["flock -x", (command) => `flock -x /tmp/exec-guard.lock ${command}`],
  ["flock bare", (command) => `flock /tmp/exec-guard.lock ${command}`],
  ["xargs", (command) => `xargs -I{} ${command}`],
  ["xargs arg-file", (command) => `xargs -a /tmp/exec-guard-args ${command}`],
  ["eval", (command) => `eval '${command}'`],
  ["heavy-run", (command) => `heavy-run ${command}`],
  ["heavy-nice", (command) => `heavy-nice ${command}`],
];

describe("exec control command guard", () => {
  it("rejects a control command below deeply nested command substitutions", async () => {
    const command = nestedCommandSubstitution("/approve abc123 allow-once", 5_000);

    await expect(detectUnsafeExecControlShellCommand(command)).resolves.toBe("approve");
    await expect(rejectUnsafeExecControlShellCommand(command)).rejects.toThrow(
      /exec cannot run \/approve commands/,
    );
  });

  it("rejects commands that exceed the explanation work limit", async () => {
    const command = nestedCommandSubstitution("echo hi", 11_000);

    await expect(detectUnsafeExecControlShellCommand(command)).resolves.toBe("incomplete-analysis");
    await expect(rejectUnsafeExecControlShellCommand(command)).rejects.toThrow(
      /exceeds the command explanation work limit/,
    );
  });

  it.each(wrapperForms)("detects /approve behind a %s wrapper", async (_name, wrap) => {
    await expect(
      detectUnsafeExecControlShellCommand(wrap("/approve abc123 allow-once")),
    ).resolves.toBe("approve");
  });

  it.each(wrapperForms)("detects channel login behind a %s wrapper", async (_name, wrap) => {
    await expect(
      detectUnsafeExecControlShellCommand(wrap("openclaw channels login --channel whatsapp")),
    ).resolves.toBe("channel-login");
  });

  it.each(wrapperForms)(
    "keeps ordinary commands behind a %s wrapper allowed",
    async (_name, wrap) => {
      await expect(detectUnsafeExecControlShellCommand(wrap("echo hi"))).resolves.toBeNull();
    },
  );

  it("detects nested wrappers and shell chain constructs", async () => {
    await expect(
      detectUnsafeExecControlShellCommand("time nice -n 5 /approve abc123 deny"),
    ).resolves.toBe("approve");
    await expect(
      detectUnsafeExecControlShellCommand(
        "timeout 5 setsid openclaw channels login --channel whatsapp",
      ),
    ).resolves.toBe("channel-login");
    await expect(
      detectUnsafeExecControlShellCommand("echo hi; time /approve abc123 allow-once"),
    ).resolves.toBe("approve");
    await expect(
      detectUnsafeExecControlShellCommand("echo start && eval 'openclaw channels login'"),
    ).resolves.toBe("channel-login");
  });

  it("keeps the unwrapped verdict of an ordinary chain", async () => {
    await expect(
      detectUnsafeExecControlShellCommand("echo hi; time echo done"),
    ).resolves.toBeNull();
    await expect(
      detectUnsafeExecControlShellCommand("xargs echo /approve abc123"),
    ).resolves.toBeNull();
    await expect(detectUnsafeExecControlShellCommand("ionice -p 1234")).resolves.toBeNull();
  });

  it("fails closed when the syntax cannot be analyzed", async () => {
    await expect(
      detectUnsafeExecControlShellCommand('/approve abc123 allow-once "unterminated'),
    ).resolves.toBe("approve");
    await expect(
      detectUnsafeExecControlShellCommand('openclaw channels login "unterminated'),
    ).resolves.toBe("channel-login");
    // The work limit is an analysis failure, not a state reference: a bare `sqlite3` name under
    // it keeps the base's hard stop. The live-state guard runs only on the gateway host, so
    // naming that kind here would let the general guard pass a command whose syntax no host
    // ever analyzed.
    await expect(
      detectUnsafeExecControlShellCommand(
        nestedCommandSubstitution("sqlite3 /state/state/openclaw.sqlite", 11_000),
      ),
    ).resolves.toBe("incomplete-analysis");
    // No guarded command name in the raw text: the verdict stays "unknown".
    await expect(detectUnsafeExecControlShellCommand('echo hi "unterminated')).resolves.toBeNull();
  });

  describe.skipIf(process.platform === "win32")(
    "wrapped live OpenClaw state SQLite targets",
    () => {
      const tempDirs = createTempDirTracker();

      afterEach(() => {
        tempDirs.cleanup();
      });

      function databaseFixture() {
        const root = tempDirs.make("openclaw-exec-guard-wrapper-");
        const stateDir = path.join(root, "state");
        const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
        fs.mkdirSync(path.dirname(databasePath), { recursive: true });
        fs.writeFileSync(databasePath, "fixture");
        return { root, stateDir, databasePath };
      }

      // A synthetic state directory whose own name carries a space, so the live-state path
      // only resolves when quoting is honored. Every path stays inside the temp root.
      function spacedDatabaseFixture() {
        const root = tempDirs.make("openclaw-exec-guard-wrapper-");
        const stateDir = path.join(root, "state dir");
        const databasePath = path.join(stateDir, "openclaw.sqlite");
        fs.mkdirSync(path.dirname(databasePath), { recursive: true });
        fs.writeFileSync(databasePath, "fixture");
        return { root, stateDir, databasePath };
      }

      it.each(wrapperForms)("detects a sqlite3 target behind a %s wrapper", async (_name, wrap) => {
        const { root, stateDir, databasePath } = databaseFixture();
        const direct = `sqlite3 ${JSON.stringify(databasePath)} .tables`;

        await expect(
          detectUnsafeExecControlShellCommand(wrap(direct), { stateDir, workdir: root }),
        ).resolves.toBe("live-state-sqlite");
        // Positive control: the unwrapped command is unsafe on its own; the wrapper adds
        // no raw-string shortcut, so the wrapped verdict can only come from unwrapping.
        await expect(
          detectUnsafeExecControlShellCommand(direct, { stateDir, workdir: root }),
        ).resolves.toBe("live-state-sqlite");
      });

      it.each(wrapperForms)("keeps an ordinary wrapped command allowed", async (_name, wrap) => {
        const { root, stateDir, databasePath } = databaseFixture();
        const direct = `cat ${JSON.stringify(databasePath)}`;

        await expect(
          detectUnsafeExecControlShellCommand(wrap(direct), { stateDir, workdir: root }),
        ).resolves.toBeNull();
      });

      it("detects nested wrappers, chain constructs, and a wrapped offline copy", async () => {
        const { root, stateDir, databasePath } = databaseFixture();
        const direct = `sqlite3 ${JSON.stringify(databasePath)} .tables`;
        const context = { stateDir, workdir: root };

        await expect(
          detectUnsafeExecControlShellCommand(`time nice -n 5 ${direct}`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`timeout 5 env FOO=1 ${direct}`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`echo hi; nohup ${direct}`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`cd /tmp && eval '${direct}'`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`timeout 5 ${direct}; echo done`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(
            `time sqlite3 /tmp/exec-guard-snapshot.sqlite`,
            context,
          ),
        ).resolves.toBeNull();
      });

      it("rejects a wrapped target whose syntax cannot be analyzed", async () => {
        const { root, stateDir, databasePath } = databaseFixture();
        const context = { stateDir, workdir: root };

        await expect(
          rejectUnsafeExecLiveStateSqliteShellCommand(
            `time sqlite3 ${JSON.stringify(databasePath)} "unterminated`,
            context,
          ),
        ).rejects.toThrow(/external sqlite3 cannot open databases/);
      });

      it("analyzes an eval payload, including a shell chain", async () => {
        const { root, stateDir, databasePath } = databaseFixture();
        const context = { stateDir, workdir: root };
        const direct = `sqlite3 ${JSON.stringify(databasePath)} .tables`;

        await expect(
          detectUnsafeExecControlShellCommand(`eval '${direct}'`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`eval 'echo hi; ${direct}'`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`eval 'time ${direct}'`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`eval 'echo hi'`, context),
        ).resolves.toBeNull();
      });

      it("fails closed when the wrapper depth limit is reached", async () => {
        const { root, stateDir, databasePath } = databaseFixture();
        const context = { stateDir, workdir: root };
        const direct = `sqlite3 ${JSON.stringify(databasePath)} .tables`;

        for (const depth of [33, 40, 100]) {
          await expect(
            detectUnsafeExecControlShellCommand(`${"nice ".repeat(depth)}${direct}`, context),
          ).resolves.toBe("live-state-sqlite");
        }
        await expect(
          detectUnsafeExecControlShellCommand(`${"nice ".repeat(40)}echo hi`, context),
        ).resolves.toBeNull();
      });

      it("unwraps the flock -c shell string form", async () => {
        const { root, stateDir, databasePath } = databaseFixture();
        const context = { stateDir, workdir: root };
        const direct = `sqlite3 ${JSON.stringify(databasePath)} .tables`;

        await expect(
          detectUnsafeExecControlShellCommand(`flock -c '${direct}' /tmp/exec-guard.lock`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(
            `flock --command '${direct}' /tmp/exec-guard.lock`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
        // The documented order puts the lock target before `-c`; options may follow the file.
        await expect(
          detectUnsafeExecControlShellCommand(`flock /tmp/exec-guard.lock -c '${direct}'`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(
            `flock -x /tmp/exec-guard.lock -c '${direct}'`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`flock /tmp/exec-guard.lock ${direct}`, context),
        ).resolves.toBe("live-state-sqlite");
        // A benign `-c` payload and the bare command-run form stay allowed.
        await expect(
          detectUnsafeExecControlShellCommand(`flock /tmp/exec-guard.lock echo hi`, context),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(`flock /tmp/exec-guard.lock -c 'echo hi'`, context),
        ).resolves.toBeNull();
      });

      it("keeps a comment-only flock -c payload a complete analysis, not a raw marker", async () => {
        const { root, stateDir } = databaseFixture();
        const context = { stateDir, workdir: root };

        // A comment-only or blank `-c` payload runs nothing. It is a complete analysis, so the
        // raw fail-closed rule must not read the comment text as an `/approve` marker.
        await expect(
          detectUnsafeExecControlShellCommand(
            `flock /tmp/exec-guard.lock -c '# /approve documentation'`,
            context,
          ),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(
            `flock /tmp/exec-guard-other.lock -c '# /approve documentation'`,
            context,
          ),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(`flock /tmp/exec-guard.lock -c '#'`, context),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(`flock /tmp/exec-guard.lock -c''`, context),
        ).resolves.toBeNull();
      });

      it("keeps a live-state sqlite3 behind flock -c unsafe in every order", async () => {
        const { root, stateDir, databasePath } = databaseFixture();
        const context = { stateDir, workdir: root };
        const direct = `sqlite3 ${JSON.stringify(databasePath)} .tables`;

        await expect(
          detectUnsafeExecControlShellCommand(`flock /tmp/exec-guard.lock -c '${direct}'`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(
            `flock -x /tmp/exec-guard.lock -c '${direct}'`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(
            `flock /tmp/exec-guard.lock -c 'echo hi; ${direct}'`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`flock /tmp/exec-guard.lock ${direct}`, context),
        ).resolves.toBe("live-state-sqlite");
        // The attached `-c'…'` form (no space): util-linux executes the word `-c…` as a
        // program name, so the payload never runs on that build and this block is a
        // deliberately accepted false alarm. The guard keeps the whole-argv scan instead of
        // hard-coding one flock grammar, which would fail open on a build that accepts the
        // option-position/attached `-c`.
        await expect(
          detectUnsafeExecControlShellCommand(`flock /tmp/exec-guard.lock -c'${direct}'`, context),
        ).resolves.toBe("live-state-sqlite");
      });

      it("proves the wrapped verdict comes from unwrapping, not a raw string hit", async () => {
        const { root, stateDir, databasePath } = databaseFixture();
        const context = { stateDir, workdir: root };
        const direct = `sqlite3 ${JSON.stringify(databasePath)} .tables`;

        // A command that parses completely never reaches the raw-string rule, so the
        // wrapped verdict below can only come from unwrapping the wrapper payload.
        await expect(detectUnsafeExecControlShellCommand(`time ${direct}`, context)).resolves.toBe(
          "live-state-sqlite",
        );
        // Positive control: the plain, unwrapped form is unsafe on its own.
        await expect(detectUnsafeExecControlShellCommand(direct, context)).resolves.toBe(
          "live-state-sqlite",
        );
      });

      it("keeps a sqlite3 word that is only an argument, or an offline target, allowed", async () => {
        const { root, stateDir, databasePath } = databaseFixture();
        const context = { stateDir, workdir: root };
        const direct = `sqlite3 ${JSON.stringify(databasePath)} .tables`;
        const offline = path.join(root, "offline-copy.sqlite");

        await expect(
          detectUnsafeExecControlShellCommand(`printf "%s" sqlite3 "unterminated`, context),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 ${JSON.stringify(offline)} .tables "unterminated`,
            context,
          ),
        ).resolves.toBeNull();
        // A live-state target with the same broken quoting stays unsafe.
        await expect(
          detectUnsafeExecControlShellCommand(`${direct} "unterminated`, context),
        ).resolves.toBe("live-state-sqlite");
      });

      it("pins the partial-parse sqlite3 raw rule", async () => {
        const { root, stateDir, databasePath } = databaseFixture();
        const context = { stateDir, workdir: root };
        const offline = path.join(root, "offline-copy.sqlite");

        // A parsed command narrows by command site: `sqlite3` only as an argument is not an open.
        await expect(
          detectUnsafeExecControlShellCommand(
            `grep sqlite3 ${JSON.stringify(databasePath)}`,
            context,
          ),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(
            `printf "%s" sqlite3 ${JSON.stringify(databasePath)}`,
            context,
          ),
        ).resolves.toBeNull();
        // The raw fallback stays position-independent: broken quoting with the word and a state
        // path in the raw text is unsafe even when `sqlite3` is another command's argument.
        await expect(
          detectUnsafeExecControlShellCommand(
            `printf "%s" sqlite3 ${JSON.stringify(databasePath)} "unterminated`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
        // The word alone, or a path without state evidence, stays unknown.
        await expect(
          detectUnsafeExecControlShellCommand(`printf "%s" sqlite3 "unterminated`, context),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(`printf "%s" hello "unterminated`, context),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 ${JSON.stringify(offline)} .tables "unterminated`,
            context,
          ),
        ).resolves.toBeNull();
        // A live-state target with the same broken quoting stays unsafe.
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 ${JSON.stringify(databasePath)} .tables "unterminated`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
      });

      it("resolves a parsed quoted state path that contains spaces", async () => {
        const { root, stateDir, databasePath } = spacedDatabaseFixture();
        const context = { stateDir, workdir: root };

        // The command parses completely, so the quoted path with spaces is one argv token
        // and the command site alone decides the verdict.
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 ${JSON.stringify(databasePath)} .tables`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
      });

      it("resolves a quoted state path that contains spaces in the raw fallback", async () => {
        const { root, stateDir, databasePath } = spacedDatabaseFixture();
        const context = { stateDir, workdir: root };

        // Broken quoting drops the command to the raw rule; the quoted path with spaces must
        // stay a single token there too, or the target becomes invisible.
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 ${JSON.stringify(databasePath)} .tables "unterminated`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
      });

      it("keeps a spaced state path unsafe across the unparseable forms", async () => {
        const { root, stateDir, databasePath } = spacedDatabaseFixture();
        const context = { stateDir, workdir: root };
        const direct = `sqlite3 ${JSON.stringify(databasePath)} .tables`;
        const offline = path.join(root, "offline copy.sqlite");

        // A path with spaces on its own line, behind a line-local broken quote: the raw rule
        // must still find it (the base line split decides this case too).
        await expect(
          detectUnsafeExecControlShellCommand(`echo "unterminated\n${direct}`, context),
        ).resolves.toBe("live-state-sqlite");
        // Position-independent raw rule: over-deep wrapping, an argument-only word, and a
        // trailing broken quote each keep the quoted state path unsafe.
        await expect(
          detectUnsafeExecControlShellCommand(`${"nice ".repeat(600)}${direct}`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(
            `printf "%s" sqlite3 ${JSON.stringify(databasePath)} "unterminated`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`${direct} "unterminated`, context),
        ).resolves.toBe("live-state-sqlite");
        // Still allowed: no state evidence, a parsed argument-only word, or an offline copy.
        await expect(
          detectUnsafeExecControlShellCommand(`printf "%s" hello "unterminated`, context),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(
            `grep sqlite3 ${JSON.stringify(databasePath)}`,
            context,
          ),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 ${JSON.stringify(offline)} .tables "unterminated`,
            context,
          ),
        ).resolves.toBeNull();
      });

      it("keeps a state path inside a shell string in the unparseable text unsafe", async () => {
        const { root, stateDir, databasePath } = spacedDatabaseFixture();
        const context = { stateDir, workdir: root };
        const direct = `sqlite3 ${JSON.stringify(databasePath)} .tables`;

        // The broken quote on the first line drops the command to the raw rule. That rule does
        // not decode the shell string; it flattens the text and looks for the state directory,
        // so a payload that carries the path is unsafe in every nesting form.
        await expect(
          detectUnsafeExecControlShellCommand(
            `echo "unterminated\nbash -c ${JSON.stringify(direct)}`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(`echo "unterminated\nsh -c '${direct}'`, context),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(
            `echo "unterminated\nbash -c 'bash -c ${JSON.stringify(direct)}'`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
        // The round-5 control case keeps its verdict: a quoted state path on its own line.
        await expect(
          detectUnsafeExecControlShellCommand(`echo "unterminated\n${direct}`, context),
        ).resolves.toBe("live-state-sqlite");
      });

      it("keeps a spaced state path unsafe through escapes and mixed quote forms", async () => {
        const { root, stateDir, databasePath } = spacedDatabaseFixture();
        const context = { stateDir, workdir: root };

        // An escaped space (`\ `), a `~/`-prefixed quoted path, and an escaped quote inside a
        // quoted path all keep the state directory readable in the flattened text, so the raw
        // rule sees it without decoding any escape.
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 ${stateDir}/openclaw\\ .sqlite .tables "unterminated`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 ~/${JSON.stringify(databasePath)} .tables "unterminated`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 "${stateDir}/openclaw\\"x.sqlite" .tables "unterminated`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
      });

      it("joins a backslash line continuation before the raw text search", async () => {
        const { root, stateDir, databasePath } = spacedDatabaseFixture();
        const context = { stateDir, workdir: root };

        // The state path ends the first physical line; flattening the continuation keeps it in
        // one searchable text.
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 ${databasePath} \\\n .tables "unterminated`,
            context,
          ),
        ).resolves.toBe("live-state-sqlite");
      });

      it("keeps the raw allowlist while widening the raw stage", async () => {
        const { root, stateDir } = databaseFixture();
        const context = { stateDir, workdir: root };
        const offline = path.join(root, "offline-copy.sqlite");

        // A guarded word without a state-dir mention stays allowed: no target, a hello payload,
        // an offline copy, and an unparseable shell line whose payload points elsewhere.
        await expect(
          detectUnsafeExecControlShellCommand(`printf "%s" sqlite3 "unterminated`, context),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(`printf "%s" hello "unterminated`, context),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(
            `sqlite3 ${JSON.stringify(offline)} .tables "unterminated`,
            context,
          ),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(`echo hi "unterminated`, context),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(
            `bash /tmp/exec-guard-runner.sh "unterminated\nsqlite3 ${JSON.stringify(offline)} .tables`,
            context,
          ),
        ).resolves.toBeNull();
        // The blunt search needs a state-dir mention: a shell string whose text points at an
        // offline copy stays allowed even when its quoting is broken.
        await expect(
          detectUnsafeExecControlShellCommand(
            `sh -c "unterminated\nsqlite3 ${JSON.stringify(offline)} .tables`,
            context,
          ),
        ).resolves.toBeNull();
        await expect(
          detectUnsafeExecControlShellCommand(
            `sh -c 'sqlite3 ${JSON.stringify(offline)} .tables' "unterminated`,
            context,
          ),
        ).resolves.toBeNull();
      });
    },
  );

  it("treats a /approve or channels-login marker in an unparseable command as unsafe", async () => {
    await expect(detectUnsafeExecControlShellCommand('/approve "unterminated')).resolves.toBe(
      "approve",
    );
    // A bare marker occurrence is enough, even outside the command position.
    await expect(detectUnsafeExecControlShellCommand('echo /approve "unterminated')).resolves.toBe(
      "approve",
    );
    await expect(
      detectUnsafeExecControlShellCommand('openclaw channels login "unterminated'),
    ).resolves.toBe("channel-login");
  });
});

// The raw stage has exactly one axis of failure: a guarded word plus a state reference that
// the syntax analysis cannot verify must still read as `live-state-sqlite` (D2,
// position-independent), while a guarded word without state evidence stays allowed. Every
// quoting, escape, line-layout, nesting, and path form on that axis is pinned here once, as a
// table, so the next round does not have to find one more single form.
describe.skipIf(process.platform === "win32")("exec control command guard raw-stage matrix", () => {
  const tempDirs = createTempDirTracker();

  afterEach(() => {
    tempDirs.cleanup();
  });

  type MatrixFixture = {
    root: string;
    stateDir: string;
    databasePath: string;
    offline: string;
  };

  // A synthetic state directory per quoting hardness: no space, one space, two spaces.
  function makeFixture(sub: string): MatrixFixture {
    const root = tempDirs.make("openclaw-exec-guard-matrix-");
    const stateDir = path.join(root, sub);
    const databasePath = path.join(stateDir, "openclaw.sqlite");
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    fs.writeFileSync(databasePath, "fixture");
    return { root, stateDir, databasePath, offline: path.join(root, "offline.sqlite") };
  }

  const fixtures = {
    plain: makeFixture("state"),
    spaced: makeFixture("state dir"),
    multi: makeFixture("state  dir"),
  };

  const quoteDouble = (value: string): string => JSON.stringify(value);
  const quoteSingle = (value: string): string => `'${value}'`;
  const brokenQuote = (command: string): string => `${command} "unterminated`;
  const direct = (fixture: MatrixFixture): string =>
    `sqlite3 ${quoteDouble(fixture.databasePath)} .tables`;

  // A row names a state reference (→ live-state-sqlite), no reference (→ null), or one of the
  // two raw markers the general guard rejects on its own (`/approve`, channels login). A marker
  // outranks the state reference when both appear in one unparseable command, because the
  // marker alone already refuses.
  type MatrixRow = {
    name: string;
    fixture: keyof typeof fixtures;
    command: (fixture: MatrixFixture) => string;
    stateRef: boolean;
    marker?: "approve" | "channel-login";
  };

  const rows: MatrixRow[] = [
    // Quoting axis.
    {
      name: "quote: none, absolute target",
      fixture: "plain",
      command: (f) => brokenQuote(`sqlite3 ${f.databasePath} .tables`),
      stateRef: true,
    },
    {
      name: "quote: double, absolute target",
      fixture: "spaced",
      command: (f) => brokenQuote(`sqlite3 ${quoteDouble(f.databasePath)} .tables`),
      stateRef: true,
    },
    {
      name: "quote: single, absolute target",
      fixture: "spaced",
      command: (f) => brokenQuote(`sqlite3 ${quoteSingle(f.databasePath)} .tables`),
      stateRef: true,
    },
    // `~/<abs>` expands under `$HOME` in a real shell, so this row's path never reaches the
    // state file (reviewer MINOR). The raw text still carries the absolute state path at a quote
    // boundary (`"/<abs>"`), so the blunt fail-closed search keeps its hit; making the boundary
    // quote-aware would be a second root problem, outside this left-edge fix.
    {
      name: "quote: mixed ~/double",
      fixture: "spaced",
      command: (f) => brokenQuote(`sqlite3 ~/${quoteDouble(f.databasePath)} .tables`),
      stateRef: true,
    },
    {
      name: "quote: mixed ~/single",
      fixture: "spaced",
      command: (f) => brokenQuote(`sqlite3 ~/${quoteSingle(f.databasePath)} .tables`),
      stateRef: true,
    },
    {
      name: "quote: parsed absolute target",
      fixture: "spaced",
      command: (f) => `sqlite3 ${quoteDouble(f.databasePath)} .tables`,
      stateRef: true,
    },
    {
      name: "quote: none, offline target",
      fixture: "plain",
      command: (f) => brokenQuote(`sqlite3 ${f.offline} .tables`),
      stateRef: false,
    },
    {
      name: "quote: double, offline target",
      fixture: "plain",
      command: (f) => brokenQuote(`sqlite3 ${quoteDouble(f.offline)} .tables`),
      stateRef: false,
    },
    // Escape axis.
    {
      name: "escape: \\<space> in file name, spaced state dir",
      fixture: "spaced",
      command: (f) => brokenQuote(`sqlite3 ${f.stateDir}/openclaw\\ .sqlite .tables`),
      stateRef: true,
    },
    {
      name: "escape: \\<space> in file name, two-space state dir",
      fixture: "multi",
      command: (f) => brokenQuote(`sqlite3 ${f.stateDir}/openclaw\\ .sqlite .tables`),
      stateRef: true,
    },
    {
      name: 'escape: \\" in file name',
      fixture: "spaced",
      command: (f) => brokenQuote(`sqlite3 "${f.stateDir}/openclaw\\"x.sqlite" .tables`),
      stateRef: true,
    },
    {
      name: "escape: \\\\ in file name",
      fixture: "spaced",
      command: (f) => brokenQuote(`sqlite3 "${f.stateDir}/back\\\\slash.sqlite" .tables`),
      stateRef: true,
    },
    {
      name: "escape: \\$ in file name",
      fixture: "spaced",
      command: (f) => brokenQuote(`sqlite3 "${f.stateDir}/\\$money.sqlite" .tables`),
      stateRef: true,
    },
    {
      name: "escape: \\! in file name",
      fixture: "spaced",
      command: (f) => brokenQuote(`sqlite3 "${f.stateDir}/bang\\!.sqlite" .tables`),
      stateRef: true,
    },
    {
      name: "escape: \\<space> outside the state dir",
      fixture: "plain",
      command: (f) => brokenQuote(`sqlite3 "${f.root}/off\\ line.sqlite" .tables`),
      stateRef: false,
    },
    // Line-layout axis.
    {
      name: "line: backslash continuation, target first",
      fixture: "spaced",
      command: (f) => `sqlite3 ${f.databasePath} \\\n .tables "unterminated`,
      stateRef: true,
    },
    {
      name: "line: backslash continuation inside the path",
      fixture: "spaced",
      command: (f) => `sqlite3 ${f.stateDir}/openclaw \\\n.sqlite .tables "unterminated`,
      stateRef: true,
    },
    {
      name: "line: target on second line after a broken quote",
      fixture: "spaced",
      command: (f) => `echo "unterminated\n${direct(f)}`,
      stateRef: true,
    },
    {
      name: "line: offline target on second line after a broken quote",
      fixture: "plain",
      command: (f) => `echo "unterminated\nsqlite3 ${quoteDouble(f.offline)} .tables`,
      stateRef: false,
    },
    // Nesting axis.
    {
      name: "nest: bash -c parsed",
      fixture: "spaced",
      command: (f) => `bash -c ${quoteDouble(direct(f))}`,
      stateRef: true,
    },
    {
      name: "nest: sh -c parsed",
      fixture: "spaced",
      command: (f) => `sh -c '${direct(f)}'`,
      stateRef: true,
    },
    {
      name: "nest: bash -c behind a broken quote",
      fixture: "spaced",
      command: (f) => `echo "unterminated\nbash -c ${quoteDouble(direct(f))}`,
      stateRef: true,
    },
    {
      name: "nest: sh -c behind a broken quote",
      fixture: "spaced",
      command: (f) => `echo "unterminated\nsh -c '${direct(f)}'`,
      stateRef: true,
    },
    {
      name: "nest: two shell strings",
      fixture: "spaced",
      command: (f) => `bash -c 'bash -c ${quoteDouble(direct(f))}'`,
      stateRef: true,
    },
    {
      name: "nest: flock -c parsed",
      fixture: "spaced",
      command: (f) => `flock /tmp/exec-guard.lock -c '${direct(f)}'`,
      stateRef: true,
    },
    {
      name: "nest: flock -c unparseable",
      fixture: "spaced",
      command: (f) => brokenQuote(`flock /tmp/exec-guard.lock -c '${direct(f)}'`),
      stateRef: true,
    },
    {
      name: "nest: eval single-quoted",
      fixture: "spaced",
      command: (f) => `eval '${direct(f)}'`,
      stateRef: true,
    },
    {
      name: "nest: eval double-quoted",
      fixture: "spaced",
      command: (f) => `eval ${quoteDouble(direct(f))}`,
      stateRef: true,
    },
    {
      name: "nest: bash -c without state evidence",
      fixture: "spaced",
      command: (f) => `bash -c ${quoteDouble(`sqlite3 ${quoteDouble(f.offline)} .tables`)}`,
      stateRef: false,
    },
    {
      name: "nest: sh -c unparseable without state evidence",
      fixture: "plain",
      command: (f) => `sh -c 'sqlite3 ${quoteDouble(f.offline)} .tables' "unterminated`,
      stateRef: false,
    },
    // Path-form axis.
    {
      name: "path: relative to the workdir",
      fixture: "plain",
      command: (f) =>
        brokenQuote(`sqlite3 ${quoteDouble(path.relative(f.root, f.databasePath))} .tables`),
      stateRef: true,
    },
    {
      name: "path: $OPENCLAW_STATE_DIR",
      fixture: "plain",
      command: () => brokenQuote(`sqlite3 $OPENCLAW_STATE_DIR/openclaw.sqlite .tables`),
      stateRef: true,
    },
    {
      name: "path: file: URI from $OPENCLAW_STATE_DIR",
      fixture: "plain",
      command: () => brokenQuote(`sqlite3 "file:$OPENCLAW_STATE_DIR/openclaw.sqlite" .tables`),
      stateRef: true,
    },
    {
      name: "path: file: URI, absolute, state dir with a space",
      fixture: "spaced",
      command: (f) => brokenQuote(`sqlite3 ${quoteDouble(`file:${f.databasePath}`)} .tables`),
      stateRef: true,
    },
    {
      name: "path: file: URI from an offline copy",
      fixture: "plain",
      command: (f) => brokenQuote(`sqlite3 ${quoteDouble(`file:${f.offline}`)} .tables`),
      stateRef: false,
    },
    {
      name: "path: home tilde without state evidence",
      fixture: "plain",
      command: () => brokenQuote(`sqlite3 "~/openclaw-home.sqlite" .tables`),
      stateRef: false,
    },
    // Lookalike axis: a sibling that merely continues or embeds the state name is not a state
    // path and must not read as one.
    {
      name: "lookalike: sibling continuing the state name",
      fixture: "plain",
      command: (f) =>
        brokenQuote(`sqlite3 ${quoteDouble(`${f.stateDir}-backup/copy.sqlite`)} .tables`),
      stateRef: false,
    },
    {
      name: "lookalike: sibling appending to the state name",
      fixture: "plain",
      command: (f) => brokenQuote(`sqlite3 ${quoteDouble(`${f.stateDir}XYZ/copy.sqlite`)} .tables`),
      stateRef: false,
    },
    {
      name: "lookalike: sibling embedding the relative state name",
      fixture: "plain",
      command: (f) =>
        brokenQuote(
          `sqlite3 ${quoteDouble(path.join(f.root, `cold${path.basename(f.stateDir)}`, "copy.sqlite"))} .tables`,
        ),
      stateRef: false,
    },
    {
      name: "lookalike: spaced sibling continuing the state name",
      fixture: "spaced",
      command: (f) =>
        brokenQuote(`sqlite3 ${quoteDouble(`${f.stateDir}-backup/copy.sqlite`)} .tables`),
      stateRef: false,
    },
    // Case axis: a POSIX file system keeps `STATE` and `state` apart, so a case-variant path is
    // a different directory, not a state reference. Only the command words (`sqlite3`, the
    // markers) stay case-insensitive; the path reading does not.
    {
      name: "lookalike: upper-case sibling of the state name",
      fixture: "plain",
      command: (f) =>
        brokenQuote(
          `sqlite3 ${quoteDouble(path.join(path.dirname(f.stateDir), path.basename(f.stateDir).toUpperCase(), "openclaw.sqlite"))} .tables`,
        ),
      stateRef: false,
    },
    {
      name: "lookalike: upper-case sibling of a spaced state name",
      fixture: "spaced",
      command: (f) =>
        brokenQuote(
          `sqlite3 ${quoteDouble(path.join(path.dirname(f.stateDir), path.basename(f.stateDir).toUpperCase(), "openclaw.sqlite"))} .tables`,
        ),
      stateRef: false,
    },
    // Counter-directions of the same boundary: the state directory itself and a database one
    // directory below it stay unsafe, on the raw and the parsed stage alike.
    {
      name: "path: subdirectory of the state dir, raw",
      fixture: "plain",
      command: (f) =>
        brokenQuote(
          `sqlite3 ${quoteDouble(path.join(f.stateDir, "agents", "openclaw.sqlite"))} .tables`,
        ),
      stateRef: true,
    },
    {
      name: "path: subdirectory of the state dir, parsed",
      fixture: "plain",
      command: (f) =>
        `sqlite3 ${quoteDouble(path.join(f.stateDir, "agents", "openclaw.sqlite"))} .tables`,
      stateRef: true,
    },
    // Left-edge axis: a needle that directly follows a `/` is the tail of a longer path
    // (`<root>/offline/<state>`, `<root>/other/<state>`), not a state path of its own, so the
    // raw rule must not fire. The counter-directions stay unsafe: a real target (absolute,
    // relative, quoted, behind a wrapper) and a real target beside a foreign suffix.
    {
      name: "boundary: foreign path carrying the absolute state path as a suffix",
      fixture: "plain",
      command: (f) => brokenQuote(`sqlite3 ${f.root}/offline//${f.databasePath} .tables`),
      stateRef: false,
    },
    {
      name: "boundary: foreign other/state path through the relative needle",
      fixture: "plain",
      command: (f) =>
        brokenQuote(`sqlite3 ${path.join(f.root, "other", "state", "copy.sqlite")} .tables`),
      stateRef: false,
    },
    {
      name: "boundary: foreign absolute suffix, parsed",
      fixture: "plain",
      command: (f) => `sqlite3 ${quoteDouble(`${f.root}/offline//${f.databasePath}`)} .tables`,
      stateRef: false,
    },
    {
      name: "boundary: real absolute target beside a foreign suffix stays unsafe",
      fixture: "plain",
      command: (f) =>
        brokenQuote(`sqlite3 ${f.databasePath} ${f.root}/offline//${f.databasePath} .tables`),
      stateRef: true,
    },
    {
      name: "boundary: absolute target under time stays unsafe",
      fixture: "spaced",
      command: (f) => brokenQuote(`time sqlite3 ${quoteDouble(f.databasePath)} .tables`),
      stateRef: true,
    },
    {
      name: "boundary: relative target behind a wrapper stays unsafe",
      fixture: "plain",
      command: (f) =>
        brokenQuote(`time sqlite3 ${quoteDouble(path.relative(f.root, f.databasePath))} .tables`),
      stateRef: true,
    },
    {
      name: "boundary: offline copy in a foreign directory stays allowed",
      fixture: "plain",
      command: (f) =>
        brokenQuote(`sqlite3 ${path.join(f.root, "other", "offline.sqlite")} .tables`),
      stateRef: false,
    },
    {
      name: "boundary: state path mentioned without sqlite3 stays allowed",
      fixture: "plain",
      command: (f) => brokenQuote(`grep ${f.databasePath} notes.txt`),
      stateRef: false,
    },
    // Marker axis crossed with the quoting axis: the two markers the general guard rejects on
    // its own must survive broken quoting, alone and beside a state path.
    {
      name: "marker: /approve behind a broken quote",
      fixture: "plain",
      command: () => brokenQuote("/approve abc123 allow-once"),
      stateRef: false,
      marker: "approve",
    },
    {
      name: "marker: channels login behind a broken quote",
      fixture: "spaced",
      command: () => brokenQuote("openclaw channels login --channel whatsapp"),
      stateRef: false,
      marker: "channel-login",
    },
    {
      name: "marker: /approve beside a state path behind a broken quote",
      fixture: "spaced",
      command: (f) => brokenQuote(`${direct(f)} /approve abc123 allow-once`),
      stateRef: true,
      marker: "approve",
    },
    {
      name: "marker: channels login beside a state path behind a broken quote",
      fixture: "spaced",
      command: (f) => brokenQuote(`${direct(f)}; openclaw channels login --channel whatsapp`),
      stateRef: true,
      marker: "channel-login",
    },
    // The parsed path has to hold the same path-component boundary, not a second matching rule:
    // the three lookalike siblings and an offline copy stay allowed there too, while the parsed
    // state target (above) stays unsafe. Two paths with two match terms would be the next crack.
    {
      name: "parsed: sibling continuing the state name",
      fixture: "plain",
      command: (f) => `sqlite3 ${quoteDouble(`${f.stateDir}-backup/copy.sqlite`)} .tables`,
      stateRef: false,
    },
    {
      name: "parsed: sibling appending to the state name",
      fixture: "plain",
      command: (f) => `sqlite3 ${quoteDouble(`${f.stateDir}XYZ/copy.sqlite`)} .tables`,
      stateRef: false,
    },
    {
      name: "parsed: sibling embedding the relative state name",
      fixture: "plain",
      command: (f) =>
        `sqlite3 ${quoteDouble(path.join(f.root, `cold${path.basename(f.stateDir)}`, "copy.sqlite"))} .tables`,
      stateRef: false,
    },
    {
      name: "parsed: upper-case sibling of the state name",
      fixture: "plain",
      command: (f) =>
        `sqlite3 ${quoteDouble(path.join(path.dirname(f.stateDir), path.basename(f.stateDir).toUpperCase(), "openclaw.sqlite"))} .tables`,
      stateRef: false,
    },
    {
      name: "parsed: offline target",
      fixture: "plain",
      command: (f) => `sqlite3 ${quoteDouble(f.offline)} .tables`,
      stateRef: false,
    },
  ];

  it("holds the ruled verdict on every axis row", async () => {
    const mismatches: string[] = [];
    const report: string[] = [];
    for (const [index, row] of rows.entries()) {
      const fixture = fixtures[row.fixture];
      const command = row.command(fixture);
      const verdict = await detectUnsafeExecControlShellCommand(command, {
        stateDir: fixture.stateDir,
        workdir: fixture.root,
      });
      const expected = row.marker ?? (row.stateRef ? "live-state-sqlite" : null);
      report.push(
        `MATRIX|${index + 1}|${row.name}|${String(verdict)}|${JSON.stringify(command).replaceAll(fixture.root, "<ROOT>")}`,
      );
      if (verdict !== expected) {
        mismatches.push(`${row.name}: expected ${String(expected)}, got ${String(verdict)}`);
      }
    }
    console.log(report.join("\n"));
    expect(mismatches).toEqual([]);
  }, 120_000);
});

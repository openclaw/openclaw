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
    await expect(
      detectUnsafeExecControlShellCommand(
        nestedCommandSubstitution("sqlite3 /state/state/openclaw.sqlite", 11_000),
      ),
    ).resolves.toBe("live-state-sqlite");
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

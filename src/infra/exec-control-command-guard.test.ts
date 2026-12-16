import { describe, expect, it } from "vitest";
import {
  detectUnsafeExecControlShellCommand,
  rejectUnsafeExecControlShellCommand,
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
    ).resolves.toBe("incomplete-analysis");
    // No guarded command name in the raw text: the verdict stays "unknown".
    await expect(detectUnsafeExecControlShellCommand('echo hi "unterminated')).resolves.toBeNull();
  });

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

  it("rejects control bytes that hide later exec control commands", async () => {
    const command = "echo hi\v# ; /approve abc123 allow-once";

    await expect(detectUnsafeExecControlShellCommand(command)).resolves.toBe(
      "unsupported-control-character",
    );
    await expect(rejectUnsafeExecControlShellCommand(command)).rejects.toThrow(
      /unsupported control characters/,
    );
    await expect(detectUnsafeExecControlShellCommand("\vecho hi")).resolves.toBe(
      "unsupported-control-character",
    );
  });

  it.each([
    ['echo hi; openclaw channels login\n"', "channel-login", /interactive OpenClaw channel login/],
    ["ls !(*.txt); /approve abc allow-once", "approve", /exec cannot run \/approve/],
    [
      "echo ${${x%.*}##*/}; openclaw channels login",
      "channel-login",
      /interactive OpenClaw channel login/,
    ],
  ] as const)(
    "checks commands recovered from a partial parse: %s",
    async (command, kind, message) => {
      await expect(detectUnsafeExecControlShellCommand(command)).resolves.toBe(kind);
      await expect(rejectUnsafeExecControlShellCommand(command)).rejects.toThrow(message);
    },
  );

  it("leaves unrelated syntax errors to normal shell and approval handling", async () => {
    await expect(detectUnsafeExecControlShellCommand('echo hi\n"')).resolves.toBe(null);
  });

  it("keeps PowerShell CRLF commands eligible for control-command inspection", async () => {
    const ordinary = "Write-Output 1\r\nWrite-Output 2";
    const protectedCommand = "Write-Output 1\r\n/approve abc123 allow-once";

    await expect(
      detectUnsafeExecControlShellCommand(ordinary, { platform: "win32" }),
    ).resolves.toBe(null);
    await expect(
      detectUnsafeExecControlShellCommand(protectedCommand, { platform: "win32" }),
    ).resolves.toBe("approve");
    await expect(detectUnsafeExecControlShellCommand(ordinary)).resolves.toBe(
      "unsupported-control-character",
    );
    await expect(
      detectUnsafeExecControlShellCommand("Write-Output 1\ropenclaw channels login", {
        platform: "win32",
      }),
    ).resolves.toBe("unsupported-control-character");
  });

  it("distinguishes literal argument data from ambiguous shell source", async () => {
    await expect(
      detectUnsafeExecControlShellCommand("echo 'a\rb'", { platform: "win32" }),
    ).resolves.toBe("unsupported-control-character");
    for (const command of [
      String.raw`bash -c $'echo hi\v# ; /approve abc123 allow-once'`,
      "printf '%s' 'quoted'\r",
      "printf '%s' 'unterminated\v",
      "printf '%s' \"$HOME\f\"",
    ]) {
      await expect(detectUnsafeExecControlShellCommand(command)).resolves.toBe(
        "unsupported-control-character",
      );
    }
    for (const command of [
      String.raw`bash -c $'printf "a\rb"'`,
      String.raw`printf 'a\rb'`,
      String.raw`printf $'a\vb'`,
      "printf 'a\tb\n'",
      `printf '%s' 'a # /approve abc123 allow-once' "openclaw channels login"`,
      "echo ok # /approve abc123 allow-once",
      "cat <<'EOF'\n\t/approve abc123 allow-once\nopenclaw channels login\nEOF",
    ]) {
      await expect(detectUnsafeExecControlShellCommand(command)).resolves.toBe(null);
    }
  });

  it("inspects two nested shell wrappers and rejects a third", async () => {
    const wrap = (command: string) => `bash -c '${command.replaceAll("'", `'\\''`)}'`;

    await expect(
      detectUnsafeExecControlShellCommand(wrap(wrap("/approve abc123 allow-once"))),
    ).resolves.toBe("approve");
    await expect(detectUnsafeExecControlShellCommand(wrap(wrap("printf nested")))).resolves.toBe(
      null,
    );
    await expect(
      detectUnsafeExecControlShellCommand(
        wrap(wrap(String.raw`bash -c $'echo safe\v#; /approve abc123 allow-once'`)),
      ),
    ).resolves.toBe("incomplete-analysis");
  });

  it("inspects commands up to 128 KiB and rejects longer ones", async () => {
    const atLimit = "/approve abc123 allow-once #".padEnd(128 * 1024, "x");

    await expect(detectUnsafeExecControlShellCommand(atLimit)).resolves.toBe("approve");
    await expect(detectUnsafeExecControlShellCommand(`${atLimit}x`)).resolves.toBe(
      "incomplete-analysis",
    );
    await expect(rejectUnsafeExecControlShellCommand(`${atLimit}x`)).rejects.toThrow(
      /file tool or script file/,
    );
    await expect(
      detectUnsafeExecControlShellCommand(`echo${" ".repeat(128 * 1024)}\v#; /approve abc`),
    ).resolves.toBe("unsupported-control-character");
  });
});

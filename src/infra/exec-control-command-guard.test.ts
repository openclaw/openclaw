import { describe, expect, it } from "vitest";
import {
  detectUnsafeExecControlShellCommand,
  rejectUnsafeExecControlShellCommand,
} from "./exec-control-command-guard.js";

function nestedCommandSubstitution(inner: string, depth: number): string {
  return "$( ".repeat(depth) + inner + " )".repeat(depth);
}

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

  it.each([
    "[ a || sh -c 'openclaw channels login' ]",
    "[ a = ${HOME}# || openclaw channels login ]",
    "sh -c '[ a = $(printf x)# || /approve example deny ]'",
    "sh -c '[ a || /approve example deny ]'",
    'sh -c "true "$$"#;openclaw channels login"',
    "true =~ x; openclaw channels login ]",
    'sh -c $$";openclaw channels login"',
  ])("stops protected operations hidden in %s", async (command) => {
    await expect(rejectUnsafeExecControlShellCommand(command)).rejects.toThrow(
      /cannot (run|inspect)/,
    );
  });

  it("leaves unrelated syntax errors to normal shell and approval handling", async () => {
    await expect(detectUnsafeExecControlShellCommand('echo hi\n"')).resolves.toBe(null);
  });

  it.each(["openclaw channels login", "/approve example deny"])(
    "stops nested Git Bash controls on Windows: %s",
    async (control) => {
      const command =
        "& 'C:\\Program Files\\Git\\bin\\bash.exe' -c \"[ a || sh -c '" + control + "' ]\"";
      await expect(
        rejectUnsafeExecControlShellCommand(command, { platform: "win32" }),
      ).rejects.toThrow(/cannot (run|inspect)/);
    },
  );

  it("keeps PowerShell CRLF commands eligible for control-command inspection", async () => {
    const ordinary = "Write-Output 1\r\nWrite-Output 2";
    const protectedCommand = "Write-Output 1\r\n/approve abc123 allow-once";

    await expect(
      detectUnsafeExecControlShellCommand(ordinary, { platform: "win32" }),
    ).resolves.toBe(null);
    await expect(
      detectUnsafeExecControlShellCommand("Write-Output @('a', 'b') | ForEach-Object { $_ }", {
        platform: "win32",
      }),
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
    const heredoc = "cat - <<'EOF'\nhello\nEOF";
    await expect(detectUnsafeExecControlShellCommand(heredoc)).resolves.toBe(null);
    await expect(detectUnsafeExecControlShellCommand(`${heredoc} `)).resolves.toBe(
      "ambiguous-command",
    );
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
      'printf "%s" pid-$$ $"text"',
      "printf %s 'a'\\$x",
      "printf %s == x ]",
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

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

  it.each([
    ["cat - <<EOF\n$PWD\nEOF\n", null],
    ["cat - <<'EOF'\n$(openclaw channels login)\nEOF", null],
    ["cat - <<EOF\n  $(openclaw channels login)\nEOF", "channel-login"],
    ["cat - <<EOF\n$(openclaw >out channels login)\nEOF", "channel-login"],
    ["cat - <<EOF input && openclaw channels login\nline\nEOF", "channel-login"],
    ["cat - <<EOF input && printf ok && openclaw channels login\nline\nEOF", "channel-login"],
    ["cat - <<EOF input && && printf done\nline\nEOF", "ambiguous-command"],
    ["cat - <<EOF 123 && printf ok && /approve abc deny\nline\nEOF", "approve"],
    ['cat - <<EOF a"$arg" && printf ok && printf done\nline\nEOF', "ambiguous-command"],
    ["cat - <<EOF input && printf done\nline\nEOF ", "ambiguous-command"],
    ["bash -c 'cat - <<EOF\nhello\nEOF '", "ambiguous-command"],
    ["cat - <<EOF\n`/approve sample deny`\nEOF", "approve"],
    ["cat - <<EOF\nhello\nEOF ", "ambiguous-command"],
    ["cat - <<EOF\nhello\n EOF", "ambiguous-command"],
    ["cat - <<EOF\nhello\\\nEOF", "ambiguous-command"],
    ["cat - <<true && printf suffix\n\\\ntr\\\nue\nprintf done\ntrue", "ambiguous-command"],
    ["cat - <<-true && printf suffix\n\\\ntr\\\n\tue\nprintf done\ntrue", "ambiguous-command"],
    ["cat - <<EOF && printf suffix\nline$\\\n(printf data)\nEOF", "ambiguous-command"],
    ["cat - <<EOF && printf suffix\n\\\nline\\\n$(openclaw channels login)\nEOF", "channel-login"],
    ["cat - <<-EOF && printf suffix\n\\\n\t$(/approve sample deny)\nEOF", "approve"],
    ["cat - <<true\n\\\\\ntr\\\nue\nprintf done\ntrue", "ambiguous-command"],
    ["cat - <<true && printf suffix\n\\\\\ntr\\\nue\nprintf done\ntrue", "ambiguous-command"],
    ["cat <<true && printf suffix\n\\\ntr\\\nue\nprintf done\ntrue", "ambiguous-command"],
    ["cat <<EOF\n\\\nordinary\n$(printf OK)\nEOF", null],
    ["cat <<EOF\n\\\n$(openclaw channels login)\nEOF", "channel-login"],
    ["cat <<EOF\n\\\nEO\\\n$var\nEOF", "ambiguous-command"],
    ["cat <<-EOF\n\\\nordinary\nEOF", null],
    ["cat <<-EOF\n\\\nEO\\\n\tF\nprintf done\nEOF", "ambiguous-command"],
    ["cat <<EOF && printf suffix\n\\\\\n$(openclaw channels login)\nEOF", "channel-login"],
    ["cat <<'EOF' && printf suffix\n\\\n$(openclaw channels login)\nEOF", null],
    ["cat <<EOF && printf suffix\n\\\\\nordinary\nEOF\nnode reviewed.cjs 'part*'", null],
    ["cat - <<EOF && printf suffix\\\\\n\\\\\nordinary\nEOF\nnode reviewed.cjs 'part*'", null],
    [
      "cat - <<EOF && printf suffix\\\nword\n\\\\\nordinary\nEOF\nnode reviewed.cjs 'part*'",
      "ambiguous-command",
    ],
    ["cat - <<true\n\\\\\ntr\\\nx\nprintf done\ntrue", null],
  ] as const)("checks the heredoc body and exact marker in %s", async (command, expected) => {
    await expect(detectUnsafeExecControlShellCommand(command)).resolves.toBe(expected);
  });

  it.each([
    "cat - <<EOF\nhello\nEOF\nbash -c ''echo alpha beta''",
    "cat - <<EOF\nhello\nEOF\nnode -p 42",
    "cat - <<EOF extra.txt && printf done\nhello\nEOF",
    "cat - <<EOF extra.txt && printf first || printf second\nhello\nEOF",
    "cat - <<EOF\n\\\\\nhello\nEOF",
    "cat - <<EOF && printf suffix\n\\\\\nEO\\\nF\nprintf benign\nEOF\nprintf ''part*''",
  ])("keeps ambiguous Git Bash wrappers blocked on Windows: %s", async (script) => {
    await expect(
      detectUnsafeExecControlShellCommand(`bash.exe -c '${script}'`, { platform: "win32" }),
    ).resolves.toBe("ambiguous-command");
  });

  it.each([
    ["node.exe reviewed.cjs ''part*''", null],
    ["printf ''part?'' && bash -c ''openclaw channels login''", "channel-login"],
    ["printf ''part*'' && /approve abc deny", "approve"],
  ] as const)(
    "inspects PowerShell-quoted arguments after a Git Bash heredoc: %s",
    async (tail, kind) => {
      const command = "bash.exe -c 'echo one | cat | head\ncat - <<EOF\nheader\nEOF\n" + tail + "'";
      await expect(
        detectUnsafeExecControlShellCommand(command, { platform: "win32" }),
      ).resolves.toBe(kind);
    },
  );

  it("preserves ordinary Git Bash heredocs and recovers dashed POSIX payloads", async () => {
    await expect(
      detectUnsafeExecControlShellCommand("bash.exe -c 'cat <<EOF\nhello\nEOF'", {
        platform: "win32",
      }),
    ).resolves.toBe(null);
    await expect(
      detectUnsafeExecControlShellCommand("bash -c 'cat - <<EOF\nhello\nEOF'"),
    ).resolves.toBe(null);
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

  it.each([
    "bash.exe -c 'echo one | cat | head\ntrue && bash -c ''echo alpha beta'''",
    "bash.exe -c 'echo one | cat | head\nnode -p 1 && echo ok'",
    "bash.exe -c 'bash -c \"echo one | cat | head\ntrue && echo ok\"'",
    "bash.exe -c 'cat - <<EOF\nhello\nEOF\nnode -e ''console.log(42)'''",
  ])("keeps uncertain Windows wrapper boundaries blocked in %s", async (command) => {
    await expect(detectUnsafeExecControlShellCommand(command, { platform: "win32" })).resolves.toBe(
      "ambiguous-command",
    );
  });

  it("recovers next-line conditionals in POSIX wrappers and inspects the following command", async () => {
    const prefix = "bash -c 'echo one | cat | head\n";
    await expect(
      detectUnsafeExecControlShellCommand(prefix + "true && echo ok'"),
    ).resolves.toBeNull();
    await expect(
      detectUnsafeExecControlShellCommand(prefix + "openclaw channels login && echo ok'"),
    ).resolves.toBe("channel-login");
  });

  it.each([
    "Write-Output @('a', 'b') | ForEach-Object { $_ }",
    "bash.exe -c 'echo one | cat\ntrue && echo ok'",
    "bash.exe -c 'echo one | cat | head \\\n-n 1 && echo ok'",
  ])("allows unambiguous Windows pipelines in %s", async (command) => {
    await expect(
      detectUnsafeExecControlShellCommand(command, { platform: "win32" }),
    ).resolves.toBeNull();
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

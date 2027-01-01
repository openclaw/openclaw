import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMessageCliProgram, messageCliMocks } from "./message/command.test-support.js";

const runMessageAction = messageCliMocks.command;

function createProgram() {
  return createMessageCliProgram("telegram|discord");
}

describe("registerMessageCommands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(["message", "message read", "message member info"])(
    "points %s --help to channel-specific action discovery",
    async (command) => {
      const program = createProgram();
      const args = command.split(" ");
      const target = args.reduce(
        (parent, name) => parent.commands.find((child) => child.name() === name)!,
        program,
      );
      const writeOut = vi.fn<(text: string) => void>();
      target.configureOutput({ writeOut });

      await expect(program.parseAsync([...args, "--help"], { from: "user" })).rejects.toMatchObject(
        { code: "commander.helpDisplayed", exitCode: 0 },
      );

      const output = writeOut.mock.calls.flat().join("");
      expect(output).toContain("Supported actions vary by channel.");
      expect(output).toContain("openclaw channels capabilities");
      expect(runMessageAction).not.toHaveBeenCalled();
    },
  );

  it("rejects conflicting poll durations before dispatching a dry run", async () => {
    const args = [
      "message",
      "poll",
      "--channel",
      "telegram",
      "--target",
      "123",
      "--poll-question",
      "Lunch",
      "--poll-option",
      "A",
      "--poll-option",
      "B",
      "--poll-duration-seconds",
      "60",
      "--poll-duration-hours",
      "2",
      "--dry-run",
      "--json",
    ];
    await expect(createProgram().parseAsync(args, { from: "user" })).rejects.toMatchObject({
      machineOutput: "--poll-duration-hours and --poll-duration-seconds are mutually exclusive.",
    });
    expect(runMessageAction).not.toHaveBeenCalled();
  });

  it.each([
    ["2026-12-28T12:00:00.000Z", true],
    ["   ", false],
  ])(
    "warns and keeps end-time precedence when timeout gets both flags (until=%j)",
    async (until, warns) => {
      let stderr = "";
      const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderr += String(chunk);
        return true;
      });
      try {
        await createProgram().parseAsync(
          [
            "message",
            "timeout",
            "--channel",
            "discord",
            "--guild-id",
            "g",
            "--user-id",
            "u",
            "--duration-min",
            "5",
            "--until",
            until,
            "--dry-run",
            "--json",
          ],
          { from: "user" },
        );
      } finally {
        writeSpy.mockRestore();
      }
      expect(runMessageAction).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          action: "timeout",
          channel: "discord",
          durationMin: "5",
          until,
          dryRun: true,
          json: true,
        }),
        expect.anything(),
        expect.anything(),
      );
      expect(stderr).toBe(
        warns
          ? "warning: message timeout received both --duration-min and --until; using --until (--duration-min is ignored).\n"
          : "",
      );
    },
  );

  it("forwards the pinned resource id separately from the message id", async () => {
    await createProgram().parseAsync(
      [
        "message",
        "unpin",
        "--target",
        "conversation:123",
        "--message-id",
        "message-1",
        "--pinned-message-id",
        "resource-2",
        "--json",
      ],
      { from: "user" },
    );
    expect(runMessageAction).toHaveBeenCalledExactlyOnceWith(
      {
        target: "conversation:123",
        messageId: "message-1",
        pinnedMessageId: "resource-2",
        json: true,
        dryRun: false,
        verbose: false,
        accountId: undefined,
        action: "unpin",
      },
      expect.anything(),
      expect.anything(),
    );
  });

  it.each([undefined, "thread", "emoji", "sticker", "role", "channel", "member", "voice", "event"])(
    "shows message %s help without reporting a command failure",
    async (name) => {
      const program = createProgram();
      const message = program.commands.find((command) => command.name() === "message")!;
      const parent = name ? message.commands.find((command) => command.name() === name)! : message;
      const helpSpy = vi.spyOn(parent, "outputHelp").mockImplementation(() => {});
      const originalExitCode = process.exitCode;
      try {
        process.exitCode = undefined;
        await expect(
          program.parseAsync(["message", ...(name ? [name] : [])], { from: "user" }),
        ).resolves.toBe(program);
        expect(helpSpy).toHaveBeenCalledOnce();
        expect(process.exitCode).toBe(0);
        expect(runMessageAction).not.toHaveBeenCalled();
      } finally {
        process.exitCode = originalExitCode;
      }
    },
  );
});

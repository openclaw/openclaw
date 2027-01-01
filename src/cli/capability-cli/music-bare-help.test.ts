import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerMusicCapabilityCommands } from "./music.js";

describe("infer music help", () => {
  it.each(["", "help"])("prints help for infer music %s", async (subcommand) => {
    const previousExitCode = process.exitCode;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const program = new Command()
      .name("openclaw")
      .exitOverride()
      .configureOutput({
        writeOut: (text) => stdout.push(text),
        writeErr: (text) => stderr.push(text),
      });
    registerMusicCapabilityCommands(program.command("infer"));
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand ? ["infer", "music", subcommand] : ["infer", "music"],
        { from: "user" },
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw infer music [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stdout.join("")).toContain("providers");
      expect(stderr).toEqual([]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

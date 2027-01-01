import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerDirectoryCli } from "./directory-cli.js";

describe("directory groups help", () => {
  it.each(["", "help"])("prints help for directory groups %s", async (subcommand) => {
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
    registerDirectoryCli(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand ? ["directory", "groups", subcommand] : ["directory", "groups"],
        { from: "user" },
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw directory groups [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stdout.join("")).toContain("list");
      expect(stderr).toEqual([]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

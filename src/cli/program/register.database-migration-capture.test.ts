import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerDatabaseCommand } from "./register.database.js";

describe("database migration-capture help", () => {
  it.each(["", "help"])("prints help for database migration-capture %s", async (subcommand) => {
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
    registerDatabaseCommand(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand
          ? ["database", "migration-capture", subcommand]
          : ["database", "migration-capture"],
        { from: "user" },
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain(
        "Usage: openclaw database migration-capture [options] [command]",
      );
      expect(stdout.join("")).toContain("  help [command]");
      expect(stdout.join("")).toContain("capabilities");
      expect(stderr).toEqual([]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerEmbeddingCapabilityCommands } from "./embedding.js";

describe("infer embedding help", () => {
  it.each(["", "help"])("prints help for infer embedding %s", async (subcommand) => {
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
    registerEmbeddingCapabilityCommands(program.command("infer"));
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand ? ["infer", "embedding", subcommand] : ["infer", "embedding"],
        { from: "user" },
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw infer embedding [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stdout.join("")).toContain("create");
      expect(stderr).toEqual([]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

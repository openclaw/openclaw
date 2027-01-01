import { Command } from "commander";
import { expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => {
  const modules = new Set<string>();
  return {
    modules,
    mock(name: string, exportName: string) {
      modules.add(name);
      return {
        [exportName]: (capability: Command) => capability.command(name).description(name),
      };
    },
  };
});

vi.mock("../agents/auth-profiles.js", () => {
  throw new Error("Inference metadata must not import provider auth runtime");
});

vi.mock("./capability-cli/audio.js", () => loaded.mock("audio", "registerAudioCapabilityCommands"));
vi.mock("./capability-cli/embedding.js", () =>
  loaded.mock("embedding", "registerEmbeddingCapabilityCommands"),
);
vi.mock("./capability-cli/image.js", () => loaded.mock("image", "registerImageCapabilityCommands"));
vi.mock("./capability-cli/model.js", () => loaded.mock("model", "registerModelCapabilityCommands"));
vi.mock("./capability-cli/tts.js", () => loaded.mock("tts", "registerTtsCapabilityCommands"));
vi.mock("./capability-cli/video.js", () => loaded.mock("video", "registerVideoCapabilityCommands"));
// mock-isolation: the lazy-loading test records which domain modules load; real modules would load runtimes.
vi.mock("./capability-cli/music.js", () => loaded.mock("music", "registerMusicCapabilityCommands"));
vi.mock("./capability-cli/web.js", () => loaded.mock("web", "registerWebCapabilityCommands"));

it("keeps metadata and selected-domain help behind the inference import boundary", async () => {
  const { registerCapabilityCli } = await import("./capability-cli.js");
  for (const args of [
    ["infer", "list", "--json"],
    ["capability", "inspect", "--name", "image.generate", "--help"],
  ]) {
    const metadataProgram = new Command().enablePositionalOptions();
    await registerCapabilityCli(metadataProgram, ["node", "openclaw", ...args]);
    const capability = metadataProgram.commands.find((command) => command.name() === "infer");
    expect(capability?.commands.map((command) => command.name())).toEqual(["list", "inspect"]);
    expect(loaded.modules).toEqual(new Set());
  }

  await registerCapabilityCli(new Command(), [
    "node",
    "openclaw",
    "infer",
    "--log-level",
    "debug",
    "image",
    "providers",
  ]);

  expect(loaded.modules).toEqual(new Set(["image"]));
});

const allDomains = ["model", "image", "audio", "tts", "video", "music", "web", "embedding"];

it.each([
  { args: ["--", "infer", "--log-level", "debug", "image"], domains: allDomains },
  { args: ["--profile", "image", "infer", "list", "--help"], domains: [] },
  { args: ["capability", "--log-level=debug", "image", "--help"], domains: ["image"] },
])("preserves the command inventory for $args", async ({ args, domains }) => {
  const { registerCapabilityCli } = await import("./capability-cli.js");
  const program = new Command().enablePositionalOptions();
  await registerCapabilityCli(program, ["node", "openclaw", ...args]);
  const capability = program.commands.find((command) => command.name() === "infer");
  expect(capability?.commands.map((command) => command.name())).toEqual([
    "list",
    "inspect",
    ...domains,
  ]);
});

it.each([
  ["--log-level", "--help", "image"],
  ["--log-level=", "image", "--help"],
])("prints complete parent help when options precede the domain: %j", async (...args) => {
  const { registerCapabilityCli } = await import("./capability-cli.js");
  let output = "";
  const program = new Command()
    .name("openclaw")
    .enablePositionalOptions()
    .exitOverride()
    .configureOutput({ writeOut: (value) => (output += value) });
  await registerCapabilityCli(program, ["node", "openclaw", "infer", ...args]);
  await expect(program.parseAsync(["infer", ...args], { from: "user" })).rejects.toMatchObject({
    code: "commander.helpDisplayed",
    exitCode: 0,
  });
  for (const domain of allDomains) {
    expect(output).toContain(`${domain} `);
  }
});

it.each(["", "help"])("prints help for infer %s", async (subcommand) => {
  const { registerCapabilityCli } = await import("./capability-cli.js");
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
  await registerCapabilityCli(program, [
    "node",
    "openclaw",
    "infer",
    ...(subcommand ? [subcommand] : []),
  ]);
  try {
    process.exitCode = subcommand ? undefined : 1;
    const parsed = program.parseAsync(subcommand ? ["infer", subcommand] : ["infer"], {
      from: "user",
    });
    if (subcommand) {
      await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
    } else {
      await parsed;
      expect(process.exitCode).toBe(0);
    }
    expect(stdout.join("")).toContain("Usage: openclaw infer|capability [options] [command]");
    expect(stdout.join("")).toContain("  help [command]");
    expect(stderr).toEqual([]);
  } finally {
    process.exitCode = previousExitCode;
  }
});

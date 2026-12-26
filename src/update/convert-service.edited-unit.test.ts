import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { native } from "../daemon/service-definition-backup.mocks.test-support.js";
import { fixture } from "../daemon/service-definition-backup.test-support.js";
import * as service from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import { readSystemdDefinitionMutationCapability } from "../daemon/systemd-definition-mutation.js";
import { stageSystemdService } from "../daemon/systemd-install.js";
import { buildSystemdUnit } from "../daemon/systemd-unit.js";
import { stageReleaseService } from "./convert-service.js";

it.each([
  ["converted", ""],
  ["stage-failed", "previous definition was restored: Error: failed after staging"],
  ["custom-path", "service management skipped: non-default state dir or config path"],
  ["not-inspected", "daemon reload is pending"],
  ["quoted-path", ""],
  ["backup-section", ""],
  ["comment-backslash", ""],
  ["split-key", ""],
] as const)("changes only ExecStart in an edited systemd unit (%s)", async (outcome, refusal) => {
  const f = await fixture("linux");
  const runningRoot = path.join(f.env.HOME!, "lib/node_modules/openclaw");
  const entry = path.join(runningRoot, "dist/index.js");
  const launcher = path.join(f.env.OPENCLAW_STATE_DIR!, "git-install/openclaw-launcher.mjs");
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, "");
  await fs.writeFile(
    path.join(runningRoot, "package.json"),
    JSON.stringify({ name: "openclaw", version: "2026.12.12" }),
  );
  f.command.programArguments = ["/usr/bin/node", entry, "gateway", "%t/%n", "x20", f.env.HOME!];
  const edited = buildSystemdUnit(f.command)
    .replace(`%%t/%%n x20 ${f.env.HOME}`, "%t/%%n \\x20 %h")
    .replace("Description=OpenClaw Gateway", "Description=My gateway")
    .replace(
      "ExecStart=",
      `# mine\nIOAccounting=yes\nEnvironment=A=1 \\\n# why B\nB=2\nRestartStpes=5\nEnvironmentFile=/etc/my.env\nExecStart=\n${outcome === "comment-backslash" ? "# old \\\n" : ""}ExecStart${outcome === "split-key" ? " \\\n" : ""}=`,
    );
  const tail =
    outcome === "backup-section" ? `[X-Backup]\n${edited.match(/^ExecStart=.+$/mu)![0]}\n` : "";
  const original = (edited + tail)
    .replace(` ${entry} `, outcome === "quoted-path" ? ` '${entry}' ` : ` ${entry} `)
    .replaceAll("\n", "\r\n");
  // Only the entry token changes; %t, \x20 and %h stay as the operator wrote them.
  const converted = original
    .replace(outcome === "quoted-path" ? `'${entry}'` : entry, launcher)
    .replace("ExecStart \\\r\n=", "ExecStart=");
  await fs.writeFile(f.sourcePath, original);
  if (outcome === "not-inspected") {
    f.command.reloadPending = true;
  }
  vi.spyOn(service, "resolveGatewayService").mockReturnValue(
    createMockGatewayService({
      readCommand: native.command,
      stage: async (args) => {
        if (outcome === "custom-path") {
          const actual = await vi.importActual<typeof service>("../daemon/service.js");
          await actual.resolveGatewayService().stage(args);
          return;
        }
        await stageSystemdService(args);
        if (outcome === "stage-failed") {
          throw new Error("failed after staging");
        }
      },
    }),
  );
  const warn = vi.fn();
  const staged = stageReleaseService({ runningRoot, launcher, env: f.env, warn });
  if (!refusal) {
    await staged;
    expect(await fs.readFile(f.sourcePath, "utf8")).toBe(converted);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Service.RestartStpes contains an unrecognized setting."),
    );
  } else {
    await expect(staged).rejects.toThrow(refusal);
    if (outcome === "custom-path") {
      await expect(staged).rejects.not.toThrow("SERVICE_DEFINITION_UNKNOWN");
    }
    expect(await fs.readFile(f.sourcePath, "utf8")).toBe(original);
  }
});

it.skipIf(!process.geteuid)(
  "skips the refresh and leaves a foreign-owned systemd definition unchanged",
  async () => {
    const f = await fixture("linux");
    const runningRoot = path.join(f.env.HOME!, "lib/node_modules/openclaw");
    const entry = path.join(runningRoot, "dist/index.js");
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.writeFile(entry, "");
    await fs.writeFile(
      path.join(runningRoot, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.12.12" }),
    );
    f.command.programArguments = ["/usr/bin/node", entry, "gateway"];
    const original = buildSystemdUnit(f.command);
    await fs.writeFile(f.sourcePath, original);
    vi.spyOn(process, "geteuid").mockReturnValue(process.geteuid!() + 1);
    vi.spyOn(service, "resolveGatewayService").mockReturnValue(
      createMockGatewayService({
        readCommand: native.command,
        readDefinitionMutationCapability: ({ env }) =>
          readSystemdDefinitionMutationCapability(env ?? f.env),
        stage: async (args) => {
          await stageSystemdService(args);
        },
      }),
    );
    const warn = vi.fn();
    const launcher = path.join(f.env.OPENCLAW_STATE_DIR!, "git-install/openclaw-launcher.mjs");
    await stageReleaseService({ runningRoot, launcher, env: f.env, warn });
    expect(await fs.readFile(f.sourcePath, "utf8")).toBe(original);
    expect(warn).toHaveBeenCalledWith(
      "Sealed service definition left unchanged; it starts the new release.",
    );
  },
);

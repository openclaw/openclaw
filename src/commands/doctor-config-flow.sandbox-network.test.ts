import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import { runInitialConfigWriteHealth } from "../flows/doctor-health-contribution-runners.config.js";
import { prepareDoctorContext } from "./doctor-config-flow.test-support.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";
import { createDoctorPrompter } from "./doctor-prompter.js";

const confirm = vi.hoisted(() => vi.fn());
vi.mock("@clack/prompts", async (load) => ({
  ...(await load<typeof import("@clack/prompts")>()),
  confirm,
}));

it("persists only an explicitly confirmed Podman network acknowledgement", () =>
  withDoctorConfigPreflightHome(async (home) => {
    const network = "slirp4netns:allow_host_loopback=true";
    const configPath = await writeOpenClawConfig(home, {
      agents: {
        ownership: "explicit",
        defaults: { sandbox: { backend: "podman", docker: { network } } },
        entries: { main: {} },
      },
      gateway: { mode: "local" },
    });
    const before = await fs.readFile(configPath, "utf8");
    {
      await using unattended = await prepareDoctorContext(configPath);
      expect(await fs.readFile(configPath, "utf8")).toBe(before);
      expect(unattended.cfg.agents?.defaults?.sandbox?.dangerous_network_mode).toBeUndefined();
    }
    confirm.mockImplementation(({ message }) => message.includes("dangerous_network_mode=true?"));
    const tty = createCliTtyMock([process.stdin]);
    tty.set(true);
    const options = { repair: true };
    const prompter = createDoctorPrompter({
      options,
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    });
    tty.restore();
    await using ctx = await prepareDoctorContext(configPath, { options, prompter });
    await runInitialConfigWriteHealth(ctx);
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(saved.agents.defaults.sandbox).toEqual({
      backend: "podman",
      docker: { network },
      dangerous_network_mode: true,
    });
  }));

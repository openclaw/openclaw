import type { Mock } from "vitest";
import { vi } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";

export const terminalNoteMock: Mock<(...args: unknown[]) => unknown> = vi.fn();

vi.mock("../../packages/terminal-core/src/note.js", () => ({
  note: (...args: unknown[]) => terminalNoteMock(...args),
}));

export async function loadDoctorCommandForTest(params?: { unmockModules?: string[] }) {
  vi.resetModules();
  vi.doMock("../../packages/terminal-core/src/note.js", () => ({
    note: (...args: unknown[]) => terminalNoteMock(...args),
  }));
  for (const modulePath of params?.unmockModules ?? []) {
    vi.doUnmock(modulePath);
  }
  await import("./doctor-maintenance.js");
  await import("./doctor-config-flow.js");
  await import("../flows/doctor-health.js");
  const { resolveDoctorContributionHealthChecks } =
    await import("../flows/doctor-health-contributions.js");
  await resolveDoctorContributionHealthChecks();
  const { doctorCommand } = await import("./doctor.js");
  terminalNoteMock.mockClear();
  return doctorCommand;
}

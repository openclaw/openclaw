import { expect, it, vi } from "vitest";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { NewSessionTerminalHost } from "./terminal-start-view.tsx";

registerNewSessionSetupEnglish();

it("gives a recovery path when no devices are listed for the native CLI", () => {
  const view = mountSolid(() => (
    <NewSessionTerminalHost
      params={{ hosts: [], hostId: "", submitting: false, onSelect: vi.fn() }}
    />
  ));
  expect(view.getByRole("status").textContent).toBe(
    "No devices are listed for this CLI. Install it on the Gateway host or connect a device with CLI access, then reconnect to the Gateway.",
  );
  expect(view.queryByRole("combobox")).toBeNull();
});

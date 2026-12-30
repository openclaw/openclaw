import { afterEach, expect, it, vi } from "vitest";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createDraftFixture, resetSubmissionMocks } from "./draft-submission-flow.test-support.ts";
import { createNewSessionRouteData } from "./location.test-support.ts";
import { NewSessionTerminalHostChip } from "./terminal-start-view.tsx";

registerNewSessionSetupEnglish();
afterEach(resetSubmissionMocks);

it("gives a recovery path when no devices are listed for the native CLI", () => {
  const { context, gateway, place } = createDraftFixture();
  const view = mountSolid(() => (
    <NewSessionTerminalHostChip
      params={{
        context,
        data: { ...createNewSessionRouteData(), terminalHosts: [] },
        gateway,
        place,
        submitting: false,
        pendingPlacement: false,
        onConnectMachine: vi.fn(),
        onNavigate: vi.fn(),
        onFocusComposer: vi.fn(),
        onChange: vi.fn(),
      }}
    />
  ));
  expect(view.getByRole("status").textContent).toBe(
    "No devices are listed for this CLI. Install it on the Gateway host or connect a device with CLI access, then reconnect to the Gateway.",
  );
  expect(view.queryByRole("button")).toBeNull();
});

/* @vitest-environment jsdom */
import { expect, it } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { PageErrorAlert } from "./page-error-alert.tsx";

it.each([
  undefined,
  "Unknown error",
  "Error",
  "",
  "Plugin couldn’t start",
  "TypeError: cannot read undefined",
  "password=fixture-secret",
  "failure\n    at synthetic:10",
  '{"error":"raw body"}',
])("omits the details action without a safe specific cause (%s)", (cause) => {
  const view = mountSolid(() => (
    <PageErrorAlert
      outcome="Plugin couldn’t start"
      cause={cause}
      context={[{ label: "Plugin", value: "Calendar Plus" }]}
    />
  ));
  expect(view.getByRole("alert").textContent).toBe("Plugin couldn’t start");
  expect(view.queryByRole("button")).toBeNull();
  expect(view.container.querySelector("openclaw-modal-dialog")).toBeNull();
  view.unmount();
});

import { expect, it, onTestFinished } from "vitest";
import { userEvent } from "vitest/browser";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import "../../lib/toast-host.tsx";
import { createRenderedPage, liveSessions, sessionRow } from "./sessions-page.test-support.ts";

it("archives only eligible sessions in a mixed selection and lets the user undo", async () => {
  const rows = [sessionRow("main"), sessionRow("one"), sessionRow("two"), sessionRow("three")];
  const { context, request, sessions } = liveSessions({
    "sessions.list": () => sessionsResult(rows, 1),
  });
  const view = await createRenderedPage(context, sessionsResult(rows, 1), "all");
  const toast = document.createElement("openclaw-toast-host");
  document.body.append(toast);
  onTestFinished(() => {
    view.remove();
    sessions.dispose();
    toast.remove();
  });
  await userEvent.click(view.querySelector<HTMLButtonElement>(".sessions-select")!);
  await userEvent.click(view.querySelector<HTMLButtonElement>(".sessions-selection__all")!);
  await userEvent.click(view.querySelector<HTMLButtonElement>(".sessions-selection__archive")!);
  await expect.poll(() => toast.textContent).toContain("Archived 3 sessions");
  expect(view.result?.sessions.map((row) => row.key)).toContain(rows[0]!.key);
  await userEvent.click(toast.querySelector<HTMLButtonElement>(".app-toast__action")!);
  await expect.poll(() => toast.querySelector(".app-toast")).toBeNull();
  await expect
    .poll(() => view.result?.sessions.map((row) => row.key))
    .toEqual(rows.map((row) => row.key));
  expect(request.mock.calls.some(([method]) => method === "sessions.patchMany")).toBe(false);
});

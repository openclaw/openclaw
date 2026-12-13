/* @vitest-environment jsdom */
import { createSignal, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { InviteForm } from "./invite-form.tsx";
import { createPeopleMotion } from "./people-motion.ts";
import { renderedPickers } from "./role-picker.test-support.tsx";
import type { Role } from "./types.ts";

// mock-isolation: the Control UI picker's menu is replaced by a select with the same selection contract.
vi.mock("../../components/solid/select-picker.tsx", async () => ({
  Picker: (await import("./role-picker.test-support.tsx")).TestPicker,
}));

type RoleSandboxReadiness = Extract<Role, { defined: true }>["sandbox"];

const guest = (sandbox?: RoleSandboxReadiness): Role => ({
  name: "guest",
  defined: true,
  sessions: "view",
  admin: false,
  requiresSandbox: true,
  ...(sandbox ? { sandbox } : {}),
});
const operator: Role = {
  name: "operator",
  defined: true,
  sessions: "write",
  admin: false,
  requiresSandbox: false,
};

const picker = () => renderedPickers.at(-1)!;

it("blocks inviting to a role whose sandbox cannot start and offers to ask OpenClaw", () => {
  const onCreate = vi.fn();
  const [status, setStatus] = createSignal<"idle" | "asking" | "asked" | "failed">("idle");
  const setup = { status, ask: vi.fn(), checkAgain: vi.fn() };
  let setReadiness!: (value: RoleSandboxReadiness | undefined) => void;
  const { container } = mountSolid(() => {
    const [readiness, update] = createSignal<RoleSandboxReadiness | undefined>({
      ready: false,
      reason: "image_missing",
      backend: "docker",
      image: "openclaw-sandbox:trixie-slim",
      doctorBuilds: true,
    });
    setReadiness = update;
    return (
      <InviteForm
        motion={createPeopleMotion()}
        roles={[operator, guest(readiness())]}
        disabled={false}
        onCreate={onCreate}
        sandboxSetup={setup}
      />
    );
  });
  flush();
  const notice = () => container.querySelector(".ocid-access__role-notice[role=status]");
  expect(notice()?.textContent).toContain(
    "The guest role needs a sandbox. The image this role needs to start its sandbox is missing.",
  );
  // The page names no commands or docs detour; setup goes to the owner's agent.
  expect(notice()?.textContent).not.toMatch(/openclaw (doctor|config)|--fix|docker build/);
  expect(notice()?.querySelector("a")).toBeNull();
  const button = (name: string) =>
    [...notice()!.querySelectorAll("button")].find((candidate) => candidate.textContent === name);
  button("Ask OpenClaw to set it up")!.click();
  expect(setup.ask).toHaveBeenCalledWith([expect.objectContaining({ name: "guest" })]);
  setStatus("asked");
  flush();
  expect(notice()?.textContent).toContain(
    "OpenClaw is working on this in the chat beside this page",
  );
  button("Check again")!.click();
  expect(setup.checkAgain).toHaveBeenCalledOnce();
  setStatus("idle");
  flush();
  expect(picker().options.find((option) => option.value === "guest")).toMatchObject({
    disabled: true,
    description: expect.stringContaining("Required sandbox unavailable"),
  });
  expect(picker().value).toBe("operator");
  picker().onChange("guest");
  flush();
  expect(picker().value).toBe("operator");

  setReadiness({ ready: false, reason: "engine_unavailable", backend: "podman" });
  flush();
  expect(notice()?.textContent).toContain("OpenClaw can’t check this role’s sandbox with Podman.");

  setReadiness({ ready: true });
  flush();
  expect(notice()).toBeNull();
  expect(picker().options.find((option) => option.value === "guest")?.disabled).toBe(false);
  picker().onChange("guest");
  flush();
  expect(picker().value).toBe("guest");

  // A chosen role that stops being grantable stays chosen and blocks submission, never
  // silently becoming another role.
  const submit = () => container.querySelector<HTMLButtonElement>("button[type=submit]")!;
  const email = container.querySelector<HTMLInputElement>('input[type="email"]')!;
  email.value = "guest@example.test";
  email.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  expect(submit().disabled).toBe(false);
  setReadiness({ ready: false, reason: "engine_unavailable", backend: "docker" });
  flush();
  expect(picker().value).toBe("guest");
  expect(submit().disabled).toBe(true);
  setReadiness({ ready: true });
  flush();

  // An unverifiable backend, or People data without readiness, does not block the role.
  setReadiness({ ready: null, backend: "ssh" });
  flush();
  expect(notice()).toBeNull();
  setReadiness(undefined);
  flush();
  expect(notice()).toBeNull();
  expect(picker().value).toBe("guest");
});

it("disables invite creation when every member role is waiting on its sandbox", () => {
  const { container } = mountSolid(() => (
    <InviteForm
      motion={createPeopleMotion()}
      roles={[
        guest({
          ready: false,
          reason: "image_missing",
          backend: "docker",
          image: "registry.example.test/sandbox:1",
          doctorBuilds: false,
        }),
      ]}
      disabled={false}
      onCreate={vi.fn()}
    />
  ));
  flush();
  expect(picker().disabled).toBe(true);
  expect(container.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(true);
  expect(container.textContent).toContain(
    "The image this role needs to start its sandbox is missing.",
  );
  // Without an owner's setup handoff (read-only), the notice offers no action.
  expect(container.querySelector(".ocid-access__sandbox-notice button")).toBeNull();
});

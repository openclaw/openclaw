import { createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { CloudWorkerEnvironmentSheet } from "./cloud-worker-snapshot-rows.tsx";
import { snapshotListFixture } from "./cloud-worker-snapshots.test-support.ts";

vi.mock("./cloud-worker-repository-machine.tsx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cloud-worker-repository-machine.tsx")>()),
  CloudWorkerRepositoryMachine: () => null,
}));

registerEnglishCatalog(registerSettingsEnglish);

it("blocks Rebuild activation during a read without natively disabling an eligible button", async () => {
  const source = snapshotListFixture();
  const onRebuild = vi.fn();
  const [phase, setPhase] = createSignal<
    "ready" | "read" | "mutation" | "missing-root" | "missing-profile" | "unavailable"
  >("ready");
  mountSolid(() => (
    <CloudWorkerEnvironmentSheet
      environment={{
        key: "github.com/acme/app",
        label: "github.com/acme/app",
        images: [
          {
            ...source.images[0]!,
            projectRoot: phase() === "missing-root" ? undefined : "/projects/app",
          },
        ],
        workers: [],
      }}
      profiles={phase() === "missing-profile" ? [] : source.profiles}
      snapshotsKnown
      busy={phase() === "mutation"}
      refreshing={phase() !== "ready" && phase() !== "mutation"}
      destroying={false}
      canCall={(method) => method === "environments.prepare" && phase() !== "unavailable"}
      deleteReason={() => null}
      onRebuild={onRebuild}
      onDestroy={vi.fn()}
      onMutate={vi.fn()}
      onRecover={vi.fn()}
    />
  ));
  const rebuild = page.getByRole("button", { name: "Rebuild", exact: true });
  await userEvent.keyboard("{Tab}");
  await expect.element(rebuild).toHaveFocus();

  setPhase("read");
  flush();
  await expect.element(rebuild).toHaveFocus();
  await expect.element(rebuild).toHaveAttribute("aria-disabled", "true");
  expect(rebuild.element().matches(":disabled")).toBe(false);
  await userEvent.keyboard("{Enter} ");
  await rebuild.click({ force: true });
  expect(onRebuild).not.toHaveBeenCalled();

  for (const reason of ["mutation", "missing-root", "missing-profile", "unavailable"] as const) {
    setPhase(reason);
    flush();
    expect(rebuild.element().matches(":disabled")).toBe(true);
  }
  setPhase("ready");
  flush();
  await rebuild.click();
  expect(onRebuild).toHaveBeenCalledExactlyOnceWith("linux-build", "/projects/app");
});

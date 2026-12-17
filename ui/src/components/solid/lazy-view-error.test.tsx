/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import * as recovery from "../../app/stale-chunk-reload.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { StaleChunkLazyError } from "./lazy-view-error.tsx";

afterEach(() => {
  vi.restoreAllMocks();
});

it("resets directly on retry for non-stale errors without probing reload", async () => {
  const reload = vi.spyOn(recovery, "retryStaleChunkReloadWhenReachable");
  const reset = vi.fn();
  const view = mountSolid(() => (
    <StaleChunkLazyError error={new Error("Temporary failure")} reset={reset} />
  ));
  await waitForSolid(() => expect(view.getByRole("button")).toBeDefined());
  view.getByRole("button").click();
  expect(reload).not.toHaveBeenCalled();
  expect(reset).toHaveBeenCalledOnce();
});

it("cancels stale recovery on dispose when cancelOnDispose is enabled", async () => {
  const cancel = vi.spyOn(recovery, "cancelStaleChunkRecovery");
  const view = mountSolid(() => (
    <StaleChunkLazyError
      error={new TypeError("Failed to fetch dynamically imported module")}
      reset={vi.fn()}
      cancelOnDispose
    />
  ));
  await waitForSolid(() => expect(view.getByRole("button")).toBeDefined());
  view.unmount();
  expect(cancel).toHaveBeenCalledOnce();
});

it("shows pendingFallback while retrying and resets when reload fails if resetOnReloadFailure is set", async () => {
  const deferred = Promise.withResolvers<boolean>();
  const reload = vi
    .spyOn(recovery, "retryStaleChunkReloadWhenReachable")
    .mockImplementation(() => deferred.promise);
  const reset = vi.fn();
  const view = mountSolid(() => (
    <StaleChunkLazyError
      error={new TypeError("Failed to fetch dynamically imported module")}
      reset={reset}
      resetOnReloadFailure
      trackRetrying
      pendingFallback={<span>Recovering chunk...</span>}
    />
  ));
  await waitForSolid(() => expect(view.getByRole("button")).toBeDefined());
  view.getByRole("button").click();
  await waitForSolid(() => expect(view.container.textContent).toContain("Recovering chunk..."));
  expect(reload).toHaveBeenCalledOnce();
  expect(reset).not.toHaveBeenCalled();

  deferred.resolve(false);
  await waitForSolid(() => expect(reset).toHaveBeenCalledOnce());
  await waitForSolid(() => expect(view.getByRole("button")).toBeDefined());
});

it("blocks reload via active-guard unmount and captureCanReload predicate", async () => {
  let capturedPredicate: (() => boolean) | undefined;
  vi.spyOn(recovery, "retryStaleChunkReloadWhenReachable").mockImplementation(async (deps) => {
    capturedPredicate = deps?.canReload;
    return false;
  });
  const reset = vi.fn();
  let setScope!: (next: string) => void;
  const view = mountSolid(() => {
    const [scope, updateScope] = createSignal("a");
    setScope = updateScope;
    return (
      <StaleChunkLazyError
        error={new TypeError("Failed to fetch dynamically imported module")}
        reset={reset}
        captureCanReload={() => {
          const initial = scope();
          return () => scope() === initial;
        }}
      />
    );
  });
  await waitForSolid(() => expect(view.getByRole("button")).toBeDefined());
  view.getByRole("button").click();
  await waitForSolid(() => expect(capturedPredicate).toBeDefined());
  expect(capturedPredicate?.()).toBe(true);

  setScope("b");
  flush();
  expect(capturedPredicate?.()).toBe(false);

  setScope("a");
  flush();
  expect(capturedPredicate?.()).toBe(true);

  view.unmount();
  expect(capturedPredicate?.()).toBe(false);
  expect(reset).not.toHaveBeenCalled();
});

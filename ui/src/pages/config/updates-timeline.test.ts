/* @vitest-environment jsdom */
import { createMemo, createRoot, createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { client } from "../../app/overlays-access.test-support.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createUpdateRunFixture } from "../../test-helpers/update-run.ts";
import { createUpdateHistory } from "./updates-timeline.tsx";

it("renders live progress without rereading history until the run settles", async () => {
  const request = vi.fn(async () => ({ runs: [] }));
  const initial = createUpdateRunFixture();
  const [run, publish] = createSignal(initial);
  const { dispose: cleanup, rows } = createRoot((dispose) => {
    const history = createUpdateHistory({
      client: client(request),
      get latestRun() {
        return run();
      },
      full: false,
    });
    return { dispose, rows: createMemo(history, { loadingValue: [] }) };
  });
  try {
    await waitForSolid(() => expect(rows()[0]?.run).toBe(initial));
    for (let i = 1; i <= 20; i++) {
      const progress = { ...initial, updatedAtMs: initial.updatedAtMs + i };
      publish(progress);
      flush();
    }
    await waitForSolid(() => expect(rows()[0]?.run).toBe(run()));
    expect(request).toHaveBeenCalledTimes(1);
    publish({ ...run(), phase: "finished", status: "succeeded" });
    await waitForSolid(() => expect(rows()[0]?.run.status).toBe("succeeded"));
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    cleanup();
  }
});

it("keeps only the current client's history across running IDs and access changes", async () => {
  const [run, publish] = createSignal(createUpdateRunFixture());
  const pending = () => createDeferred<{ runs: ReturnType<typeof run>[] }>();
  const previousClient = pending();
  const previousRun = pending();
  const current = pending();
  const first = vi.fn(() => previousClient.promise);
  const next = vi.fn(() => current.promise).mockReturnValueOnce(previousRun.promise);
  const [owner, connect] = createSignal<ReturnType<typeof client> | null>(client(first));
  const { dispose: cleanup, ids } = createRoot((dispose) => {
    const history = createUpdateHistory({
      get client() {
        return owner();
      },
      get latestRun() {
        return run();
      },
      full: false,
    });
    const rows = createMemo(history, { loadingValue: [] });
    return { dispose, ids: () => rows().map((row) => row.run.runId) };
  });
  try {
    await waitForSolid(() => expect(first).toHaveBeenCalledTimes(1));
    connect(client(next));
    await waitForSolid(() => expect(next).toHaveBeenCalledTimes(1));
    publish(createUpdateRunFixture({ runId: "second" }));
    await waitForSolid(() => expect(next).toHaveBeenCalledTimes(2));
    current.resolve({ runs: [createUpdateRunFixture({ runId: "fresh" })] });
    await waitForSolid(() => expect(ids()).toEqual(["second", "fresh"]));
    previousRun.resolve({ runs: [createUpdateRunFixture({ runId: "old-run" })] });
    previousClient.resolve({ runs: [createUpdateRunFixture({ runId: "old-client" })] });
    await Promise.all([previousRun.promise, previousClient.promise]);
    flush();
    expect(ids()).toEqual(["second", "fresh"]);
    connect(null);
    await waitForSolid(() => expect(ids()).toEqual(["second"]));
    expect(next).toHaveBeenCalledTimes(2);
  } finally {
    cleanup();
  }
});

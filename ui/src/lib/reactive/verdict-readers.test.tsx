/* @vitest-environment jsdom */
import { render } from "@solidjs/web";
import { createMemo, isPending, latest, Loading } from "solid-js";
import { expect, it } from "vitest";

it("settles a reader that asks latest and isPending of one flight while awaiting another", async () => {
  let runs = 0;
  let resolveOther!: () => void;
  const other = createMemo(
    () =>
      new Promise<number>((resolve) => {
        resolveOther = () => resolve(1);
      }),
  );
  const read = createMemo(() => Promise.resolve<Error | undefined>(undefined));
  const dispose = render(
    () => (
      <Loading fallback="loading">
        {(() => {
          runs++;
          other();
          latest(read);
          return isPending(read) ? "pending" : "ready";
        })()}
      </Loading>
    ),
    document.createElement("div"),
  );

  resolveOther();
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  dispose();

  expect(runs).toBeLessThan(10);
});

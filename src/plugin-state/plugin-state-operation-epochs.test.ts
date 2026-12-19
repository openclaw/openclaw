import { expect, it } from "vitest";
import {
  beginPluginStateMutation,
  capturePluginStateEpochs,
  capturePluginStateMutationSettlement,
} from "./plugin-state-operation-epochs.js";
import { PluginStateOperationInvalidatedError } from "./plugin-state-operation-error.js";

const first = { pluginId: "example", namespace: "first" };
const second = { pluginId: "example", namespace: "second" };

it("shares the captured wait for a namespace without including later writes", async () => {
  const key = "shared-settlement";
  const initial = beginPluginStateMutation(key, [first], "command");
  const next = beginPluginStateMutation(key, [first], "command");
  const before = capturePluginStateMutationSettlement(key, [first]);
  const last = beginPluginStateMutation(key, [first], "command");
  try {
    expect(initial.ready).toBeUndefined();
    expect(before).toBeDefined();
    expect(last.ready).toBe(before);
    expect(capturePluginStateMutationSettlement(key, [first])).not.toBe(before);
    initial.finish();
    await next.ready;
    next.finish();
    await before;
    expect(capturePluginStateMutationSettlement(key, [first])).toBeDefined();
  } finally {
    initial.finish();
    next.finish();
    last.finish();
  }
  expect(capturePluginStateMutationSettlement(key, [first])).toBeUndefined();
});

it("keeps earlier waits local when a multi-namespace write finishes out of order", async () => {
  const key = "independent-settlement";
  const left = beginPluginStateMutation(key, [first], "command");
  const right = beginPluginStateMutation(key, [second], "command");
  const both = beginPluginStateMutation(key, [first, second, first], "command");
  try {
    const firstWait = capturePluginStateMutationSettlement(key, [first]);
    const secondWait = capturePluginStateMutationSettlement(key, [second]);
    const settled: string[] = [];
    void firstWait?.then(() => settled.push("first"));
    void secondWait?.then(() => settled.push("second"));
    void both.ready?.then(() => settled.push("both"));
    both.finish();
    right.finish();
    await secondWait;
    expect(settled).toEqual(["second"]);
    expect(capturePluginStateMutationSettlement(key, [second])).toBeUndefined();
    expect(capturePluginStateMutationSettlement(key, [first])).toBe(firstWait);
    left.finish();
    await Promise.all([firstWait, both.ready]);
    expect(settled.toSorted()).toEqual(["both", "first", "second"]);
  } finally {
    left.finish();
    right.finish();
    both.finish();
  }
});

it("invalidates receipts for a foreign pending write even after it finishes", () => {
  const key = "receipt-settlement";
  const own = beginPluginStateMutation(key, [first]);
  const current = capturePluginStateEpochs(key, [first], own.token);
  current();
  const foreign = beginPluginStateMutation(key, [first], "command");
  const during = capturePluginStateEpochs(key, [first], own.token);
  foreign.finish();
  own.finish();
  expect(current).toThrow(PluginStateOperationInvalidatedError);
  expect(during).toThrow(PluginStateOperationInvalidatedError);
  expect(capturePluginStateMutationSettlement(key, [first])).toBeUndefined();
});

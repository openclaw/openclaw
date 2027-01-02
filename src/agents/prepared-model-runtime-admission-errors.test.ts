import { expect, it } from "vitest";
import { PluginInventoryRetiredError } from "../plugins/plugin-instance-error.js";
import {
  isPreparedModelRuntimePublicationOnlyRetiredByShutdownError,
  isPreparedModelRuntimePublicationOnlySupersededError,
  PreparedModelRuntimePublicationSupersededError,
  PreparedModelRuntimeRefreshCancelledError,
  PreparedModelRuntimeSupersededBeforeRequestError,
  preparedModelRuntimeSupersededBeforeRequest,
} from "./prepared-model-runtime-admission-errors.js";

it("continues an attempt whose plugin inventory retired before its request", () => {
  const retired = new PluginInventoryRetiredError();
  const refresh = preparedModelRuntimeSupersededBeforeRequest(retired);
  expect(refresh).toBeInstanceOf(PreparedModelRuntimeSupersededBeforeRequestError);
  expect(refresh?.cause).toBe(retired);
});

it("still continues a superseded runtime publication before its request", () => {
  expect(
    preparedModelRuntimeSupersededBeforeRequest(
      new PreparedModelRuntimePublicationSupersededError("publication superseded"),
    ),
  ).toBeInstanceOf(PreparedModelRuntimeSupersededBeforeRequestError);
});

it("does not treat a cancellation or other failure as a superseded runtime", () => {
  expect(
    preparedModelRuntimeSupersededBeforeRequest(
      new DOMException("This operation was aborted", "AbortError"),
    ),
  ).toBeUndefined();
  expect(
    preparedModelRuntimeSupersededBeforeRequest(new Error("tool setup failed")),
  ).toBeUndefined();
});

it("recognizes a shutdown retirement through wrappers and keeps independent failures", () => {
  const cancelled = new PreparedModelRuntimeRefreshCancelledError("stopped for shutdown");
  const superseded = new PreparedModelRuntimePublicationSupersededError("publication superseded");
  const abort = (cause: unknown) =>
    Object.assign(new Error("aborted", { cause }), { name: "AbortError" });
  const cyclic = new Error("cyclic");
  cyclic.cause = cyclic;

  for (const retired of [
    cancelled,
    superseded,
    abort(cancelled),
    abort(abort(superseded)),
    new AggregateError([abort(cancelled), superseded]),
    Object.assign(new Error("coded"), { code: superseded.code }),
  ]) {
    expect(isPreparedModelRuntimePublicationOnlyRetiredByShutdownError(retired)).toBe(true);
  }
  for (const failure of [
    new Error("tool setup failed"),
    abort(new Error("aborted")),
    abort(undefined),
    new DOMException("This operation was aborted", "AbortError"),
    new AggregateError([]),
    new AggregateError([abort(cancelled), new Error("cleanup failed")]),
    new Error("failed", { cause: new AggregateError([superseded, new Error("cleanup failed")]) }),
    cyclic,
    "stopped for shutdown",
    undefined,
  ]) {
    expect(isPreparedModelRuntimePublicationOnlyRetiredByShutdownError(failure)).toBe(false);
  }
  expect(isPreparedModelRuntimePublicationOnlySupersededError(abort(superseded))).toBe(true);
  expect(isPreparedModelRuntimePublicationOnlySupersededError(abort(cancelled))).toBe(false);
});

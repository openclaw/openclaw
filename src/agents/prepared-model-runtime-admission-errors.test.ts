import { expect, it } from "vitest";
import { PluginInventoryRetiredError } from "../plugins/plugin-instance-error.js";
import {
  PreparedModelRuntimePublicationSupersededError,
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

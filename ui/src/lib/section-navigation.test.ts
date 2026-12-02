/* @vitest-environment jsdom */

import { createEffect, createRoot, createSignal, flush } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../test-helpers/application-context-fixtures.ts";
import {
  createAutomationsListSource,
  forgetAutomationsLocation,
  rememberAutomationsLocation,
  automationsListItems,
  automationsLocation,
  type SectionLocation,
} from "./section-navigation.ts";

afterEach(() => {
  forgetAutomationsLocation();
  flush();
});

it("retains one location through reconnect, but not a changed identity or Gateway scope", () => {
  const { gateway } = createApplicationGateway(
    createApplicationGatewaySnapshot({ phase: "connected", selfUser: { id: "reader" } }),
  );
  const location: SectionLocation = { route: "cron", options: { search: "?job=garden" } };
  rememberAutomationsLocation(gateway, location);
  expect(automationsLocation(gateway)).toBeNull();
  flush();
  gateway.snapshot.phase = "reconnecting";
  gateway.snapshot.selfUser = undefined;
  expect(automationsLocation(gateway)).toBe(location);
  gateway.snapshot.phase = "connected";
  gateway.snapshot.selfUser = { id: "replacement" };
  expect(automationsLocation(gateway)).toBeNull();
  rememberAutomationsLocation(gateway, location);
  flush();
  Object.assign(gateway, { connectionRevision: 1 });
  expect(automationsLocation(gateway)).toBeNull();

  rememberAutomationsLocation(gateway, location);
  flush();
  const other = createApplicationGateway().gateway;
  expect(automationsLocation(other)).toBeNull();
  rememberAutomationsLocation(other, location);
  flush();
  expect(automationsLocation(other)).toBe(location);
  expect(automationsLocation(gateway)).toBeNull();
});

it("does not republish equal locations, and clears before the next selection", () => {
  const { gateway } = createApplicationGateway();
  const changed = vi.fn();
  const stop = createRoot((dispose) => {
    createEffect(() => automationsLocation(gateway), changed);
    return dispose;
  });
  onTestFinished(stop);
  flush();
  const location: SectionLocation = {
    route: "cron",
    options: { search: "?job=garden", pathname: "/automations", hash: "#first" },
  };
  rememberAutomationsLocation(gateway, location);
  flush();
  const calls = changed.mock.calls.length;
  rememberAutomationsLocation(gateway, {
    ...location,
    options: { ...location.options, hash: "#ignored" },
  });
  flush();
  expect(changed).toHaveBeenCalledTimes(calls);
  expect(automationsLocation(gateway)).toBe(location);
  forgetAutomationsLocation();
  expect(automationsLocation(gateway)).toBe(location);
  flush();
  expect(automationsLocation(gateway)).toBeNull();
  forgetAutomationsLocation();
  flush();
  expect(changed).toHaveBeenCalledTimes(calls + 1);
  rememberAutomationsLocation(gateway, location);
  rememberAutomationsLocation(gateway, null);
  flush();
  expect(automationsLocation(gateway)).toBeNull();
  rememberAutomationsLocation(gateway, location);
  flush();
  expect(automationsLocation(gateway)).toBe(location);
  for (const next of [
    { route: "cron", options: { ...location.options, search: "?activity" } },
    { route: "cron", options: { ...location.options, pathname: "/control/automations" } },
    { route: "chat", options: location.options },
  ] satisfies SectionLocation[]) {
    rememberAutomationsLocation(gateway, next);
    flush();
    expect(automationsLocation(gateway)).toBe(next);
  }
});

it("defaults to listing and retires only the currently registered callback", () => {
  expect(automationsListItems()).toBe(true);
  const notified = vi.fn();
  const stopObserver = createRoot((dispose) => {
    createEffect(() => automationsListItems(), notified);
    return dispose;
  });
  onTestFinished(stopObserver);
  const [value, setValue] = createSignal<boolean | undefined>(undefined);
  const read = vi.fn(function (this: unknown) {
    expect(this).toBeUndefined();
    return value();
  });
  const register = (source: () => boolean | undefined) => {
    const stop = createRoot((dispose) => {
      createAutomationsListSource(source);
      return dispose;
    });
    onTestFinished(stop);
    flush();
    return stop;
  };
  const older = register(read);
  expect(automationsListItems()).toBe(true);
  setValue(false);
  flush();
  expect(automationsListItems()).toBe(false);
  setValue(true);
  flush();
  expect(automationsListItems()).toBe(true);
  setValue(false);
  flush();
  const replacement = register(() => false);
  older();
  flush();
  expect(automationsListItems()).toBe(false);
  replacement();
  flush();
  expect(automationsListItems()).toBe(true);

  const first = register(read);
  const notifications = notified.mock.calls.length;
  const second = register(read);
  expect(notified).toHaveBeenCalledTimes(notifications + 1);
  expect(automationsListItems()).toBe(false);
  // The existing contract compares callback identity, even across repeated registrations.
  first();
  flush();
  expect(automationsListItems()).toBe(true);
  second();
  flush();
});

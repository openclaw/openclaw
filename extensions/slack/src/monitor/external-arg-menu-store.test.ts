// Slack tests cover external arg menu store plugin behavior.
import { describe, expect, it } from "vitest";
import {
  createSlackExternalArgMenuStore,
  SLACK_EXTERNAL_ARG_MENU_PREFIX,
} from "./external-arg-menu-store.js";

describe("createSlackExternalArgMenuStore", () => {
  const choices = [{ label: "Daily", value: "day" }];

  it("returns entries until their expiry", () => {
    const store = createSlackExternalArgMenuStore();
    const token = store.create({ choices, userId: "U1" }, 1_700_000_000_000);

    expect(store.get(token, 1_700_000_001_000)).toEqual({
      choices,
      userId: "U1",
      expiresAt: 1_700_000_600_000,
    });
    expect(store.get(token, 1_700_000_600_000)).toBeUndefined();
  });

  it("reads only prefixed valid menu tokens", () => {
    const store = createSlackExternalArgMenuStore();
    const token = store.create({ choices, userId: "U1" }, 1_700_000_000_000);

    expect(store.readToken(`${SLACK_EXTERNAL_ARG_MENU_PREFIX}${token}`)).toBe(token);
    expect(store.readToken(token)).toBeUndefined();
    expect(store.readToken(`${SLACK_EXTERNAL_ARG_MENU_PREFIX}not a token`)).toBeUndefined();
  });

  it("resolves bounded choice values until the menu expires", () => {
    const store = createSlackExternalArgMenuStore();
    const token = store.create({ choices, userId: "U1" }, 1_700_000_000_000);
    const value = store.createChoiceValue(token, 0);

    expect(value.length).toBeLessThanOrEqual(150);
    expect(store.readChoice(value, 1_700_000_001_000)).toMatchObject({
      choice: choices[0],
      userId: "U1",
    });
    expect(store.readChoice(value, 1_700_000_600_000)).toBeUndefined();
    expect(store.readChoice(`${value}:extra`)).toBeUndefined();
  });
});

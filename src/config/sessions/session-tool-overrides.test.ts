import { expect, it } from "vitest";
import { narrowSessionEventSettings } from "../../auto-reply/reply/session-event-policy-inheritance.js";
import { intersectSessionToolOverrides as intersect } from "./session-tool-overrides.js";

it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])("guards %s keys", (key) => {
  const own = <T>(value: T) => Object.fromEntries([[key, value]]);
  const deny = { mcpToolsDeny: own(["delete"]) };
  const other = { mcpToolsDeny: { github: ["read"] } };
  for (const got of [
    narrowSessionEventSettings({ toolOverrides: deny }, { toolOverrides: other }).toolOverrides,
    intersect(other, deny),
  ]) {
    expect(got?.mcpToolsDeny).toEqual({ ...own(["delete"]), github: ["read"] });
    expect(Object.hasOwn(got?.mcpToolsDeny ?? {}, key)).toBe(true);
  }
  for (const group of ["mcpServers", "skills"] as const) {
    const inherited: Record<string, boolean> = {};
    for (const value of [true, false]) {
      Object.setPrototypeOf(inherited, own(value));
      expect(intersect({ [group]: own(true) }, { [group]: inherited })).toBeUndefined();
      expect(intersect({ [group]: inherited }, { [group]: own(true) })).toBeUndefined();
    }
    const denied = intersect({ [group]: own(false) }, { [group]: {} })?.[group];
    expect(Object.entries(denied ?? {})).toEqual([[key, false]]);
  }
});

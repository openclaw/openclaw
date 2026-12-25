import { describe, expect, it } from "vitest";
import type { CdpProtocolSend, RawAXNode } from "./cdp-ax.js";
import {
  REDACTED_FIELD_VALUE,
  SensitiveSnapshotValues,
  redactSensitiveAXNodeValues,
} from "./sensitive-field-values.js";

function axNode(
  nodeId: string,
  role: string,
  fields: { name?: string; value?: string; backendDOMNodeId?: number; childIds?: string[] },
): RawAXNode {
  return {
    nodeId,
    role: { value: role },
    ...(fields.name ? { name: { value: fields.name } } : {}),
    ...(fields.value ? { value: { value: fields.value } } : {}),
    ...(fields.backendDOMNodeId ? { backendDOMNodeId: fields.backendDOMNodeId } : {}),
    ...(fields.childIds ? { childIds: fields.childIds } : {}),
  };
}

it("preserves separate numbers around a split code and ignores longer digit runs", () => {
  const sensitive = new SensitiveSnapshotValues();
  sensitive.add("123456");
  expect(sensitive.redactLabel("a".repeat(119) + "1 ", 120)).toBe(REDACTED_FIELD_VALUE);
  expect(sensitive.redact("Step 2 123 456")).toBe(REDACTED_FIELD_VALUE);
  expect(sensitive.redact("Order 91234567")).toBe("Order 91234567");
  const mask = (parts: string[]) => {
    sensitive.matchText(parts, (index) => {
      parts[index] = REDACTED_FIELD_VALUE;
    });
    return parts;
  };
  expect(mask(["Step 2 ", "123", "456", " 7"])).toEqual([
    "Step 2 ",
    REDACTED_FIELD_VALUE,
    REDACTED_FIELD_VALUE,
    " 7",
  ]);
  expect(mask(["Step 2", "123", "456"])).toEqual([
    "Step 2",
    REDACTED_FIELD_VALUE,
    REDACTED_FIELD_VALUE,
  ]);
  expect(mask(["Order 9123", "4567"])).toEqual(["Order 9123", "4567"]);
});

it("masks unchecked labels and fragments after a million comparisons per snapshot", () => {
  const sensitive = new SensitiveSnapshotValues();
  const labels = Array.from({ length: 1_000 }, (_, index) => {
    sensitive.add(String(100_000 + index));
    return `Delivery 2026 for customer ${400_000 + index}`;
  });
  expect(labels.map((label) => sensitive.redact(label))).toEqual(labels);
  expect(sensitive.redact("Continue")).toBe(REDACTED_FIELD_VALUE);
  expect(sensitive.redactLabel("More details", 5)).toBe(REDACTED_FIELD_VALUE);
  const parts = ["Step 2", "100", "999", "Continue"];
  sensitive.matchText(parts, (index) => {
    parts[index] = REDACTED_FIELD_VALUE;
  });
  expect(parts).toEqual(Array(4).fill(REDACTED_FIELD_VALUE));

  const next = new SensitiveSnapshotValues();
  next.add("100999");
  expect(next.redact("Continue")).toBe("Continue");
  expect(next.redact("Step 2 100 999")).toBe(REDACTED_FIELD_VALUE);
});

it("masks the whole fragment group when overlapping numeric searches exhaust the budget", () => {
  const sensitive = new SensitiveSnapshotValues();
  sensitive.add("111111");
  const parts = ["1".repeat(10_000), "Continue"];
  sensitive.matchText(parts, (index) => {
    parts[index] = REDACTED_FIELD_VALUE;
  });
  expect(parts).toEqual([REDACTED_FIELD_VALUE, REDACTED_FIELD_VALUE]);
});

describe("redactSensitiveAXNodeValues", () => {
  it("masks credential, payment, and undescribable field values with their text descendants", async () => {
    const elements: Record<number, string[]> = {
      1: ["type", "email", "autocomplete", "username"],
      2: ["autocomplete", "section-pay billing CC-NUMBER"],
      3: ["id", "pw", "TYPE", "Password"],
      4: ["autocomplete", "one-time-code"],
      5: ["type", "password"],
      6: ["type", "text", "data-openclaw-password", ""],
      12: [],
      13: [],
    };
    const send = (async (method: string, params?: { backendNodeId?: number }) => {
      if (method === "DOM.resolveNode") {
        if (params?.backendNodeId === 6) {
          throw new Error("Live value unavailable");
        }
        return elements[params?.backendNodeId ?? 0] ? { object: { objectId: "input" } } : {};
      }
      if (method === "Runtime.callFunctionOn") {
        return {
          result: {
            value: { tagName: "INPUT", type: "text", autocomplete: null, value: "live-password" },
          },
        };
      }
      if (method === "Runtime.releaseObject") {
        return {};
      }
      expect(method).toBe("DOM.describeNode");
      const attributes = elements[params?.backendNodeId ?? 0];
      if (!attributes) {
        throw new Error("No node with given id found");
      }
      return { node: { nodeName: params?.backendNodeId === 5 ? "TEXTAREA" : "INPUT", attributes } };
    }) as CdpProtocolSend;
    const nodes = [
      axNode("email", "textbox", {
        name: "Email",
        value: "a@example.test",
        backendDOMNodeId: 1,
        childIds: ["email-text"],
      }),
      axNode("email-text", "StaticText", { name: "a@example.test" }),
      axNode("card", "textbox", {
        name: "Card",
        value: "4242",
        backendDOMNodeId: 2,
        childIds: ["card-text"],
      }),
      axNode("card-text", "StaticText", { name: "4242", childIds: ["card-box"] }),
      axNode("card-box", "InlineTextBox", { name: "4242" }),
      axNode("password", "textbox", { name: "Password", value: "••••", backendDOMNodeId: 3 }),
      axNode("otp", "spinbutton", { name: "Code", value: "123456", backendDOMNodeId: 4 }),
      axNode("notes", "textbox", { name: "Notes", value: "pw", backendDOMNodeId: 5 }),
      axNode("revealed", "textbox", { name: "Revealed", value: "   ", backendDOMNodeId: 6 }),
      axNode("detached", "searchbox", { name: "Search", value: "Email", backendDOMNodeId: 9 }),
      axNode("unbacked", "combobox", {
        name: "Pick",
        value: "orphan",
        childIds: ["lost", "option"],
      }),
      {
        ...axNode("lost", "textbox", { name: "654321", value: "654321", backendDOMNodeId: 11 }),
        description: { value: "Code 654321" },
      },
      axNode("option", "option", { name: "987654", value: "987654", backendDOMNodeId: 13 }),
      axNode("sibling", "button", { name: "Copy 987654", backendDOMNodeId: 12 }),
      axNode("caption", "button", { name: "SECRET-PIN", backendDOMNodeId: 10 }),
      axNode("copy", "StaticText", { name: "Copy SECRET-PIN" }),
      axNode("slider", "slider", { name: "Volume", value: "7" }),
    ];
    await redactSensitiveAXNodeValues(send, nodes);
    expect(nodes.find((node) => node.nodeId === "lost")?.description?.value).toBe(
      REDACTED_FIELD_VALUE,
    );
    expect(nodes.find((node) => node.nodeId === "sibling")?.name?.value).toBe(REDACTED_FIELD_VALUE);
    expect(nodes.map((node) => [node.name?.value, node.value?.value])).toEqual([
      [REDACTED_FIELD_VALUE, "a@example.test"],
      [REDACTED_FIELD_VALUE, undefined],
      ["Card", REDACTED_FIELD_VALUE],
      [REDACTED_FIELD_VALUE, undefined],
      [REDACTED_FIELD_VALUE, undefined],
      ["Password", REDACTED_FIELD_VALUE],
      ["Code", REDACTED_FIELD_VALUE],
      ["Notes", "pw"],
      ["Revealed", REDACTED_FIELD_VALUE],
      ["Search", REDACTED_FIELD_VALUE],
      ["Pick", REDACTED_FIELD_VALUE],
      [REDACTED_FIELD_VALUE, REDACTED_FIELD_VALUE],
      [REDACTED_FIELD_VALUE, REDACTED_FIELD_VALUE],
      [REDACTED_FIELD_VALUE, undefined],
      [REDACTED_FIELD_VALUE, undefined],
      [REDACTED_FIELD_VALUE, undefined],
      ["Volume", "7"],
    ]);
  });
});

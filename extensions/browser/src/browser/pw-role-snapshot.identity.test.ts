import { describe, expect, it } from "vitest";
import {
  buildRoleSnapshotFromAiSnapshot as build,
  finalizeRoleSnapshot as finalize,
  prefixMainFrameAiRefs,
} from "./pw-role-snapshot.js";

const labels = [
  {
    family: "quotes",
    name: 'Save "draft" [ref=e99]',
    quoteKey: false,
  },
  {
    family: "backslashes",
    name: "C:\\draft\\notes",
    quoteKey: false,
  },
  {
    family: "apostrophe",
    name: "Save: owner's draft",
    quoteKey: true,
  },
  {
    family: "colon",
    name: "Save: draft",
    quoteKey: true,
  },
  {
    family: "hash",
    name: "Save #draft",
    quoteKey: true,
  },
  {
    family: "braces",
    name: "{draft}",
    quoteKey: true,
  },
  {
    family: "unicode",
    name: "保存 café 🦊",
    quoteKey: false,
  },
  {
    family: "ref-looking name",
    name: "Open [ref=e99]",
    quoteKey: false,
  },
];

const affixes = [
  { before: "", after: "" },
  { before: "Open ", after: "" },
  { before: "", after: " now" },
];

describe("AI snapshot identity properties", () => {
  it.each(
    labels.flatMap(({ family, name, quoteKey }) =>
      affixes.flatMap(({ before, after }) =>
        ["e7", "f2e7", "f123e456"].flatMap((ref) =>
          [false, true].map((interactive) => ({
            family,
            name: `${before}${name}${after}`,
            quoteKey,
            ref,
            interactive,
          })),
        ),
      ),
    ),
  )(
    "preserves $family and $ref (interactive=$interactive): $name",
    ({ name, quoteKey, ref, interactive }) => {
      const key = `button ${JSON.stringify(name)} [ref=${ref}]`;
      const serializedKey = quoteKey ? `'${key.replaceAll("'", "''")}'` : key;
      const snapshot = `- ${serializedKey}: page text [ref=e99]\n- button "Stable sibling" [ref=e800]`;

      expect(finalize(build(snapshot, { interactive })).refs).toEqual({
        [ref]: { role: "button", name },
        e800: { role: "button", name: "Stable sibling" },
      });

      const attribute = `[ref=${ref}]${quoteKey ? "'" : ""}: page`;
      expect(prefixMainFrameAiRefs(snapshot)).toBe(
        snapshot
          .replace(attribute, attribute.replace("[ref=e", "[ref=f0e"))
          .replace("[ref=e800]", "[ref=f0e800]"),
      );
    },
  );
});

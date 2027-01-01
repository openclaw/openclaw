import { expect, it } from "vitest";
import { checkSavedSources } from "./source-freshness.js";

const claim = { id: "claim-1", attribution: "Document: rooms.md" };
async function status(quote: string, text: string) {
  const checks = await checkSavedSources(
    [claim],
    { workspaceDir: "/w", sessionFileRead: async () => text },
    undefined,
    async () => [{ id: claim.id, quote, files: [{ path: "rooms.md", startLine: 1, endLine: 2 }] }],
  );
  return checks.get(claim.id)?.status;
}

it.each([
  ["- Meet in Room 12.", "- Meet in Room 12.\n", "verified"],
  ["- Meet in Room 12.", "- Meet  in\nRoom 12. Bring badges.", "verified"],
  ["- Meet in Room 12.", "- Meet in Room 120.", "changed"],
  ["- Meet in Room 12.", "- Meet in Room 12.5 on Fridays.", "changed"],
  ["Budget: 12", "Budget: 12,500", "changed"],
  ["port 9243", "port 9243/tcp", "verified"],
  ["port 9243", "port 9243-9250", "changed"],
  ["Ada approves", "Nada approves", "changed"],
  ["Room 12 is open.", "Room 12 is open?", "changed"],
])("checks %j against %j on its saved lines as a whole phrase", async (quote, text, expected) => {
  expect(await status(quote, text)).toBe(expected);
});

it("reports changed when any file the quote was saved from no longer has it", async () => {
  const checks = await checkSavedSources(
    [claim],
    {
      workspaceDir: "/w",
      sessionFileRead: async ({ path }) => (path.endsWith("a.md") ? "- Room 14." : "- Room 12."),
    },
    undefined,
    async () => [
      {
        id: claim.id,
        quote: "- Room 12.",
        files: [
          { path: "b.md", startLine: 1, endLine: 1 },
          { path: "a.md", startLine: 1, endLine: 1 },
        ],
      },
    ],
  );
  expect(checks.get(claim.id)).toMatchObject({
    status: "changed",
    note: expect.stringMatching(/^Checked now: a\.md/u),
  });
});

it("keeps the note within its schema for a very long path", async () => {
  const file = `${"deep/".repeat(200)}rooms.md`;
  const checks = await checkSavedSources(
    [claim],
    { workspaceDir: "/w", sessionFileRead: async () => "- Room 14." },
    undefined,
    async () => [
      { id: claim.id, quote: "- Room 12.", files: [{ path: file, startLine: 1, endLine: 1 }] },
    ],
  );
  expect(checks.get(claim.id)?.note.length).toBeLessThanOrEqual(800);
});

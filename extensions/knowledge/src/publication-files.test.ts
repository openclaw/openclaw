import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { PublicationFiles } from "./publication-files.js";
import { useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function writePublication(root: string, relative: string, body: string, bom: boolean) {
  const filename = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const payload = Buffer.from(body);
  fs.writeFileSync(filename, bom ? Buffer.concat([UTF8_BOM, payload]) : payload);
}

function untouchedChange(relative: string, before: string | null) {
  return {
    path: relative,
    before,
    stage: `${relative}.stage`,
    backup: `${relative}.before`,
  };
}

it("treats BOM-prefixed knowledge text as untouched when the decoded text matches", () => {
  const root = tempDirs.make("knowledge-publication-bom-");
  const files = new PublicationFiles(root);
  const text = '{"ok":true}\n';
  writePublication(root, "vault.json", text, true);
  expect(files.read("vault.json")).toBe(text);
  expect(files.isUntouchedUpdate(untouchedChange("vault.json", text))).toBe(true);

  const page = "notes/page.md";
  const body = "# Note\n";
  writePublication(root, page, body, true);
  expect(files.read(page)).toBe(body);
  expect(files.isUntouchedUpdate(untouchedChange(page, body))).toBe(true);

  writePublication(root, "vault.json", `${text}x`, true);
  expect(files.isUntouchedUpdate(untouchedChange("vault.json", text))).toBe(false);
  expect(files.isUntouchedUpdate(untouchedChange("vault.json", null))).toBe(false);

  writePublication(root, "plain.json", text, false);
  expect(files.isUntouchedUpdate(untouchedChange("plain.json", text))).toBe(true);
  fs.writeFileSync(path.join(root, "plain.json.stage"), "started");
  expect(files.isUntouchedUpdate(untouchedChange("plain.json", text))).toBe(false);
});

it("keeps a leading BOM in artifact bytes when deciding the file is untouched", () => {
  const root = tempDirs.make("knowledge-publication-artifact-bom-");
  const files = new PublicationFiles(root);
  const relative = "private/artifacts/blob.txt";
  const text = "artifact";
  writePublication(root, relative, text, true);
  expect(files.read(relative)).toBe(`\uFEFF${text}`);
  expect(files.isUntouchedUpdate(untouchedChange(relative, `\uFEFF${text}`))).toBe(true);
  expect(files.isUntouchedUpdate(untouchedChange(relative, text))).toBe(false);
});

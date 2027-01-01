import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

export function writeSkillCreatorSourceFixture(destination: string) {
  for (const file of [
    "scripts/prepare-skill-creator.mjs",
    "scripts/skill-creator.mjs",
    "skills/skill-creator/SKILL.md",
    "skills/skill-creator/license.txt",
  ]) {
    const target = path.join(destination, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, file), target);
  }
  fs.symlinkSync(
    path.join(root, "node_modules"),
    path.join(destination, "node_modules"),
    "junction",
  );
}

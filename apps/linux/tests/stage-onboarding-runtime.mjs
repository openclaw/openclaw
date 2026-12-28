import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resourceBytes } from "../scripts/stage-package.mjs";

const runtime = path.resolve(process.argv[2]);
const manifestPath = path.join(runtime, "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
if (manifest.runtime.flavor !== "jit") {
  throw new Error("The synthetic onboarding CLI requires the JIT runtime");
}

const entry = "package/node_modules/openclaw/openclaw.mjs";
const content = fs.readFileSync(new URL("./fixtures/onboarding-cli.mjs", import.meta.url));
// Cargo copies resources into debug without removing files from a previous package.
fs.rmSync(path.join(runtime, "../debug/desktop-runtime"), { recursive: true, force: true });
fs.rmSync(path.join(runtime, "package"), { recursive: true, force: true });
const destination = path.join(runtime, entry);
fs.mkdirSync(path.dirname(destination), { recursive: true });
fs.writeFileSync(destination, resourceBytes(content));

for (const name of Object.keys(manifest.files)) {
  if (name.startsWith("package/")) {
    delete manifest.files[name];
  }
}
manifest.files[entry] = createHash("sha256").update(content).digest("hex");
manifest.runtime.entry = entry;
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

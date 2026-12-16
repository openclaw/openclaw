import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const output = process.argv[2];
const diagnostic = process.argv[3] === "--prechat-report";
assert(process.argv.length === (diagnostic ? 4 : 3));
assert.equal(output, "/out");
const candidate = JSON.parse(fs.readFileSync(path.join(here, "candidate.json"), "utf8"));
const packageRoot = "/opt/consumer/lib/node_modules/openclaw";
const requirePackage = createRequire(path.join(packageRoot, "package.json"));
const { build, version } = requirePackage("esbuild");
const ws = fs.realpathSync(requirePackage.resolve("ws"));
assert(ws.startsWith(packageRoot + "/"));
assert.equal(version, "0.28.2");
assert.equal(
  JSON.parse(fs.readFileSync(path.join(path.dirname(ws), "package.json"))).version,
  "8.23.0",
);
assert.equal(process.version, "v24.22.1");
assert.equal(process.arch, "arm64");
assert.equal(process.getuid(), 1000);
const sha = (value) => createHash("sha256").update(value).digest("hex");
let scriptQualification = {};
if (diagnostic) {
  const scriptMapBytes = fs.readFileSync(path.join(here, "worker-script-map.json"));
  const scriptMap = JSON.parse(scriptMapBytes);
  assert.equal(scriptMap.sourceCommit, candidate.commit);
  const installedScripts = [];
  for (const script of scriptMap.scripts) {
    const target = path.join(packageRoot, script.path);
    if (!fs.existsSync(target)) continue;
    const resolved = fs.realpathSync(target);
    assert(resolved.startsWith(packageRoot + "/"));
    const info = fs.statSync(resolved);
    if (info.isFile())
      installedScripts.push([script.id, info.size, sha(fs.readFileSync(resolved))]);
  }
  assert(installedScripts.some(([id]) => id === 1));
  const sharedHost = scriptMap.roles.find((row) => row.name === "shared-worker-h");
  assert.equal(sharedHost.scripts.length, 1);
  assert(installedScripts.some(([id]) => id === sharedHost.scripts[0]));
  scriptQualification = { scriptMapSha256: sha(scriptMapBytes), installedScripts };
}
const mockPath = path.join(root, "scripts/e2e/mock-openai-server.mjs");
let mock = fs.readFileSync(mockPath, "utf8");
assert.equal(sha(mock), "4362025583deb36dc520dfedd7b9e0f093301a276a6244beb47112103be8c34c");
const edits = [
  [
    "  selections: { model: 0, global: 0, automaticTool: 0, automaticText: 0 },",
    "  selections: { model: 0, global: 0, automaticTool: 0, automaticText: 0 },\n  catalogGets: 0,",
  ],
  [
    '    if (req.method === "GET" && url.pathname === "/v1/models") {',
    '    if (req.method === "GET" && url.pathname === "/v1/models") {\n      requests.catalogGets += 1;',
  ],
  [
    'data: [{ id: "gpt-5.6-luna", object: "model", owned_by: "openclaw-e2e" }],',
    'data: [{ id: "gpt-5.4-mini", object: "model", owned_by: "openclaw-e2e" }],',
  ],
];
for (const [before, after] of edits) {
  assert.equal(mock.split(before).length, 2);
  mock = mock.replace(before, after);
}
assert.equal(sha(mock), "74c7fadbd22c65b719e54cd6924ee178d428b2c165b0f90bf0413bc52c45871e");
const bundles = {};
for (const [name, entry] of [
  ["controller", path.join(here, "controller.mjs")],
  ["mock", mockPath],
]) {
  const outfile = path.join(output, "proof", name + ".bundle.mjs");
  assert(!fs.existsSync(outfile));
  await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    logLevel: "error",
    external: ["bufferutil", "utf-8-validate"],
    banner: {
      js: "import {createRequire as __proofRequire} from 'node:module';const require=__proofRequire('/opt/consumer/lib/node_modules/openclaw/package.json');",
    },
    plugins: [
      {
        name: "synthetic-fixture",
        setup(builder) {
          builder.onResolve({ filter: /^ws$/ }, () => ({ path: ws }));
          builder.onLoad({ filter: /mock-openai-server\.mjs$/ }, (args) => {
            assert.equal(args.path, mockPath);
            return { contents: mock, loader: "js", resolveDir: path.dirname(mockPath) };
          });
        },
      },
    ],
  });
  bundles[name] = { sha256: sha(fs.readFileSync(outfile)), bytes: fs.statSync(outfile).size };
}
const proof = path.join(output, "proof");
for (const name of ["launch.py", "controller-wait.py", "config-contract.json"])
  fs.copyFileSync(path.join(here, name), path.join(proof, name));
for (const [name, value] of Object.entries({
  "manifest.json": {
    source: candidate.commit,
    phases: [],
    plugins: [],
    observation: "external-only",
  },
  "phase-manifest.json": {
    source: candidate.commit,
    events: {},
    overlays: [],
    preloads: 0,
    instrumentedProductFiles: 0,
  },
  "phase-overlay.json": [],
}))
  fs.writeFileSync(path.join(proof, name), JSON.stringify(value) + "\n");
if (diagnostic) fs.writeFileSync(path.join(proof, "prechat-report.json"), '{"schema":1}\n');
const manifest = Object.fromEntries(
  fs
    .readdirSync(proof)
    .sort()
    .map((name) => [name, sha(fs.readFileSync(path.join(proof, name)))]),
);
fs.writeFileSync(path.join(output, "fixture-manifest.json"), JSON.stringify(manifest));
fs.writeFileSync(
  path.join(output, "preparation.json"),
  JSON.stringify({
    esbuild: version,
    ws: "8.23.0",
    bundles,
    mockSourceSha256: sha(mock),
    productFilesChanged: false,
    ...scriptQualification,
  }),
);

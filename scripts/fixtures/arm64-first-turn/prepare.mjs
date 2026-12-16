import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.dirname(fileURLToPath(import.meta.url));
const output = '/out';
const work = '/tmp/fixture-build';
const require = createRequire('/app/package.json');
const sha = value => createHash('sha256').update(value).digest('hex');
const expected = JSON.parse(fs.readFileSync(path.join(root, 'provenance.json'), 'utf8'));
let stage = 1;
let complete = false;
try {
if (process.version !== 'v24.22.1' || process.arch !== 'arm64') throw Error('runtime');
stage = 2;
for (const [name, version] of Object.entries({ esbuild: '0.28.2', acorn: '8.19.0', ws: '8.23.0' })) {
  if (require(name + '/package.json').version !== version) throw Error('dependency');
}
stage = 3;
fs.mkdirSync(work, { mode: 0o700 });
for (const [name, digest] of Object.entries(expected.helperSources)) {
  const data = fs.readFileSync(path.join(root, 'source', name + '.txt'));
  if (sha(data) !== digest) throw Error('helper seal');
  const target = path.join(work, 'candidate-source', name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
}
fs.copyFileSync(path.join(root, 'source/controller-diagnostic.mjs.txt'), path.join(work, 'controller-diagnostic.mjs'));
const wsRoot = path.dirname(require.resolve('ws/package.json'));
fs.mkdirSync(path.join(work, 'deps/ws'), { recursive: true });
fs.cpSync(wsRoot, path.join(work, 'deps/ws/package'), { recursive: true, dereference: true });
fs.mkdirSync(path.join(work, 'portable'));
const { build } = require('esbuild');
const bundled = path.join(work, 'portable/controller-diagnostic.bundle.mjs');
stage = 4;
await build({
  absWorkingDir: work, bundle: true, platform: 'node', format: 'esm', target: 'node24',
  banner: { js: "import {createRequire as __proofRequire} from 'node:module';const require=__proofRequire(import.meta.url);" },
  logLevel: 'error', metafile: true, external: ['bufferutil', 'utf-8-validate'],
  plugins: [{ name: 'exact-fixture-dependencies', setup(builder) {
    builder.onResolve({ filter: /^\/app\// }, args => ({ path: path.join(work, 'candidate-source', args.path.slice(5)) }));
    builder.onResolve({ filter: /^ws$/ }, () => ({ path: path.join(work, 'deps/ws/package/wrapper.mjs') }));
  } }],
  entryPoints: [path.join(work, 'controller-diagnostic.mjs')], outfile: bundled
});
if (sha(fs.readFileSync(bundled)) !== expected.controllerBundleSha256) throw Error('controller seal');
stage = 5;
const packed = path.join(work, 'packed-app');
for (const [name, entry] of Object.entries(expected.packedFiles)) {
  const data = fs.readFileSync(path.join('/app', name));
  if (data.length !== entry.bytes || sha(data) !== entry.sha256) throw Error('stock bundle seal');
  const target = path.join(packed, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
}
stage = 6;
fs.copyFileSync(path.join(root, 'source/scan-packed-bundle.mjs.txt'), path.join(work, 'scan-packed-bundle.mjs'));
const scanned = spawnSync(process.execPath, [path.join(work, 'scan-packed-bundle.mjs'), packed], {
  env: { PATH: process.env.PATH, NODE_PATH: '/app/node_modules' }, encoding: 'utf8', maxBuffer: 1048576
});
if (scanned.status !== 0 || sha(scanned.stdout) !== expected.bundleManifestSha256) throw Error('span manifest seal');
stage = 7;
const proof = path.join(output, 'proof');
fs.mkdirSync(proof, { mode: 0o755 });
for (const name of ['diagnostic-hook.mjs', 'diagnostic-spec.mjs', 'launch.py', 'controller-wait.py', 'live-config-contract.json', 'manifest.json', 'phase-overlay.json', 'phase-manifest.json']) {
  const input = name.endsWith('.mjs') ? path.join(root, 'source', name + '.txt') : path.join(root, name);
  fs.copyFileSync(input, path.join(proof, name));
}
fs.copyFileSync(bundled, path.join(proof, 'controller.bundle.mjs'));
fs.writeFileSync(path.join(proof, 'bundle-manifest.json'), scanned.stdout);
const names = ['controller-wait.py', 'diagnostic-hook.mjs', 'controller.bundle.mjs', 'diagnostic-spec.mjs', 'phase-overlay.json', 'phase-manifest.json', 'launch.py', 'live-config-contract.json', 'manifest.json', 'bundle-manifest.json'];
stage = 8;
const fixtures = Object.fromEntries(names.map(name => [name, sha(fs.readFileSync(path.join(proof, name)))]));
const fixtureManifest = JSON.stringify(fixtures, null, 2) + '\n';
if (sha(fixtureManifest) !== expected.fixtureManifestSha256) throw Error('fixture manifest seal');
fs.writeFileSync(path.join(output, 'fixture-manifest.json'), fixtureManifest);
fs.rmSync(work, { recursive: true });
stage = 9;
complete = true;
console.log(JSON.stringify({ prepared: true, files: Object.keys(fixtures).length }));
} finally {
  fs.writeFileSync(path.join(output, 'preparation.json'), JSON.stringify([stage, Number(complete)]));
}

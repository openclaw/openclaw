import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Header } from "tar/raw";
import { runWithFailedTrailer } from "../../lib/failed-trailer.mts";
import { absent, settings } from "./settings.mts";

const packages = 120;
const dependencyFiles = 500;
const sourceFiles = 62_000;
const bytes = 17_742;
const padded = (value: number, width = 3) => String(value).padStart(width, "0");

export function dependencyArchive(index: number) {
  const name = "fixture-dep-" + padded(index);
  const block = 512;
  const blocks = (size: number) => 1 + Math.ceil(size / block);
  const tar = Buffer.alloc((6 + dependencyFiles * blocks(bytes)) * block);
  let offset = 0;
  const entry = (path: string, token: string, size = Buffer.byteLength(token)) => {
    const header = new Header({
      path: "package/" + path,
      size,
      mode: 0o644,
      uid: 0,
      gid: 0,
      mtime: new Date(0),
    });
    assert(!header.encode(tar, offset));
    tar.fill(token, offset + block, offset + block + size);
    offset += block * blocks(size);
  };
  entry("package.json", '{"name": "' + name + '", "version": "1.0.0", "main": "index.cjs"}');
  entry("index.cjs", "module.exports = " + index + ";\n");
  for (let file = 0; file < dependencyFiles; file++) {
    entry(
      "lib/file-" + padded(file) + ".txt",
      padded(index) + "-" + padded(file) + " synthetic dependency payload\n",
      bytes,
    );
  }
  assert.equal(offset + 2 * block, tar.length);
  return { name, archive: gzipSync(tar, { level: 1 }) };
}

function prepare() {
  const { root, node, pnpm, mount, store, run } = settings();
  const source = absent(join(root, "source"));
  const archives = absent(join(root, "packages"));
  const lock = absent(join(store, "lock"));
  const link = absent(join(mount, "packages"));
  const manifest = absent(join(root, "manifest.json"));
  mkdirSync(source);
  mkdirSync(archives);
  const dependencies: Record<string, string> = {};
  for (let index = 0; index < packages; index++) {
    const { name, archive } = dependencyArchive(index);
    const target = join(archives, name + ".tgz");
    writeFileSync(target, archive);
    dependencies[name] = "file:" + target;
    if (index % 20 === 0) {
      console.log("package", index);
    }
  }
  const payload = Buffer.alloc(bytes);
  for (let index = 0; index < sourceFiles; index++) {
    const dir = join(source, "src", String(Math.floor(index / 1000)));
    if (index % 1000 === 0) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(
      join(dir, String(index)),
      payload.fill(padded(index, 5) + " synthetic source payload\n"),
    );
    if (index % 10000 === 0) {
      console.log("source", index);
    }
  }
  const version = join(source, "version.cjs");
  writeFileSync(version, 'module.exports = "base";\n');
  writeFileSync(
    join(source, "lifecycle.cjs"),
    'const fs = require("node:fs"); fs.mkdirSync(".cache", {recursive:true}); fs.writeFileSync(".cache/lifecycle.txt", require("./version.cjs"));\n',
  );
  writeFileSync(
    join(source, "test.cjs"),
    'const assert = require("node:assert/strict"); const fs=require("node:fs"); assert.equal(require("./version.cjs"), "fork"); assert.equal(require("fixture-dep-000"),0); assert.equal(require("fixture-dep-119"),119); assert.equal(fs.readFileSync(".cache/lifecycle.txt","utf8"),"fork"); console.log("fork tests passed");\n',
  );
  writeFileSync(
    join(source, "build.cjs"),
    'const fs=require("node:fs"); const bytes=Buffer.alloc(1024*1024,7); for(const dir of ["dist",".cache/build"]) { fs.mkdirSync(dir,{recursive:true}); for(let i=0;i<8;i++) fs.writeFileSync(`${dir}/artifact-${i}`,bytes); }\n',
  );
  writeFileSync(
    join(source, "pnpm-workspace.yaml"),
    "packages: []\npackageImportMethod: clone-or-copy\nverifyDepsBeforeRun: false\n",
  );
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({
      name: "projection-write-fixture",
      version: "1.0.0",
      private: true,
      dependencies,
      scripts: { prepare: "node lifecycle.cjs", test: "node test.cjs", build: "node build.cjs" },
    }),
  );
  writeFileSync(join(source, ".gitignore"), "node_modules/\n.cache/\ndist/\n");
  run(
    node,
    pnpm,
    "--dir",
    source,
    "install",
    "--lockfile-only",
    "--ignore-scripts",
    "--store-dir",
    lock,
  );
  const git = (...args: string[]) => run("git", "--no-lazy-fetch", "-C", source, ...args);
  git("init", "--quiet", "--template=", "-b", "main");
  git("config", "user.name", "Synthetic Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", ".");
  git("commit", "--quiet", "-m", "synthetic source");
  const base = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "-b", "fork-review");
  writeFileSync(version, 'module.exports = "fork";\n');
  git("commit", "--quiet", "-am", "synthetic fork change");
  const fork = git("rev-parse", "HEAD");
  git("config", "uploadpack.allowFilter", "true");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  symlinkSync("../packages", link);
  writeFileSync(
    manifest,
    JSON.stringify(
      {
        base,
        fork,
        sourcePayloadBytes: sourceFiles * bytes,
        dependencyPayloadBytes: packages * dependencyFiles * bytes,
        sourceFiles,
        dependencyFiles: packages * dependencyFiles,
        fixture: "synthetic, compression disabled",
      },
      null,
      2,
    ),
    { flag: "wx" },
  );
  console.log("prepared", base, fork);
}

if (import.meta.main) {
  await runWithFailedTrailer("projection-write-prepare", prepare);
}

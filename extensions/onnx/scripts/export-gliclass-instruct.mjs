#!/usr/bin/env node
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { writePinnedGraph } from "./gliclass-graph.mjs";

const readFlags = constants.O_RDONLY | constants.O_NONBLOCK;

const checkpoints = {
  edge: {
    revision: "727be8a417f6a7718e591b025e07054c146d8139",
    files: {
      "model.safetensors": {
        size: 130835560,
        sha256: "3ea2c091f32877c9db46d2defe4ef23148d3ad21350bfd765a443e026588eeae",
      },
      "config.json": {
        size: 4560,
        sha256: "8c901824b9352754c9722f50830049b4fbb169f62823b6cdc9a4ce51918179f9",
      },
      "tokenizer.json": {
        size: 3584041,
        sha256: "879c2bc610c79b03a3fb72e1e80b6d966615b957bdaedf137f1e87270c90935b",
      },
      "tokenizer_config.json": {
        size: 21365,
        sha256: "7dbbb2fc8cfb050a652bffe28db6251439d9b966d8655b7d79ba3d5c17c39b77",
      },
      "special_tokens_map.json": {
        size: 694,
        sha256: "ea97ecdbcc73713039d8d64dbb05e3689495c96657fbd9a18f5bed381be81049",
      },
    },
  },
  base: {
    revision: "4f6a108b08a5537f395521d19b5073e197923dd3",
    files: {
      "model.safetensors": {
        size: 746224192,
        sha256: "ab6ce13c9ca472a72bded2f0333534d5631aa52b6eb5b38d5df32b080501e4b6",
      },
      "config.json": {
        size: 4149,
        sha256: "fe28f5df83b9bc62cb975073c0bdcebc8117362eb25664a5618be5fd9f2376f7",
      },
      "tokenizer.json": {
        size: 8649676,
        sha256: "d05acaafc9edfc327f2b7c03576100925d7f69c3085b27a62288958246510677",
      },
      "tokenizer_config.json": {
        size: 1843,
        sha256: "32154241472870be1e317105ce4765903515b4291b4add85a8d4322fda53ffe2",
      },
      "special_tokens_map.json": {
        size: 970,
        sha256: "b2f1b2f15f29a6b6d9d6ea4eca1675d2c231a71477f151d48f79cc83a625ba21",
      },
    },
  },
};

const usage = `Export an official local GLiClass Instruct checkpoint to a new ONNX model directory.

Usage: node export-gliclass-instruct.mjs --model edge|base --source DIR --output DIR
The helper verifies all five pinned files and does not download models.
Required source revisions:
${Object.entries(checkpoints)
  .map(([name, model]) => `  knowledgator/gliclass-instruct-${name}-v1.0@${model.revision}`)
  .join("\n")}`;

// Keep the verified weight handle open for the graph writer. Sidecars fit in
// memory and are published from the same bytes that passed their pinned hash.
async function verifySource(file, name, expected, retainBytes = false) {
  const stat = await file.stat();
  if (!stat.isFile() || stat.size !== expected.size) {
    throw new Error(`Source ${name} has the wrong size or type.`);
  }
  const hash = createHash("sha256");
  const chunks = [];
  const options = { start: 0, end: expected.size - 1, autoClose: false };
  for await (const chunk of file.createReadStream(options)) {
    hash.update(chunk);
    if (retainBytes) {
      chunks.push(chunk);
    }
  }
  if (hash.digest("hex") !== expected.sha256) {
    throw new Error(`Source ${name} does not match the official checkpoint.`);
  }
  return retainBytes ? Buffer.concat(chunks, expected.size) : undefined;
}

async function publish(staged, output, names) {
  await mkdir(output);
  // Link the manifest last. If a link fails, the reserved directory stays visibly incomplete.
  for (const name of names) {
    await link(path.join(staged, name), path.join(output, name));
  }
}

async function exportCheckpoint({ model, source, output }) {
  const selected = checkpoints[model];
  let target = output;
  // A trailing "/." names the directory itself. Keep ".." for filesystem resolution.
  while (target !== "." && path.basename(target) === ".") {
    target = path.dirname(target);
  }
  let present;
  try {
    present = await lstat(target);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  if (present) {
    throw new Error("Output already exists; choose a new directory.");
  }
  const sourceDirectory = await realpath(source);
  const input = await open(path.join(sourceDirectory, "model.safetensors"), readFlags);
  try {
    await verifySource(input, "model.safetensors", selected.files["model.safetensors"]);
    const sidecars = new Map();
    for (const [name, expected] of Object.entries(selected.files)) {
      if (name === "model.safetensors") {
        continue;
      }
      const file = await open(path.join(sourceDirectory, name), readFlags);
      try {
        sidecars.set(name, await verifySource(file, name, expected, true));
      } finally {
        await file.close();
      }
    }
    const planPath = new URL(`./gliclass-instruct-${model}.json.gz`, import.meta.url);
    const template = JSON.parse(gunzipSync(await readFile(planPath)).toString("utf8"));
    if (template.sourceRevision !== selected.revision) {
      throw new Error("ONNX template has the wrong checkpoint revision.");
    }
    const parent = path.dirname(target);
    await mkdir(parent, { recursive: true });
    // Resolve the parent through the filesystem before joining. It may contain a symlink and "..".
    const destinationParent = await realpath(parent);
    const outputName = path.basename(target);
    const destination = path.join(destinationParent, outputName);
    const staged = await mkdtemp(path.join(destinationParent, `.${outputName}-`));
    try {
      const graph = await open(path.join(staged, "model.onnx"), "wx");
      let info;
      try {
        info = await writePinnedGraph(input, graph, template);
      } finally {
        await graph.close();
      }
      const files = [info];
      for (const [name, bytes] of sidecars) {
        await writeFile(path.join(staged, name), bytes, { flag: "wx" });
        files.push({ name, ...selected.files[name] });
      }
      files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const modelId = `gliclass-instruct-${model}-v1.0`;
      await writeFile(
        path.join(staged, "model.json"),
        JSON.stringify(
          {
            modelId,
            sourceRevision: selected.revision,
            files: files.map(({ name, sha256, size }) => ({ name, sha256, size })),
          },
          null,
          2,
        ) + "\n",
        { flag: "wx" },
      );
      await publish(staged, destination, [...files.map(({ name }) => name), "model.json"]);
      console.log(`Exported ${modelId} to ${output}`);
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  } finally {
    await input.close();
  }
}

let args;
try {
  args = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      model: { type: "string" },
      source: { type: "string" },
      output: { type: "string" },
    },
  }).values;
  if (!args.help && (!Object.hasOwn(checkpoints, args.model) || !args.source || !args.output)) {
    throw new Error(usage);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
if (!process.exitCode) {
  if (args.help) {
    console.log(usage);
  } else {
    try {
      await exportCheckpoint(args);
    } catch (error) {
      console.error(`Export failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

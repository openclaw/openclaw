#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { readBoundedRegularFile } from "./lib/actions-artifact-archive.mjs";
import { adaptiveCostMarkdown, estimateAdaptiveCosts } from "./lib/ci-adaptive-costs.mjs";
import { evaluateAdaptiveCapture } from "./lib/ci-adaptive-evaluation.mjs";
import { rankAdaptiveJev } from "./lib/ci-adaptive-jev.mjs";
import { planAdaptiveSelection } from "./lib/ci-adaptive-selection.mjs";
import { decodeTestObservations } from "./lib/ci-test-observations.mjs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const readBoundedJson = (file, label) =>
  JSON.parse(readBoundedRegularFile(file, { label, maxBytes: 8 * 1024 * 1024 }).toString("utf8"));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

const COMMANDS = {
  costs: {
    options: {
      input: { type: "string" },
      output: { type: "string" },
      markdown: { type: "string" },
    },
    required: ["input", "output"],
    usage: "--input <scenario.json> --output <report.json> [--markdown <report.md>]",
    run(values) {
      const report = estimateAdaptiveCosts(readJson(values.input));
      writeJson(values.output, report);
      if (values.markdown) {
        writeFileSync(values.markdown, adaptiveCostMarkdown(report));
      }
    },
  },
  evaluate: {
    options: { input: { type: "string" }, output: { type: "string" } },
    required: ["input", "output"],
    usage: "--input <observations.json> --output <report.json>",
    run(values) {
      writeJson(
        values.output,
        evaluateAdaptiveCapture(readBoundedJson(values.input, "Adaptive observation export")),
      );
    },
  },
  jev: {
    options: { request: { type: "string" }, output: { type: "string" } },
    required: ["request", "output"],
    usage: "--request <selection-request.json> --output <ranking.json>",
    async run(values) {
      writeJson(
        values.output,
        await rankAdaptiveJev(readBoundedJson(values.request, "Adaptive selection request")),
      );
    },
  },
  select: {
    options: {
      observations: { type: "string" },
      request: { type: "string" },
      recommendations: { type: "string" },
      output: { type: "string" },
    },
    required: ["observations", "request", "output"],
    usage: "--observations <json> --request <json> [--recommendations <json>] --output <json>",
    run(values) {
      writeJson(
        values.output,
        planAdaptiveSelection(
          decodeTestObservations(readJson(values.observations)),
          readJson(values.request),
          values.recommendations ? readJson(values.recommendations) : null,
        ),
      );
    },
  },
};

async function main([command, ...rest] = process.argv.slice(2)) {
  const spec = command && Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null;
  if (!spec) {
    throw new Error(`Usage: node scripts/ci-adaptive.mjs <${Object.keys(COMMANDS).join("|")}> ...`);
  }
  const { values } = parseArgs({ args: rest, options: spec.options });
  if (spec.required.some((key) => !values[key])) {
    throw new Error(`Usage: node scripts/ci-adaptive.mjs ${command} ${spec.usage}`);
  }
  await spec.run(values);
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  await main();
}

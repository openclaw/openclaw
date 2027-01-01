import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parse } from "@babel/parser";
import { traverseFast, type Node } from "@babel/types";
import { parse as parseYaml } from "yaml";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import {
  compareRatchetCounts,
  loadRatchetReference,
  loadRatchetSnapshot,
  loadRatchetSources,
  parseRatchetArgs,
  parseRatchetCounts,
  reportRatchetFailures,
  resolveRatchetBase,
  type RatchetCountDelta,
} from "./lib/shrink-ratchet.mts";

const baselinePath = "config/model-profiles-lint-baseline.txt";
const fixes = {
  "no-self-blob-url":
    "Do NOT cite OpenClaw Git commits or blob URLs in metadata.sources. Remove self-blob links from the entire profile, including comments. git log already tracks code provenance; these citations bloat runtime bundles. Omit metadata.sources for OpenClaw-owned defaults or cite only an external primary model card or benchmark URL. Use the URL itself for external pins, not a 40-hex revision field.",
  "no-empty-profile-spec":
    "Empty shell profiles are forbidden. Bind models directly to their owning family profile until there is a concrete, verified behavioral override.",
  "no-scalar-leaf-wrapper":
    "Do NOT wrap a single scalar constant in a new leaf YAML. Put the behavioral lever on the owning family profile and read it from the resolved runtime modelProfile.",
  "no-sources-in-generated-runtime":
    "Strip metadata.sources in scripts/generate-model-profile-base.mjs before serializing runtime *.generated.ts modules. Regenerate them; do not edit generated files.",
  "no-tautological-profile-mirror-test":
    "Schema, bindings, and generated code freshness are checked globally. Test observable runtime/wire behavior (request payload, precedence, tool schema, cache prefix or fallback) instead of mirroring YAML literals.",
  "profile-leaf-count-ratchet":
    "Consolidate into the provider's family profile instead of minting another leaf YAML. Use demand-driven layering: family -> gen/route -> rare model delta only when real data diverges. A new provider family needs intentional baseline review; --prune cannot grant new allowances.",
};

type Rule = keyof typeof fixes;
const blob = /github\.com\/openclaw\/openclaw\/blob\//giu;
const inputs = [
  "*model-profiles/*.yml",
  "*profile*.generated.ts",
  "*profile*.test.ts",
  "*model-profiles/*.test.ts",
];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fields(value: unknown): number {
  if (!record(value)) {
    return value == null || (Array.isArray(value) && !value.length) ? 0 : 1;
  }
  return Object.entries(value).reduce(
    (sum, [key, field]) => sum + (key === "extends" || key === "schemaVersion" ? 0 : fields(field)),
    0,
  );
}

function mirrorTests(file: string, source: string) {
  if (
    !/model-profile|agentprofile|modelProfile|\.ya?ml|["'`]openclaw:[\w.-]+["'`]/iu.test(
      file + source,
    )
  ) {
    return 0;
  }
  let count = 0;
  const text = (node: Node) => source.slice(node.start ?? 0, node.end ?? 0);
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  traverseFast(ast, (node) => {
    if (node.type !== "CallExpression" || !/^(?:it|test)(?:\.|$)/u.test(text(node.callee))) {
      return;
    }
    const callback = node.arguments.find(
      (arg) => arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression",
    );
    if (!callback) {
      return;
    }
    let mirror = false;
    let behavior = false;
    const staticClasses = new Set<Node>();
    const computed = new Set<string>();
    traverseFast(callback.body, (call) => {
      if (call.type === "VariableDeclarator" && call.id.type === "Identifier" && call.init) {
        const init = call.init.type === "AwaitExpression" ? call.init.argument : call.init;
        if (init.type === "CallExpression" && !/parse|readFile/iu.test(text(init.callee))) {
          computed.add(call.id.name);
        }
      }
      if (call.type !== "CallExpression") {
        return;
      }
      const name = text(call.callee);
      if (
        /^(?:\w+\.)?(?:parse\w*Yaml\w*|yaml\.parse)$/iu.test(name) ||
        (/readFile/u.test(name) && /\.ya?ml/u.test(text(call))) ||
        (name === "parse" && /from ["']yaml["']/u.test(source))
      ) {
        mirror = true;
      }
      if (
        call.callee.type === "MemberExpression" &&
        call.callee.object.type === "CallExpression" &&
        text(call.callee.object.callee) === "expect" &&
        call.arguments.some((arg) => /["'`]openclaw:[\w.-]+["'`]/u.test(text(arg)))
      ) {
        staticClasses.add(call.callee.object);
      }
      if (name !== "expect" || !call.arguments[0]) {
        return;
      }
      const actual = text(call.arguments[0]);
      if (
        /(?:\.spec\b|\.metadata\b|\.appliesTo\b|^(?:yaml|parsed)\b|parse\w*Yaml)/iu.test(actual)
      ) {
        mirror = true;
      } else if (
        !computed.has(actual) &&
        !actual.includes("(") &&
        (staticClasses.has(call) || /^(?:classes|classIds?|["']openclaw:)/iu.test(actual))
      ) {
        mirror = true;
      } else {
        behavior = true;
      }
    });
    if (mirror && !behavior) {
      count += 1;
    }
  });
  return count;
}

function generatedSourceLists(source: string) {
  if (!source.includes("sources")) {
    return 0;
  }
  let count = 0;
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  const property = (node: Node, key: string) =>
    node.type === "ObjectProperty" &&
    ((node.key.type === "Identifier" && node.key.name === key) ||
      (node.key.type === "StringLiteral" && node.key.value === key));
  traverseFast(ast, (node) => {
    if (
      node.type === "ObjectProperty" &&
      property(node, "metadata") &&
      node.value.type === "ObjectExpression" &&
      node.value.properties.some((entry) => property(entry, "sources"))
    ) {
      count += 1;
    }
    const literal =
      node.type === "StringLiteral"
        ? node.value
        : node.type === "TemplateLiteral" && !node.expressions.length
          ? node.quasis[0]?.value.cooked
          : undefined;
    if (
      !literal?.includes("sources") ||
      !(literal.trimStart().startsWith("{") || /^metadata:/mu.test(literal))
    ) {
      return;
    }
    const resource: unknown = parseYaml(literal);
    if (
      record(resource) &&
      record(resource.metadata) &&
      Object.hasOwn(resource.metadata, "sources")
    ) {
      count += 1;
    }
  });
  return count;
}

function collect(sources: Map<string, string>) {
  const counts = new Map<string, number>();
  for (const [file, source] of sources) {
    const add = (rule: Rule, count = 1, owner = file) => {
      if (count > 0) {
        const key = `${rule} ${owner}`;
        counts.set(key, (counts.get(key) ?? 0) + count);
      }
    };
    if (file.endsWith(".test.ts")) {
      add("no-tautological-profile-mirror-test", mirrorTests(file, source));
      continue;
    }
    const blobs = source.match(blob)?.length ?? 0;
    if (file.endsWith(".generated.ts")) {
      add("no-sources-in-generated-runtime", generatedSourceLists(source) + blobs);
      continue;
    }
    const profile: unknown = parseYaml(source);
    if (!record(profile)) {
      throw new Error(`${file}: expected a profile mapping`);
    }
    const citations = record(profile.metadata) ? profile.metadata.sources : undefined;
    const revisions = Array.isArray(citations)
      ? citations.filter(
          (entry: unknown) =>
            record(entry) &&
            typeof entry.revision === "string" &&
            /^[\da-f]{40}$/iu.test(entry.revision),
        ).length
      : 0;
    add("no-self-blob-url", blobs + revisions);
    const size = fields(profile.spec);
    if (!size) {
      add("no-empty-profile-spec");
    }
    const tasks = record(profile.appliesTo) ? profile.appliesTo.tasks : undefined;
    const chat = Array.isArray(tasks) && tasks.includes("chat");
    if (chat) {
      add("profile-leaf-count-ratchet", 1, path.posix.dirname(file));
    }
    if (size === 1 && (chat || profile.pluginOnly === true)) {
      add("no-scalar-leaf-wrapper");
    }
  }
  return counts;
}

function readCounts(root: string, staged: boolean, ref?: string) {
  const args = ref
    ? ["ls-tree", "-r", "--name-only", "-z", ref]
    : [
        "ls-files",
        "-z",
        "--cached",
        ...(staged ? [] : ["--others", "--exclude-standard"]),
        "--",
        ...inputs,
      ];
  const files = execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\0")
    .filter((file) =>
      /(?:^|\/)model-profiles\/[^/]+\.yml$|profile.*\.(?:generated|test)\.ts$/u.test(file),
    );
  if (staged || ref) {
    return collect(loadRatchetSources(root, files, ref));
  }
  return collect(
    new Map(
      files
        .filter((file) => fs.existsSync(path.join(root, file)))
        .map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]),
    ),
  );
}

function findings(title: string, deltas: RatchetCountDelta[]) {
  return Object.entries(fixes).map(([rule, fix]) => ({
    title: `${title} [${rule}] ${fix}`,
    entries: deltas
      .filter(({ entry }) => entry.startsWith(`${rule} `))
      .map(
        ({ entry, current, allowed }) => `${entry.slice(rule.length + 1)}: ${current} > ${allowed}`,
      ),
  }));
}

function exactRenames(root: string, ref: string, staged: boolean) {
  const parts = execFileSync(
    "git",
    [
      "diff",
      "--name-status",
      "-z",
      "--find-renames=100%",
      "--diff-filter=R",
      ...(staged ? ["--cached"] : []),
      ref,
      "--",
      ...inputs,
    ],
    { cwd: root, encoding: "utf8" },
  ).split("\0");
  const moves: { from: string; to: string }[] = [];
  for (let index = 0; index + 2 < parts.length; index += 3) {
    const from = parts[index + 1];
    const to = parts[index + 2];
    if (from && to && path.posix.dirname(from) === path.posix.dirname(to)) {
      moves.push({ from, to });
    }
  }
  return moves;
}

export function main(root = process.cwd(), argv = process.argv.slice(2)) {
  try {
    const args = parseRatchetArgs(argv);
    if (args.prune && args.staged) {
      throw new Error("--prune cannot be combined with --staged");
    }
    const parseBaseline = (text: string) => {
      const counts = parseRatchetCounts(text, baselinePath);
      for (const key of counts.keys()) {
        if (!Object.keys(fixes).some((rule) => key.startsWith(`${rule} `))) {
          throw new Error(`Unknown model profile rule: ${key}`);
        }
      }
      return counts;
    };
    const ref = resolveRatchetBase(root, args);
    const reference =
      ref &&
      (loadRatchetReference(root, ref, baselinePath, parseBaseline) ??
        readCounts(root, false, ref));
    const current = readCounts(root, args.staged);
    const baseline =
      args.prune && reference && !fs.existsSync(path.join(root, baselinePath))
        ? reference
        : loadRatchetSnapshot(root, baselinePath, args.staged, parseBaseline);
    if (ref && reference) {
      for (const { from, to } of exactRenames(root, ref, args.staged)) {
        for (const rule of Object.keys(fixes)) {
          if (rule === "profile-leaf-count-ratchet") {
            continue;
          }
          const previous = `${rule} ${from}`;
          const next = `${rule} ${to}`;
          if (!current.has(next) || current.has(previous)) {
            continue;
          }
          for (const counts of args.prune ? [reference, baseline] : [reference]) {
            const allowed = counts.get(previous);
            if (allowed && !counts.has(next)) {
              counts.delete(previous);
              counts.set(next, allowed);
            }
          }
        }
      }
    }
    const delta = compareRatchetCounts(current, baseline);
    const expanded = reference ? compareRatchetCounts(baseline, reference).increased : [];
    if (
      reportRatchetFailures([
        ...findings("New model profile debt", delta.increased),
        ...findings("Baseline may only shrink", expanded),
      ])
    ) {
      return 1;
    }
    if (args.prune) {
      const rows = [...current.keys()].toSorted().map((key) => `${key}\t${current.get(key)}`);
      fs.writeFileSync(
        path.join(root, baselinePath),
        [
          "# Model profile debt by rule and path. Shrink with pnpm check:model-profiles-lint --prune.",
          ...rows,
          "",
        ].join("\n"),
      );
    } else if (
      reportRatchetFailures([
        {
          title: `Shrink ${baselinePath} with pnpm check:model-profiles-lint --prune:`,
          entries: delta.decreased.map(
            ({ entry, current: count, allowed }) => `${entry}: ${count} < ${allowed}`,
          ),
        },
      ])
    ) {
      return 1;
    }
    console.log(`Model profile lint OK: ${current.size} grandfathered entries.`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  process.exitCode = main();
}

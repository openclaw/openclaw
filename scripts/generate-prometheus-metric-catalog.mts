import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "acorn";
import { transform } from "esbuild";

type Node = { type: string; start: number; end: number; [key: string]: unknown };
type Env = ReadonlyMap<string, string>;
type MetricType = "counter" | "gauge" | "histogram";
type SourceFile = { name: string; text: string };
type MetricObservation = { name: string; type: MetricType; help: string; source: string };

export type PrometheusMetricCatalogEntry = {
  name: string;
  type: MetricType;
  help: string;
  familyLimit: number | undefined;
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIR = "extensions/diagnostics-prometheus/src";
const FAMILY_BUDGET_FILE = "prometheus-family-budget.ts";
const OUTPUT_PATH = "docs/gateway/prometheus-metrics.md";
const START_MARKER = "<!-- BEGIN GENERATED: prometheus metric catalog -->";
const END_MARKER = "<!-- END GENERATED: prometheus metric catalog -->";
const METRIC_NAME = /^openclaw_[a-z0-9_]+$/;
const RECORDER_TYPES = new Map<string, MetricType>([
  ["counter", "counter"],
  ["counterValue", "counter"],
  ["gauge", "gauge"],
  ["histogram", "histogram"],
  ["reserveHistogram", "histogram"],
]);

function isNode(value: unknown): value is Node {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

function children(node: Node): Node[] {
  const result: Node[] = [];
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      result.push(...value.filter(isNode));
    } else if (isNode(value)) {
      result.push(value);
    }
  }
  return result;
}

function walk(node: Node, visit: (node: Node, ancestors: readonly Node[]) => void): void {
  const stack: Array<{ node: Node; ancestors: readonly Node[] }> = [{ node, ancestors: [] }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    visit(next.node, next.ancestors);
    const ancestors = [...next.ancestors, next.node];
    for (const child of children(next.node).toReversed()) {
      stack.push({ node: child, ancestors });
    }
  }
}

function field(node: Node, key: string): Node | undefined {
  const value = node[key];
  return isNode(value) ? value : undefined;
}

function list(node: Node, key: string): Array<Node | null> {
  const value = node[key];
  return Array.isArray(value) ? value.map((item) => (isNode(item) ? item : null)) : [];
}

function identifierName(node: Node | undefined): string | undefined {
  return node?.type === "Identifier" && typeof node.name === "string" ? node.name : undefined;
}

class SourceScope {
  readonly constants = new Map<string, Node>();

  constructor(program: Node) {
    walk(program, (node) => {
      const name = identifierName(field(node, "id"));
      const init = field(node, "init");
      if (node.type === "VariableDeclarator" && name && init) {
        this.constants.set(name, init);
      }
    });
  }

  resolve(node: Node | undefined): Node | undefined {
    const name = identifierName(node);
    return name && this.constants.has(name) ? this.resolve(this.constants.get(name)) : node;
  }

  string(node: Node | undefined, env: Env): string | undefined {
    const name = identifierName(node);
    if (name && env.has(name)) {
      return env.get(name);
    }
    const resolved = this.resolve(node);
    if (!resolved) {
      return undefined;
    }
    if (resolved.type === "Literal" && typeof resolved.value === "string") {
      return resolved.value;
    }
    if (resolved.type === "TemplateLiteral") {
      const quasis = list(resolved, "quasis");
      const expressions = list(resolved, "expressions");
      let text = "";
      for (const [index, quasi] of quasis.entries()) {
        const value = quasi?.value;
        if (typeof value !== "object" || value === null || !("cooked" in value)) {
          return undefined;
        }
        text += String(value.cooked);
        if (index < expressions.length) {
          const part = this.string(expressions[index] ?? undefined, env);
          if (part === undefined) {
            return undefined;
          }
          text += part;
        }
      }
      return text;
    }
    return undefined;
  }

  recorderTypes(callee: Node | undefined): MetricType[] {
    const resolved = this.resolve(callee);
    if (!resolved) {
      return [];
    }
    if (resolved.type === "MemberExpression") {
      const type = RECORDER_TYPES.get(identifierName(field(resolved, "property")) ?? "");
      return type ? [type] : [];
    }
    if (resolved.type === "ConditionalExpression") {
      return [
        ...this.recorderTypes(field(resolved, "consequent")),
        ...this.recorderTypes(field(resolved, "alternate")),
      ];
    }
    return [];
  }

  loopEnvironments(ancestors: readonly Node[]): Env[] {
    let environments: Env[] = [new Map()];
    for (const ancestor of ancestors) {
      if (ancestor.type !== "ForOfStatement") {
        continue;
      }
      const declaration = list(field(ancestor, "left") ?? ancestor, "declarations")[0];
      const pattern = declaration ? field(declaration, "id") : undefined;
      const tuples = this.resolve(field(ancestor, "right"));
      if (pattern?.type !== "ArrayPattern" || tuples?.type !== "ArrayExpression") {
        continue;
      }
      const bindings = list(pattern, "elements").map((element) =>
        identifierName(element ?? undefined),
      );
      const next: Env[] = [];
      for (const tuple of list(tuples, "elements")) {
        if (tuple?.type !== "ArrayExpression") {
          continue;
        }
        const values = list(tuple, "elements");
        for (const env of environments) {
          const extended = new Map(env);
          for (const [index, binding] of bindings.entries()) {
            const value = binding ? this.string(values[index] ?? undefined, env) : undefined;
            if (binding && value !== undefined) {
              extended.set(binding, value);
            }
          }
          next.push(extended);
        }
      }
      if (next.length > 0) {
        environments = next;
      }
    }
    return environments.filter((env) => this.guardsHold(ancestors, env));
  }

  private guardsHold(ancestors: readonly Node[], env: Env): boolean {
    for (const [index, ancestor] of ancestors.entries()) {
      if (
        ancestor.type === "IfStatement" &&
        field(ancestor, "consequent") === ancestors[index + 1]
      ) {
        if (!this.conditionMayHold(field(ancestor, "test"), env)) {
          return false;
        }
      }
    }
    return true;
  }

  private conditionMayHold(test: Node | undefined, env: Env): boolean {
    if (test?.type === "LogicalExpression" && test.operator === "&&") {
      return (
        this.conditionMayHold(field(test, "left"), env) &&
        this.conditionMayHold(field(test, "right"), env)
      );
    }
    if (test?.type !== "BinaryExpression" || test.operator !== "===") {
      return true;
    }
    const left = identifierName(field(test, "left"));
    const right = field(test, "right");
    if (!left || !env.has(left) || right?.type !== "Literal" || typeof right.value !== "string") {
      return true;
    }
    return env.get(left) === right.value;
  }
}

async function parseSource(file: SourceFile): Promise<Node> {
  const { code } = await transform(file.text, {
    loader: "ts",
    format: "esm",
    sourcefile: file.name,
  });
  const program: unknown = parse(code, { ecmaVersion: "latest", sourceType: "module" });
  if (!isNode(program)) {
    throw new Error(`${file.name}: parser returned no program`);
  }
  return program;
}

export async function readPrometheusFamilyLimits(
  file: SourceFile,
): Promise<Record<string, number>> {
  const program = await parseSource(file);
  const scope = new SourceScope(program);
  const limits = scope.resolve(scope.constants.get("PROMETHEUS_FAMILY_LIMITS"));
  if (limits?.type !== "ObjectExpression") {
    throw new Error(`${file.name}: PROMETHEUS_FAMILY_LIMITS is not an object literal`);
  }
  const result: Record<string, number> = {};
  for (const property of list(limits, "properties")) {
    const key = property ? field(property, "key") : undefined;
    const value = property ? field(property, "value") : undefined;
    const name = identifierName(key) ?? (typeof key?.value === "string" ? key.value : undefined);
    if (!name || value?.type !== "Literal" || typeof value.value !== "number") {
      throw new Error(`${file.name}: unsupported PROMETHEUS_FAMILY_LIMITS entry`);
    }
    result[name] = value.value;
  }
  return result;
}

export async function collectPrometheusMetricObservations(
  files: readonly SourceFile[],
): Promise<{ observations: MetricObservation[]; mentioned: Map<string, string> }> {
  const observations: MetricObservation[] = [];
  const mentioned = new Map<string, string>();
  for (const file of files) {
    const program = await parseSource(file);
    const scope = new SourceScope(program);
    walk(program, (node, ancestors) => {
      if (
        node.type === "Literal" &&
        typeof node.value === "string" &&
        METRIC_NAME.test(node.value)
      ) {
        mentioned.set(node.value, file.name);
      }
      if (node.type !== "CallExpression") {
        return;
      }
      const callee = field(node, "callee");
      const args = list(node, "arguments").map((arg) => arg ?? undefined);
      const isHeader = identifierName(callee) === "header";
      const types = isHeader ? [] : scope.recorderTypes(callee);
      if (!isHeader && types.length === 0) {
        return;
      }
      for (const env of scope.loopEnvironments(ancestors)) {
        const name = scope.string(args[0], env);
        if (!name || !METRIC_NAME.test(name)) {
          continue;
        }
        const help = scope.string(isHeader ? args[2] : args[1], env);
        const headerType = isHeader ? scope.string(args[1], env) : undefined;
        const resolvedTypes =
          headerType === "counter" || headerType === "gauge" || headerType === "histogram"
            ? [headerType]
            : types;
        for (const type of new Set(resolvedTypes)) {
          if (help !== undefined) {
            observations.push({ name, type, help, source: file.name });
          }
        }
      }
    });
  }
  return { observations, mentioned };
}

export function buildPrometheusMetricCatalog(params: {
  observations: readonly MetricObservation[];
  mentioned: ReadonlyMap<string, string>;
  familyLimits: Readonly<Record<string, number>>;
}): PrometheusMetricCatalogEntry[] {
  const byName = new Map<string, { types: Set<MetricType>; helps: Set<string> }>();
  for (const observation of params.observations) {
    const entry = byName.get(observation.name) ?? { types: new Set(), helps: new Set() };
    entry.types.add(observation.type);
    entry.helps.add(observation.help);
    byName.set(observation.name, entry);
  }
  const names = new Set([...Object.keys(params.familyLimits), ...byName.keys()]);
  const problems: string[] = [];
  for (const [name, source] of params.mentioned) {
    if (!names.has(name) && source !== FAMILY_BUDGET_FILE) {
      names.add(name);
    }
  }
  const catalog: PrometheusMetricCatalogEntry[] = [];
  for (const name of [...names].toSorted()) {
    const entry = byName.get(name);
    if (!entry) {
      problems.push(`${name}: no recorder call with a static metric type and help text`);
      continue;
    }
    if (entry.types.size !== 1) {
      problems.push(`${name}: conflicting metric types ${[...entry.types].join(", ")}`);
      continue;
    }
    catalog.push({
      name,
      type: [...entry.types][0]!,
      help: [...entry.helps].toSorted().join(" "),
      familyLimit: params.familyLimits[name],
    });
  }
  if (problems.length > 0) {
    throw new Error(`Cannot build the Prometheus metric catalog:\n${problems.join("\n")}`);
  }
  return catalog;
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll(/\s+/g, " ").trim();
}

function renderTable(header: readonly string[], rows: readonly string[][]): string {
  const widths = header.map((cell, index) =>
    Math.max(cell.length, 3, ...rows.map((row) => row[index]!.length)),
  );
  const line = (cells: readonly string[]) =>
    `| ${cells.map((cell, index) => cell.padEnd(widths[index]!)).join(" | ")} |`;
  return [line(header), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join(
    "\n",
  );
}

export function renderPrometheusMetricCatalog(
  catalog: readonly PrometheusMetricCatalogEntry[],
): string {
  const rows = catalog.map((entry) => [
    `\`${entry.name}\``,
    entry.type,
    entry.familyLimit === undefined ? "none" : entry.familyLimit.toLocaleString("en-US"),
    escapeCell(entry.help),
  ]);
  return [
    START_MARKER,
    "<!-- Generated by `pnpm docs:prometheus-metrics:gen` from the diagnostics-prometheus plugin source. Do not edit by hand. -->",
    "",
    renderTable(["Metric", "Type", "Label-set ceiling", "Description"], rows),
    "",
    END_MARKER,
  ].join("\n");
}

export function replaceGeneratedBlock(page: string, block: string): string {
  const start = page.indexOf(START_MARKER);
  const end = page.indexOf(END_MARKER);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`${OUTPUT_PATH}: missing generated catalog markers`);
  }
  return `${page.slice(0, start)}${block}${page.slice(end + END_MARKER.length)}`;
}

function readSourceFiles(root: string): SourceFile[] {
  const directory = path.join(root, SOURCE_DIR);
  return fs
    .readdirSync(directory)
    .filter(
      (name) =>
        name.endsWith(".ts") && !/\.test\.ts$|\.test-support\.ts$|\.test-helpers\.ts$/.test(name),
    )
    .toSorted()
    .map((name) => ({ name, text: fs.readFileSync(path.join(directory, name), "utf8") }));
}

export async function renderPrometheusMetricCatalogPage(root = repoRoot): Promise<{
  outputPath: string;
  current: string;
  next: string;
}> {
  const outputPath = path.join(root, OUTPUT_PATH);
  const current = fs.readFileSync(outputPath, "utf8");
  const files = readSourceFiles(root);
  const budget = files.find((file) => file.name === FAMILY_BUDGET_FILE);
  if (!budget) {
    throw new Error(`${SOURCE_DIR}/${FAMILY_BUDGET_FILE} not found`);
  }
  const { observations, mentioned } = await collectPrometheusMetricObservations(files);
  const catalog = buildPrometheusMetricCatalog({
    observations,
    mentioned,
    familyLimits: await readPrometheusFamilyLimits(budget),
  });
  return {
    outputPath,
    current,
    next: replaceGeneratedBlock(current, renderPrometheusMetricCatalog(catalog)),
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const check = argv.includes("--check");
  if (check && argv.includes("--write")) {
    console.error("Use either --check or --write, not both.");
    return 1;
  }
  const { outputPath, current, next } = await renderPrometheusMetricCatalogPage();
  const relative = path.relative(repoRoot, outputPath);
  if (current === next) {
    console.log(`OK ${relative}`);
    return 0;
  }
  if (check) {
    console.error(
      `${relative} is out of date with the diagnostics-prometheus metric definitions. Run \`pnpm docs:prometheus-metrics:gen\`.`,
    );
    return 1;
  }
  fs.writeFileSync(outputPath, next);
  console.log(`Wrote ${relative}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";
import { expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const forbiddenOperators = new Set(["??=", "||=", "&&="]);

type Node = {
  type: string;
  operator?: string;
  source?: { value?: unknown };
  [key: string]: unknown;
};

function visit(node: Node, onNode: (current: Node) => void) {
  onNode(node);
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "loc" || key === "start" || key === "end") {
      continue;
    }
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) {
        if (child && typeof child === "object" && typeof child.type === "string") {
          visit(child as Node, onNode);
        }
      }
    } else if (value && typeof value === "object" && typeof (value as Node).type === "string") {
      visit(value as Node, onNode);
    }
  }
}

function relativeSpecifiers(node: Node): string[] {
  const found: string[] = [];
  visit(node, (current) => {
    if (
      (current.type === "ImportDeclaration" ||
        current.type === "ExportNamedDeclaration" ||
        current.type === "ExportAllDeclaration" ||
        current.type === "ImportExpression") &&
      typeof current.source?.value === "string" &&
      /^\.{1,2}\//u.test(current.source.value)
    ) {
      found.push(current.source.value);
    }
  });
  return found;
}

function parseFile(file: string): Node {
  return parse(fs.readFileSync(file, "utf8"), {
    ecmaVersion: 2022,
    sourceType: "module",
    allowHashBang: true,
    locations: false,
    onComment: [],
  }) as Node;
}

it("keeps the launcher module graph free of syntax that needs Node 15+", () => {
  const failures: string[] = [];
  const visited = new Set<string>();
  const queue = [path.join(repoRoot, "openclaw.mjs")];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (visited.has(file) || !fs.existsSync(file)) {
      continue;
    }
    visited.add(file);
    const label = path.relative(repoRoot, file);
    let program: Node;
    try {
      program = parseFile(file);
    } catch (error) {
      failures.push(`${label}: unparseable (${(error as Error).message})`);
      continue;
    }
    visit(program, (node) => {
      if (
        node.type === "AssignmentExpression" &&
        node.operator &&
        forbiddenOperators.has(node.operator)
      ) {
        failures.push(`${label}: logical assignment '${node.operator}' needs Node 15+`);
      }
      if (node.type === "StaticBlock") {
        failures.push(`${label}: class static block needs Node 16.11+`);
      }
    });
    for (const specifier of relativeSpecifiers(program)) {
      queue.push(path.resolve(path.dirname(file), specifier));
    }
  }
  const labels = [...visited].map((file) => path.relative(repoRoot, file));
  for (const required of [
    "openclaw.mjs",
    "cli-invocation.mjs",
    "node-host-launcher.mjs",
    "runtime-process-scripts.generated.mjs",
  ]) {
    expect(labels).toContain(required);
  }
  expect(failures).toEqual([]);
});

import path from "node:path";

function visit(node, callback, owner, parents = []) {
  if (!node || typeof node !== "object") {
    return;
  }
  const current = ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
    node.type,
  )
    ? node
    : owner;
  const lineage = current !== owner ? [...parents, current] : parents;
  callback(node, current, lineage);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      value.forEach((child) => visit(child, callback, current, lineage));
    } else if (value && typeof value === "object") {
      visit(value, callback, current, lineage);
    }
  }
}

export function createStandaloneArtifactAdapter({ runtimeRoot, embeddedPaths, parse }) {
  if (!Object.keys(embeddedPaths).some((entry) => entry.startsWith("dist/extensions/"))) {
    throw new Error("Standalone artifacts require embedded bundled plugin entries");
  }
  const bundledEntries = Object.keys(embeddedPaths).filter((entry) =>
    /^dist(?:-runtime)?\/extensions\/[^/]+\/.+\.[cm]?js$/.test(entry),
  );
  const bootstrap = `(() => {
  const bundledEntries = new Set(${JSON.stringify(bundledEntries)});
  const physical = (value) => {
    if (typeof value !== "string") return;
    if (value.startsWith("file:")) value = fileURLToPath(value);
    return path.isAbsolute(value) ? path.resolve(value) : undefined;
  };
  const relative = (value) => {
    const filename = physical(value);
    return filename && path.relative(root, filename).split(path.sep).join("/");
  };
  let requireEmbedded;
  globalThis.__openclawStandaloneLoadPluginModule = (target) => {
    const entry = relative(target);
    if (!bundledEntries.has(entry)) return;
    requireEmbedded ??= globalThis.__openclawStandaloneCreateRequire(
      import.meta.require("node:module").createRequire, path.join(root, "openclaw.mjs"));
    return { moduleExport: requireEmbedded(entries(entry)) };
  };
})();
`;
  return {
    bootstrap,
    transform({ filename, contents }) {
      if (
        !filename.startsWith(runtimeRoot + path.sep) ||
        !contents.includes("sourceTransformFallbacks")
      ) {
        return { contents, count: 0 };
      }
      const ast = parse(contents, { ecmaVersion: "latest", sourceType: "module" });
      const loaderCounters = new Map();
      visit(ast, (node, owner, parents) => {
        if (
          owner &&
          node.type === "AssignmentExpression" &&
          node.operator === "+=" &&
          node.right.type === "Literal" &&
          node.right.value === 1 &&
          node.left.type === "MemberExpression" &&
          !node.left.computed &&
          node.left.object.type === "Identifier" &&
          ["calls", "nativeHits", "sourceTransformFallbacks", "sourceTransformForced"].includes(
            node.left.property.name,
          )
        ) {
          const counters = loaderCounters.get(owner) ?? { parents, objects: new Map() };
          const object = counters.objects.get(node.left.object.name) ?? new Map();
          object.set(node.left.property.name, node);
          counters.objects.set(node.left.object.name, object);
          loaderCounters.set(owner, counters);
        }
      });
      const edits = [];
      for (const [owner, { parents, objects }] of loaderCounters) {
        for (const [name, counters] of objects) {
          if (counters.size !== 4) {
            continue;
          }
          const loader = parents.at(-2);
          if (
            owner.params.length !== 0 ||
            loader?.params.length !== 1 ||
            loader.params[0].type !== "Identifier"
          ) {
            throw new Error(`Unsupported standalone plugin loader callback in ${filename}`);
          }
          const target = loader.params[0].name;
          if (owner.body.type !== "BlockStatement") {
            throw new Error(`Unsupported standalone plugin loader body in ${filename}`);
          }
          const offset = owner.body.start + 1;
          edits.push([
            offset,
            offset,
            `\nconst __openclawStandaloneLoadedPlugin = globalThis.__openclawStandaloneLoadPluginModule(${target});\nif (__openclawStandaloneLoadedPlugin !== undefined) { ${name}.calls += 1; ${name}.nativeHits += 1; return __openclawStandaloneLoadedPlugin.moduleExport; }\n`,
          ]);
        }
      }
      let transformed = contents;
      for (const [start, end, replacement] of edits.toSorted((left, right) => right[0] - left[0])) {
        transformed = transformed.slice(0, start) + replacement + transformed.slice(end);
      }
      return { contents: transformed, count: edits.length };
    },
  };
}

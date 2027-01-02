import { Parser } from "acorn";

class AppendOnlyScopeNames extends Array {
  firstIndices = new Map();

  push(...names) {
    const start = this.length;
    const length = super.push(...names);
    for (let index = 0; index < names.length; index += 1) {
      const name = names[index];
      if (!this.firstIndices.has(name)) {
        this.firstIndices.set(name, start + index);
      }
    }
    return length;
  }

  indexOf(name, fromIndex = 0) {
    return fromIndex === 0 ? (this.firstIndices.get(name) ?? -1) : super.indexOf(name, fromIndex);
  }
}

const ArtifactParser = Parser.extend(
  (BaseParser) =>
    class extends BaseParser {
      enterScope(flags) {
        super.enterScope(flags);
        const scope = this.currentScope();
        scope.lexical = new AppendOnlyScopeNames();
        scope.var = new AppendOnlyScopeNames();
        scope.functions = new AppendOnlyScopeNames();
      }
    },
);

/**
 * Visit completed statements without retaining the full Program AST.
 * @param {string} source
 * @param {{ sourceType: "script" | "module", allowHashBang?: boolean, allowReturnOutsideFunction?: boolean }} options
 * @param {(statements: import("acorn").Program["body"]) => void} visit
 */
export function visitJavaScriptStatements(source, options, visit) {
  /** @type {import("acorn").Program} */
  const program = {
    type: "Program",
    start: 0,
    end: 0,
    sourceType: options.sourceType,
    body: [],
  };
  // Acorn appends each completed top-level statement here. Deliver the fresh
  // batch without retaining its AST or requesting per-token callbacks.
  // Visitors can run before a later parse error; failed scans must be discarded.
  program.body.push = (...statements) => {
    visit(statements);
    return 0;
  };
  ArtifactParser.parse(source, { ecmaVersion: "latest", ...options, program });
}

class ImportParser extends ArtifactParser {
  finishNode(node, type) {
    const completed = super.finishNode(node, type);
    if (
      type === "ImportDeclaration" ||
      type === "ExportNamedDeclaration" ||
      type === "ExportAllDeclaration" ||
      type === "ImportExpression" ||
      type === "CallExpression"
    ) {
      this.visitImport(completed);
    }
    return completed;
  }
}

/**
 * @param {string} source
 * @param {(node: import("acorn").ImportDeclaration | import("acorn").ExportNamedDeclaration | import("acorn").ExportAllDeclaration | import("acorn").ImportExpression | import("acorn").CallExpression) => void} visit
 */
export function visitJavaScriptImports(source, visit) {
  const program = { type: "Program", start: 0, end: 0, sourceType: "module", body: [] };
  program.body.push = () => 0;
  const parser = new ImportParser(
    { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, program },
    source,
  );
  parser.visitImport = visit;
  parser.parse();
}

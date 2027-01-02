import * as ts from "typescript/ast";

function isTypeOnlyImportDeclaration(node: ts.ImportDeclaration) {
  const clause = node.importClause;
  return Boolean(
    clause &&
    (clause.phaseModifier === ts.SyntaxKind.TypeKeyword ||
      (!clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every((element) => element.isTypeOnly))),
  );
}

function isTypeOnlyExportDeclaration(node: ts.ExportDeclaration) {
  const clause = node.exportClause;
  return (
    node.isTypeOnly ||
    Boolean(
      clause &&
      ts.isNamedExports(clause) &&
      clause.elements.length > 0 &&
      clause.elements.every((element) => element.isTypeOnly),
    )
  );
}

export function isTypeOnlyModuleReference(node: ts.Node) {
  if (ts.isImportDeclaration(node)) {
    return isTypeOnlyImportDeclaration(node);
  }
  if (ts.isExportDeclaration(node)) {
    return isTypeOnlyExportDeclaration(node);
  }
  return ts.isImportTypeNode(node) || (ts.isImportEqualsDeclaration(node) && node.isTypeOnly);
}

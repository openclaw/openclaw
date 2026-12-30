const WRAPPERS = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

export function isWrapper(node) {
  return WRAPPERS.has(node?.type);
}

export function unwrap(node) {
  let current = node;
  while (isWrapper(current)) {
    current = current.expression;
  }
  return current;
}

export function indexReferences(context, references) {
  for (const scope of context.sourceCode.scopeManager.scopes) {
    for (const reference of scope.references) {
      references.set(reference.identifier.start, reference.resolved);
    }
  }
}

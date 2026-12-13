const BUILDERS = new Set(["buildChannelInboundEventContext", "finalizeInboundContext"]);
const WRAPPERS = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

function unwrap(node) {
  let current = node;
  while (current && WRAPPERS.has(current.type)) {
    current = current.expression;
  }
  return current;
}

export default {
  meta: {
    type: "problem",
    messages: {
      hostBuilder:
        "Bundled channels must build contexts through runtime.channel.inbound.buildContext.",
    },
  },
  create(context) {
    const filename = context.physicalFilename.replaceAll("\\", "/");
    if (
      !/(?:^|\/)extensions\/[^/]+\/src\/.*\.tsx?$/u.test(filename) ||
      /(?:\.test\.tsx?$|test-helpers|test-support|test-harness|\.e2e\.)/u.test(filename) ||
      !/buildChannelInboundEventContext|finalizeInboundContext/u.test(context.sourceCode.text)
    ) {
      return {};
    }
    const references = new Map();
    function isBuilder(expression) {
      const node = unwrap(expression);
      if (!node) {
        return false;
      }
      if (node.type === "Identifier") {
        const definition = references.get(node.start)?.defs[0];
        return (
          definition?.type === "ImportBinding" &&
          definition.node.type === "ImportSpecifier" &&
          BUILDERS.has(definition.node.imported.name ?? definition.node.imported.value)
        );
      }
      if (node.type !== "MemberExpression") {
        return false;
      }
      const name = node.computed ? node.property.value : node.property.name;
      const receiver = unwrap(node.object);
      const definition =
        receiver?.type === "Identifier" ? references.get(receiver.start)?.defs[0] : undefined;
      return (
        BUILDERS.has(name) &&
        definition?.type === "ImportBinding" &&
        definition.node.type === "ImportNamespaceSpecifier"
      );
    }
    return {
      Program() {
        for (const scope of context.sourceCode.scopeManager.scopes) {
          for (const reference of scope.references) {
            references.set(reference.identifier.start, reference.resolved);
          }
        }
      },
      CallExpression(node) {
        if (isBuilder(node.callee)) {
          context.report({ node: node.callee, messageId: "hostBuilder" });
        }
      },
      LogicalExpression(node) {
        if (node.operator === "??" && isBuilder(node.right)) {
          context.report({ node: node.right, messageId: "hostBuilder" });
        }
      },
    };
  },
};

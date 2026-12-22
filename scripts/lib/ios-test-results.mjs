function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid-json-object");
  }
  return value;
}

export function requireExactTestResults(value, expectedIds) {
  const cases = [];
  const visit = (entry, bundle) => {
    const node = object(entry);
    const owner =
      node.nodeType === "UI test bundle"
        ? typeof node.name === "string"
          ? node.name
          : undefined
        : node.nodeType === "Unit test bundle" || node.nodeType === "UI test bundle"
          ? undefined
          : bundle;
    if (node.nodeType === "Test Case") {
      cases.push({ node, bundle: owner });
    }
    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) {
        throw new Error("invalid-test-children");
      }
      node.children.forEach((child) => visit(child, owner));
    }
  };
  const roots = object(value).testNodes;
  if (!Array.isArray(roots)) {
    throw new Error("missing-test-nodes");
  }
  roots.forEach((node) => visit(node));
  if (cases.some(({ node }) => node.result === "Skipped")) {
    throw new Error("test-skipped");
  }
  if (cases.length !== expectedIds.length) {
    throw new Error("test-identity-or-result");
  }
  const remaining = new Set(expectedIds.map((identifier) => `${identifier}()`));
  for (const { node, bundle } of cases) {
    if (!remaining.delete(`${bundle}/${node.nodeIdentifier}`) || node.result !== "Passed") {
      throw new Error("test-identity-or-result");
    }
  }
  for (const { node } of cases) {
    let repetitions = 0;
    let runs = 0;
    const checkRuns = (entry) => {
      if (entry.nodeType === "Repetition") {
        repetitions++;
      }
      if (entry.nodeType === "Test Case Run") {
        runs++;
      }
      if (entry.result !== undefined && entry.result !== "Passed") {
        throw new Error("failed-test-child");
      }
      entry.children?.forEach(checkRuns);
    };
    checkRuns(node);
    if (repetitions > 1 || runs > 1) {
      throw new Error("repeated-test");
    }
  }
  return expectedIds.map((testIdentifier) => ({ testIdentifier, testResult: "Passed" }));
}

export function findUnmatchedSelectors(value, selectors) {
  const ids = [];
  const visit = (node) => {
    if (typeof node.nodeIdentifierURL === "string") {
      ids.push(decodeURIComponent(node.nodeIdentifierURL).replace(/^test:\/\/[^/]+\/[^/]+\//, ""));
    }
    node.children?.forEach(visit);
  };
  object(value).testNodes?.forEach(visit);
  return selectors.filter(
    (selector) =>
      !ids.some(
        (id) => id === selector || id.startsWith(`${selector}/`) || id.startsWith(`${selector}(`),
      ),
  );
}

export function summarizeTestResultShape(value, expectedIds) {
  const nodeTypes = {};
  const bundleTypes = [];
  const results = [];
  const identifierForms = [];
  const expectedForms = expectedIds.map((identifier) => {
    const relative = identifier.slice(identifier.indexOf("/") + 1);
    const separator = relative.lastIndexOf("/");
    return {
      canonical: `${relative}()`,
      escaped: `${relative.slice(0, separator + 1)}\`${relative.slice(separator + 1)}\`()`,
    };
  });
  const types = new Set([
    "Test Plan",
    "Test Bundle",
    "Unit test bundle",
    "UI test bundle",
    "Test Suite",
    "Test Case",
    "Test Case Run",
    "Repetition",
  ]);
  const outcomes = new Set(["Passed", "Failed", "Skipped", "Expected Failure"]);
  const root = value && typeof value === "object" ? value : {};
  const pending = Array.isArray(root.testNodes) ? root.testNodes.slice(0, 256) : [];
  const unmatchedSelectors = new Set(expectedIds);
  let truncated = Array.isArray(root.testNodes) && root.testNodes.length > 256;
  let visited = 0;
  while (pending.length && visited < 256) {
    visited++;
    const entry = pending.shift();
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const node = entry;
    if (typeof node.nodeIdentifierURL === "string") {
      try {
        const id = decodeURIComponent(node.nodeIdentifierURL).replace(
          /^test:\/\/[^/]+\/[^/]+\//,
          "",
        );
        for (const selector of unmatchedSelectors) {
          if (id === selector || id.startsWith(`${selector}/`) || id.startsWith(`${selector}(`)) {
            unmatchedSelectors.delete(selector);
          }
        }
      } catch {}
    }
    const type =
      typeof node.nodeType === "string" && types.has(node.nodeType) ? node.nodeType : "other";
    nodeTypes[type] = (nodeTypes[type] ?? 0) + 1;
    if (expectedIds.some((id) => id.split("/")[0] === node.name)) {
      bundleTypes.push(type);
    }
    if (type === "Test Case") {
      results.push(
        typeof node.result === "string" && outcomes.has(node.result) ? node.result : "other",
      );
      identifierForms.push(
        typeof node.nodeIdentifier !== "string"
          ? "missing"
          : expectedForms.some((form) => node.nodeIdentifier === form.canonical)
            ? "canonical"
            : expectedForms.some((form) => node.nodeIdentifier === form.escaped)
              ? "swift-escaped"
              : "other",
      );
    }
    if (Array.isArray(node.children)) {
      const remaining = 256 - visited - pending.length;
      if (node.children.length > remaining) {
        truncated = true;
      }
      pending.push(...node.children.slice(0, remaining));
    }
  }
  return {
    visited,
    truncated,
    nodeTypes,
    bundleTypes,
    results,
    identifierForms,
    unmatchedSelectors: [...unmatchedSelectors],
  };
}

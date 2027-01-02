type Registration = {
  callback: () => void;
  subtree: boolean;
  characterData: boolean;
  active: boolean;
};
const documents = new WeakMap<Document, ReturnType<typeof createContentObserver>>();

function createMutationTargetLookup(targets: ReadonlyMap<Node, unknown>) {
  const nearest = new Map<Node, Node | null>();
  const trail: Node[] = [];
  return (start: Node | null): Node | null => {
    let node = start;
    trail.length = 0;
    while (node && !targets.has(node)) {
      const cached = nearest.get(node);
      if (cached !== undefined) {
        node = cached;
        break;
      }
      trail.push(node);
      node = node.parentNode;
    }
    for (const skipped of trail) {
      nearest.set(skipped, node);
    }
    return node;
  };
}

export function createMutationBatchObserver<T extends { active: boolean }>(
  targets: ReadonlyMap<Node, ReadonlySet<T>>,
  config: {
    options: (node: Node) => MutationObserverInit;
    filterRecord?: (record: MutationRecord) => boolean;
    matches?: (record: MutationRecord, node: Node, registration: T) => boolean;
    notify: (registration: T) => void;
  },
) {
  let rebuildQueued = false;
  const deliver = (records: MutationRecord[]) => {
    const changes = config.filterRecord ? records.filter(config.filterRecord) : records;
    if (changes.length === 0) {
      return;
    }
    const findTarget = createMutationTargetLookup(targets);
    const pending = new Set<T>();
    for (const record of changes) {
      for (let node = findTarget(record.target); node; node = findTarget(node.parentNode)) {
        for (const registration of targets.get(node) ?? []) {
          if (!config.matches || config.matches(record, node, registration)) {
            pending.add(registration);
          }
        }
      }
    }
    for (const registration of pending) {
      if (registration.active) {
        try {
          config.notify(registration);
        } catch (error) {
          reportError(error);
        }
      }
    }
  };
  const observer = new MutationObserver(deliver);
  const observe = (node: Node) => observer.observe(node, config.options(node));
  const rebuild = () => {
    if (rebuildQueued) {
      return;
    }
    rebuildQueued = true;
    queueMicrotask(() => {
      rebuildQueued = false;
      deliver(observer.takeRecords());
      observer.disconnect();
      targets.forEach((_registrations, node) => observe(node));
    });
  };
  return { observe, rebuild, disconnect: () => observer.disconnect() };
}

function createContentObserver(document: Document) {
  const targets = new Map<Node, Set<Registration>>();
  const observer = createMutationBatchObserver(targets, {
    options(node) {
      let subtree = false;
      let characterData = false;
      for (const registration of targets.get(node) ?? []) {
        subtree ||= registration.subtree;
        characterData ||= registration.characterData;
      }
      return { childList: true, characterData, subtree };
    },
    matches: (record, node, registration) =>
      (record.type === "childList" || registration.characterData) &&
      (registration.subtree || record.target === node),
    notify: (registration) => registration.callback(),
  });
  return {
    register(
      nodes: readonly Node[],
      callback: () => void,
      subtree: boolean,
      characterData: boolean,
    ) {
      const registration = { callback, subtree, characterData, active: true };
      for (const node of nodes) {
        let registrations = targets.get(node);
        if (!registrations) {
          registrations = new Set();
          targets.set(node, registrations);
        }
        registrations.add(registration);
        observer.observe(node);
      }
      return () => {
        if (!registration.active) {
          return;
        }
        registration.active = false;
        let removed = false;
        for (const node of nodes) {
          const registrations = targets.get(node);
          registrations?.delete(registration);
          if (registrations?.size === 0) {
            targets.delete(node);
            removed = true;
          } else if (registrations && (subtree || characterData)) {
            observer.observe(node);
          }
        }
        if (targets.size === 0) {
          observer.disconnect();
          documents.delete(document);
        } else if (removed) {
          observer.rebuild();
        }
      };
    },
  };
}

export function observeTooltipContent(
  document: Document,
  nodes: readonly Node[],
  callback: () => void,
  { subtree = true, characterData = false }: { subtree?: boolean; characterData?: boolean } = {},
) {
  if (nodes.length === 0) {
    return () => {};
  }
  let observation = documents.get(document);
  if (!observation) {
    observation = createContentObserver(document);
    documents.set(document, observation);
  }
  return observation.register(nodes, callback, subtree, characterData);
}

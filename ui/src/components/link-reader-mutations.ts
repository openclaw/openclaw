import { createMutationBatchObserver } from "./tooltip-mutations.ts";

type Registration = { notify: () => void; active: boolean };
const documents = new WeakMap<Document, ReturnType<typeof createInlineObserver>>();

function isElementNode(node: Node): node is Element {
  return node.nodeType === Node.ELEMENT_NODE;
}

function containsAnchor(nodes: NodeList): boolean {
  for (const node of nodes) {
    if (
      isElementNode(node) &&
      (node.localName === "a" || node.getElementsByTagName("a").length > 0)
    ) {
      return true;
    }
  }
  return false;
}

function createInlineObserver(document: Document) {
  const targets = new Map<Node, Set<Registration>>();
  const observer = createMutationBatchObserver(targets, {
    options: () => ({
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["href"],
    }),
    filterRecord: (record) =>
      record.type !== "childList" ||
      !isElementNode(record.target) ||
      record.target.localName !== "a" ||
      containsAnchor(record.addedNodes) ||
      containsAnchor(record.removedNodes),
    notify: (registration) => registration.notify(),
  });
  return {
    register(host: HTMLElement, notify: () => void) {
      const registration = { notify, active: true };
      let registrations = targets.get(host);
      if (!registrations) {
        registrations = new Set();
        targets.set(host, registrations);
        observer.observe(host);
      }
      registrations.add(registration);
      return () => {
        if (!registration.active) {
          return;
        }
        registration.active = false;
        registrations.delete(registration);
        if (registrations.size > 0) {
          return;
        }
        targets.delete(host);
        if (targets.size === 0) {
          observer.disconnect();
          documents.delete(document);
        } else {
          observer.rebuild();
        }
      };
    },
  };
}

export function observeLinkReaderInline(host: HTMLElement, notify: () => void): () => void {
  const document = host.ownerDocument;
  let owner = documents.get(document);
  if (!owner) {
    owner = createInlineObserver(document);
    documents.set(document, owner);
  }
  return owner.register(host, notify);
}

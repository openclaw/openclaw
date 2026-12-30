type AttachmentContextCopy = { name: string; href?: string };

const attachmentContextCopies = new WeakMap<Element, () => AttachmentContextCopy | null>();

export function attachmentContextCopyRef(read: () => AttachmentContextCopy | null) {
  return (element: Element) => {
    attachmentContextCopies.set(element, read);
  };
}

export function readAttachmentContextCopy(element: Element): AttachmentContextCopy | null {
  return attachmentContextCopies.get(element)?.() ?? null;
}

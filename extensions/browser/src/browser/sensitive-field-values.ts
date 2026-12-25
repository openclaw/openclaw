import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { axValue, type CdpProtocolSend, type RawAXNode } from "./cdp-ax.js";
import { CONTENT_ROLES, INTERACTIVE_ROLES } from "./snapshot-roles.js";

export const REDACTED_FIELD_VALUE = "[redacted]";

export const VALUE_FIELD_ROLES: ReadonlySet<string> = new Set([
  "combobox",
  "searchbox",
  "spinbutton",
  "textbox",
]);

const SENSITIVE_AUTOCOMPLETE =
  /(?:^|\s)(?:cc-csc|cc-number|current-password|new-password|one-time-code)(?:$|\s)/i;

export const SNAPSHOT_FIELD_POLICY = {
  passwordMarker: "data-openclaw-password",
  autocompletePattern: SENSITIVE_AUTOCOMPLETE.source,
};

export type FieldDescriptor = {
  tagName: string;
  type?: string | null;
  autocomplete?: string | null;
  value?: string;
};

type SnapshotValueNode = {
  role?: string;
  name?: string;
  description?: string;
  value?: string | number | boolean;
  children?: SnapshotValueNode[];
};

export function isPasswordPlaceholder(value: SnapshotValueNode["value"]): boolean {
  return /^[•●]+$/u.test(String(value));
}

export function describeSnapshotFields(
  input: Element | Element[],
  policy: typeof SNAPSHOT_FIELD_POLICY & { visibleOnly?: boolean; metadataOnly?: boolean },
): (FieldDescriptor | null | undefined)[] {
  const elements = Array.isArray(input) ? input : [input];
  const autocompletePattern = new RegExp(policy.autocompletePattern, "i");
  return elements.map((element) => {
    let field: FieldDescriptor | null = null;
    try {
      if (!(element instanceof Element)) {
        return null;
      }
      if (policy.visibleOnly) {
        let visible: boolean;
        try {
          visible = Element.prototype.checkVisibility.call(element, { visibilityProperty: true });
        } catch {
          visible =
            element.getClientRects().length > 0 &&
            getComputedStyle(element).visibility === "visible";
        }
        if (!visible) {
          return undefined;
        }
      }
      const type = Element.prototype.getAttribute.call(element, "type");
      const marked = Element.prototype.hasAttribute.call(element, policy.passwordMarker);
      if (element instanceof HTMLInputElement && (marked || type?.toLowerCase() === "password")) {
        if (
          !marked &&
          !policy.metadataOnly &&
          !Element.prototype.toggleAttribute.call(element, policy.passwordMarker, true)
        ) {
          return null;
        }
        field = { tagName: "INPUT", type: "password", autocomplete: null };
      } else {
        const autocomplete = Element.prototype.getAttribute.call(element, "autocomplete");
        field = { tagName: element.tagName, type, autocomplete };
        if (!autocompletePattern.test(autocomplete ?? "")) {
          return field;
        }
      }
      if (policy.metadataOnly) {
        return field;
      }
      if (element instanceof HTMLInputElement) {
        field.value = Reflect.get(HTMLInputElement.prototype, "value", element);
      } else if (element instanceof HTMLTextAreaElement) {
        field.value = Reflect.get(HTMLTextAreaElement.prototype, "value", element);
      }
      return field;
    } catch {
      return field;
    }
  });
}

function normalizeSnapshotText(text: string): string {
  return text.replace(/[\u200b\u00ad]/g, "").replace(/\s+/g, " ");
}

function linkLabelKey(text: string): string {
  return normalizeSnapshotText(text).trim().slice(0, 121).replaceAll(" ", "");
}

function compactSnapshotPart(part: string, boundaries: Set<number>, start: number): string {
  let offset = start;
  const words = normalizeSnapshotText(part).split(" ");
  for (const word of words) {
    boundaries.add(offset);
    offset += word.length;
  }
  return words.join("");
}

export const SNAPSHOT_FIELD_EXPRESSION = `(element) => (${describeSnapshotFields.toString()})(element, ${JSON.stringify(SNAPSHOT_FIELD_POLICY)})[0]`;

export class SensitiveSnapshotValues {
  private readonly values = new Set<string>();
  private missingValue = false;
  private readonly maskedLinkLabels = new Set<string>();
  private readonly budget: { remaining: number };

  constructor(capture?: SensitiveSnapshotValues) {
    this.budget = capture?.budget ?? { remaining: 1_000_000 };
  }

  private spendComparisons(count: number): boolean {
    this.budget.remaining -= count;
    return this.budget.remaining >= 0;
  }

  addField(node: SnapshotValueNode, field: FieldDescriptor | null) {
    const rendered = node.value;
    const live = field?.value;
    if (
      !rendered &&
      live === undefined &&
      node.name &&
      !VALUE_FIELD_ROLES.has(node.role?.toLowerCase() ?? "")
    ) {
      if (!field) {
        this.add(node.name);
      } else if (field.type === "password") {
        this.missingValue = true;
      }
    }
    if (!live && isPasswordPlaceholder(rendered)) {
      this.missingValue = true;
    }
    this.add(live);
    this.add(rendered);
    return Boolean(String(rendered ?? "") || live);
  }

  addObservedValue(value: string | null) {
    if (value === null) {
      this.missingValue = true;
    } else {
      this.add(value);
    }
  }

  get needsRedaction() {
    return this.missingValue || this.values.size > 0;
  }

  add(value: SnapshotValueNode["value"]) {
    const text = normalizeSnapshotText(String(value ?? "")).replaceAll(" ", "");
    if (text) {
      this.values.add(text);
    }
  }

  matchText(
    parts: string[],
    mask?: (index: number, piece?: string) => void,
    boundaries = new Set<number>(),
  ): boolean {
    if (!this.values.size) {
      return false;
    }
    let length = 0;
    const compact = parts.map((part) => {
      const text = compactSnapshotPart(part, boundaries, length);
      length += text.length;
      return text;
    });
    const text = compact.join("");
    const searchCost = Math.max(parts.length, Math.ceil(text.length / 64));
    let matched = false;
    for (const needle of this.values) {
      let first = 0;
      let offset = 0;
      let from = 0;
      while (from < text.length) {
        if (!this.spendComparisons(searchCost)) {
          if (mask) {
            for (let index = 0; index < parts.length; index++) {
              mask(index);
            }
          }
          return true;
        }
        const start = text.indexOf(needle, from);
        if (start < 0) {
          break;
        }
        from = start + 1;
        const end = start + needle.length;
        if (
          /^\d+$/.test(needle) &&
          ((!boundaries.has(start) && /\d/.test(text.charAt(start - 1))) ||
            (!boundaries.has(end) && /\d/.test(text.charAt(end))))
        ) {
          continue;
        }
        if (!mask) {
          return true;
        }
        while (first < compact.length && offset + compact[first]!.length <= start) {
          offset += compact[first++]!.length;
        }
        // A later match may start in this same part, even before this match ends.
        let cursor = offset;
        for (let index = first; index < compact.length && cursor < end; index++) {
          const next = cursor + compact[index]!.length;
          mask(index, text.slice(Math.max(start, cursor), Math.min(end, next)));
          matched = true;
          cursor = next;
        }
      }
    }
    return matched;
  }

  rememberMaskedLink(text: string) {
    const label = linkLabelKey(text);
    if (label) {
      this.maskedLinkLabels.add(label);
    }
  }

  redactLinkText(text: string, ariaLabel?: string): string {
    // The DOM can include decorations excluded from the accessibility tree.
    if (
      ariaLabel &&
      (this.maskedLinkLabels.has(linkLabelKey(ariaLabel)) ||
        this.redactLabel(ariaLabel, 120) === REDACTED_FIELD_VALUE)
    ) {
      return REDACTED_FIELD_VALUE;
    }
    // Match the complete display text. A masked "Account" must not hide "Account settings".
    const label = linkLabelKey(text);
    return this.maskedLinkLabels.has(label) ? REDACTED_FIELD_VALUE : this.redactLabel(text, 120);
  }

  redactLabel(text: string, limit: number): string {
    if (text.length > limit) {
      const sample = normalizeSnapshotText(text.slice(0, limit + 1)).replaceAll(" ", "");
      const visibleLength = normalizeSnapshotText(text.slice(0, limit)).replaceAll(" ", "").length;
      for (const value of this.values) {
        const first = Math.max(0, sample.length - value.length + 1);
        if (!this.spendComparisons(Math.max(1, visibleLength - first))) {
          return REDACTED_FIELD_VALUE;
        }
        for (let start = first; start < visibleLength; start++) {
          if (value.startsWith(sample.slice(start))) {
            return REDACTED_FIELD_VALUE;
          }
        }
      }
    }
    return truncateUtf16Safe(this.redact(text), limit);
  }

  redactSelection(role: string | undefined, value: string): string {
    return /^(?:option|combobox|listbox)$/i.test(role ?? "") ? this.redact(value) : value;
  }

  redact(text: string): string {
    if (!text || !this.needsRedaction) {
      return text;
    }
    return this.missingValue || this.budget.remaining <= 0 || this.matchText([text])
      ? REDACTED_FIELD_VALUE
      : text;
  }
}

export function parseFieldDescriptor(value: unknown): FieldDescriptor | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  // SAFETY: The object check permits property reads; each field is validated below.
  const record = value as Record<string, unknown>;
  const { tagName, type, autocomplete } = record;
  if (
    typeof tagName !== "string" ||
    (typeof type !== "string" && type !== null) ||
    (typeof autocomplete !== "string" && autocomplete !== null)
  ) {
    return null;
  }
  return {
    tagName,
    type,
    autocomplete,
    value: typeof record.value === "string" ? record.value : undefined,
  };
}

export function isSensitiveFieldDescriptor(field: FieldDescriptor): boolean {
  if (field.tagName.toLowerCase() === "input" && field.type?.toLowerCase() === "password") {
    return true;
  }
  return SENSITIVE_AUTOCOMPLETE.test(field.autocomplete ?? "");
}

function isFieldCandidate(role: string, value: SnapshotValueNode["value"]): boolean {
  return Boolean(value) || role === "button" || VALUE_FIELD_ROLES.has(role);
}

export function findSnapshotFields<
  T extends Omit<SnapshotValueNode, "children"> & { children?: T[] },
>(root: T): T[] {
  const fields: T[] = [];
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    const role = node.role?.trim().toLowerCase() ?? "";
    const caption =
      node.name && role !== "statictext" && role !== "inlinetextbox" && role !== "rootwebarea";
    if (caption || isFieldCandidate(role, node.value)) {
      fields.push(node);
    }
    for (const child of node.children?.toReversed() ?? []) {
      pending.push(child);
    }
  }
  return fields;
}

export function redactSnapshotFieldValue(
  field: SnapshotValueNode,
  sensitive: SensitiveSnapshotValues,
): void {
  const pending = [field];
  const seen = new Set<SnapshotValueNode>();
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (seen.has(node)) {
      continue;
    }
    seen.add(node);
    if (node.value !== undefined && String(node.value)) {
      if (node !== field && node.value !== REDACTED_FIELD_VALUE) {
        sensitive.add(node.value);
      }
      node.value = REDACTED_FIELD_VALUE;
    }
    if (node !== field && node.name?.trim()) {
      node.name = REDACTED_FIELD_VALUE;
    }
    for (const child of node.children ?? []) {
      pending.push(child);
    }
  }
}

async function describeFieldViaCdp(
  send: CdpProtocolSend,
  backendNodeId: number,
  unmarkedPasswords: number[],
): Promise<FieldDescriptor | null> {
  // SAFETY: DOM.describeNode returns the native node name and alternating string attributes.
  const described = (await send("DOM.describeNode", { backendNodeId }).catch(() => null)) as {
    node?: { nodeName?: string; attributes?: string[] };
  } | null;
  const node = described?.node;
  const attributes = node?.attributes ?? [];
  const attribute = (name: string) => {
    for (let index = 0; index + 1 < attributes.length; index += 2) {
      if (attributes[index]!.toLowerCase() === name) {
        return attributes[index + 1];
      }
    }
    return undefined;
  };
  const marked = attribute(SNAPSHOT_FIELD_POLICY.passwordMarker) !== undefined;
  const field = node?.nodeName
    ? {
        tagName: node.nodeName,
        type: marked ? "password" : attribute("type"),
        autocomplete: attribute("autocomplete"),
      }
    : null;
  if (field && (field.tagName.toLowerCase() !== "input" || !isSensitiveFieldDescriptor(field))) {
    return field;
  }
  const resolved = asOptionalRecord(
    await send("DOM.resolveNode", { backendNodeId }).catch(() => null),
  );
  const objectId = asOptionalRecord(resolved?.object)?.objectId;
  if (typeof objectId === "string") {
    try {
      const reply = asOptionalRecord(
        await send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: `function() { return (${SNAPSHOT_FIELD_EXPRESSION})(this); }`,
          returnByValue: true,
        }).catch(() => null),
      );
      const observed = parseFieldDescriptor(asOptionalRecord(reply?.result)?.value);
      if (observed) {
        return field ? { ...field, value: observed.value } : observed;
      }
    } finally {
      await send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }
  if (!marked && field?.type?.toLowerCase() === "password") {
    unmarkedPasswords.push(backendNodeId);
  }
  return field;
}

export async function collectSensitiveAXFields(
  send: CdpProtocolSend,
  nodes: RawAXNode[],
  sensitive: SensitiveSnapshotValues,
): Promise<void> {
  const unmarkedPasswords: number[] = [];
  const fieldsToMask: RawAXNode[] = [];
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const redact = (node: RawAXNode) => {
    const pending = [node];
    const seen = new Set<RawAXNode>();
    for (let current = pending.pop(); current; current = pending.pop()) {
      if (seen.has(current)) {
        continue;
      }
      seen.add(current);
      const value = axValue(current.value);
      if (value) {
        if (current !== node && value !== REDACTED_FIELD_VALUE) {
          sensitive.add(value);
        }
        current.value = { value: REDACTED_FIELD_VALUE };
      }
      if (current !== node && axValue(current.name)) {
        current.name = { value: REDACTED_FIELD_VALUE };
      }
      for (const childId of current.childIds ?? []) {
        const child = byId.get(childId);
        if (child) {
          pending.push(child);
        }
      }
    }
  };
  await Promise.all(
    nodes
      .filter((node) => {
        const role = axValue(node.role).toLowerCase();
        return node.backendDOMNodeId
          ? isFieldCandidate(role, axValue(node.value)) ||
              node.name?.sources?.some((source) => source.attribute === "value")
          : VALUE_FIELD_ROLES.has(role);
      })
      .map(async (node) => {
        const field = node.backendDOMNodeId
          ? await describeFieldViaCdp(send, node.backendDOMNodeId, unmarkedPasswords)
          : null;
        if (!field || isSensitiveFieldDescriptor(field)) {
          const value = axValue(node.value);
          const caption = node.name?.sources?.find((source) => source.attribute === "value");
          sensitive.add(axValue(caption?.value));
          if (
            sensitive.addField({ role: axValue(node.role), name: axValue(node.name), value }, field)
          ) {
            fieldsToMask.push(node);
          }
        }
      }),
  );
  for (const node of fieldsToMask) {
    redact(node);
  }
  if (unmarkedPasswords.length) {
    await send("DOM.getDocument", { depth: 0 }).catch(() => null);
    const pushed = asOptionalRecord(
      await send("DOM.pushNodesByBackendIdsToFrontend", {
        backendNodeIds: unmarkedPasswords,
      }).catch(() => null),
    );
    for (const nodeId of Array.isArray(pushed?.nodeIds) ? pushed.nodeIds : []) {
      if (typeof nodeId === "number" && nodeId > 0) {
        await send("DOM.setAttributeValue", {
          nodeId,
          name: SNAPSHOT_FIELD_POLICY.passwordMarker,
          value: "",
        }).catch(() => {});
      }
    }
  }
}

export async function redactSensitiveAXNodeValues(
  send: CdpProtocolSend,
  nodes: RawAXNode[],
): Promise<void> {
  const sensitive = new SensitiveSnapshotValues();
  await collectSensitiveAXFields(send, nodes, sensitive);
  redactAXLabels(nodes, sensitive);
}

type LabelFragment = {
  depth: number;
  text: string;
  mask: () => void;
  image: boolean;
  first: number;
  children?: LabelFragment[];
  start?: number;
};
type LabelScope = {
  depth: number;
  role?: string;
  fragments: LabelFragment[];
  children?: LabelFragment[];
};

export class SnapshotLabelFragments {
  private readonly scopes: LabelScope[] = [{ depth: -1, fragments: [] }];
  private readonly ancestors: LabelFragment[] = [];

  constructor(private readonly sensitive: SensitiveSnapshotValues) {}

  enter(depth: number, role: string, named: boolean): boolean {
    this.flush(depth);
    while (this.ancestors.length && this.ancestors.at(-1)!.depth >= depth) {
      this.ancestors.pop();
    }
    const independent =
      (named && this.scopes.length === 1 && role !== "img" && role !== "image") ||
      INTERACTIVE_ROLES.has(role) ||
      CONTENT_ROLES.has(role) ||
      role === "paragraph";
    if (independent) {
      this.scopes.push({ depth, role, fragments: [] });
    }
    return independent;
  }

  add(depth: number, text: string, mask: () => void, role?: string) {
    const scope = this.scopes.at(-1)!;
    const { fragments } = scope;
    const parent = this.ancestors.at(-1);
    const fragment: LabelFragment = {
      depth,
      text,
      mask,
      image: role === "img" || role === "image",
      first: fragments.length,
    };
    const owner = parent && fragments[parent.first] === parent ? parent : scope;
    (owner.children ??= []).push(fragment);
    fragments.push(fragment);
    this.ancestors.push(fragment);
  }

  flush(depth = -1) {
    while (this.scopes.length && this.scopes.at(-1)!.depth >= depth) {
      const scope = this.scopes.pop()!;
      const { fragments } = scope;
      if (fragments.length < 2) {
        continue;
      }
      const distinct: LabelFragment[] = [];
      const boundaries = new Set<number>();
      let length = 0;
      for (const fragment of fragments) {
        const { children, text, first } = fragment;
        const compact = normalizeSnapshotText(text).replaceAll(" ", "");
        let start = fragment.start ?? length;
        if (fragment.start === undefined) {
          distinct.push(fragment);
          length += compact.length;
        }
        if (!children) {
          continue;
        }
        const rendered = normalizeSnapshotText(
          children.map((child) => child.text).join(""),
        ).replaceAll(" ", "");
        const position = compact.indexOf(rendered);
        if (!rendered || position < 0) {
          continue;
        }
        // A caption can repeat its children after a prefix. Count the text once
        // and keep the original word boundaries within that occurrence.
        start += position;
        for (const child of children) {
          child.first = first;
          child.start = start;
          start += compactSnapshotPart(child.text, boundaries, start).length;
        }
      }
      // Check the matched substring against both captions and rendered text in this label.
      const pieces = new SensitiveSnapshotValues(this.sensitive);
      const matched = new Set<number>();
      const compare = (parts: LabelFragment[], breaks?: Set<number>) => {
        this.sensitive.matchText(
          parts.map(({ text }) => text),
          (part, piece) => {
            matched.add(parts[part]!.first);
            pieces.add(piece);
          },
          breaks,
        );
      };
      compare(distinct, boundaries);
      // Descendant text must not interrupt two adjacent accessible names.
      const compareSiblings = ({ children }: LabelScope | LabelFragment) => {
        if (children && children.length > 1 && children.some((child) => child.children)) {
          compare(children);
        }
      };
      compareSiblings(scope);
      fragments.forEach(compareSiblings);
      // A different accessible name can sit between adjacent pieces of rendered text.
      // Compare those leaves separately, never concatenating a label with its own copy.
      const leaves = fragments.filter((fragment) => !fragment.children);
      if (leaves.length > 1 && leaves.length !== fragments.length) {
        compare(leaves);
      }
      if (!matched.size) {
        continue;
      }
      if (scope.role === "link") {
        // The optional Links list uses DOM text, which can differ from the accessible
        // name. Keep that alternate rendering masked within the same capture.
        for (const fragment of fragments) {
          this.sensitive.rememberMaskedLink(fragment.text);
          fragment.mask();
        }
        this.sensitive.rememberMaskedLink(
          leaves
            .filter((leaf) => !leaf.image)
            .map((leaf) => leaf.text)
            .join(""),
        );
        continue;
      }
      // A matched caption can itself be split across several formatted children.
      pieces.matchText(
        leaves.map(({ text }) => text),
        (index) => matched.add(leaves[index]!.first),
      );
      for (const fragment of fragments) {
        if (
          matched.has(fragment.first) ||
          (fragment.children && pieces.redact(fragment.text) !== fragment.text)
        ) {
          fragment.mask();
        }
      }
    }
  }
}

export function redactSnapshotLabels<T>(
  roots: T[],
  sensitive: SensitiveSnapshotValues,
  read: (node: T) => { role: string; name: string; children: T[] },
  setName: (node: T, name: string) => void,
): void {
  if (!sensitive.needsRedaction) {
    return;
  }
  const fragments = new SnapshotLabelFragments(sensitive);
  const pending = roots.toReversed().map((node) => ({ node, maskText: false, depth: 0 }));
  const seen = new Set<T>();
  for (let entry = pending.pop(); entry; entry = pending.pop()) {
    const { node, maskText, depth } = entry;
    if (seen.has(node)) {
      continue;
    }
    seen.add(node);
    const { role, name, children } = read(node);
    const text = role === "statictext" || role === "inlinetextbox";
    const independent = fragments.enter(depth, role, !text && Boolean(name));
    const inherited = maskText && !independent;
    const masked = inherited || sensitive.redact(name) !== name || name === REDACTED_FIELD_VALUE;
    if (name && role !== "inlinetextbox") {
      fragments.add(depth, name, () => setName(node, REDACTED_FIELD_VALUE), role);
    }
    if (masked && name) {
      setName(node, REDACTED_FIELD_VALUE);
    }
    const hideChildren =
      inherited || (masked && (INTERACTIVE_ROLES.has(role) || role === "heading" || text));
    for (let i = children.length - 1; i >= 0; i--) {
      pending.push({
        node: children[i]!,
        maskText: hideChildren,
        depth: depth + 1,
      });
    }
  }
  fragments.flush();
}

export function redactAXLabels(nodes: RawAXNode[], sensitive: SensitiveSnapshotValues): void {
  if (!sensitive.needsRedaction) {
    return;
  }
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  redactSnapshotLabels(
    nodes,
    sensitive,
    (node) => {
      if (typeof node.value?.value === "string") {
        node.value.value = sensitive.redactSelection(axValue(node.role), node.value.value);
      }
      if (typeof node.description?.value === "string") {
        node.description.value = sensitive.redact(node.description.value);
      }
      return {
        name: axValue(node.name),
        role: axValue(node.role).toLowerCase(),
        children: (node.childIds ?? [])
          .map((id) => byId.get(id))
          .filter((child) => child !== undefined),
      };
    },
    (node, value) => {
      node.name = { value };
      for (const id of node.childIds ?? []) {
        const child = byId.get(id);
        if (child && axValue(child.role) === "InlineTextBox") {
          child.name = { value };
        }
      }
    },
  );
}

import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { axValue, type CdpProtocolSend, type RawAXNode } from "./cdp-ax.js";
import { INTERACTIVE_ROLES } from "./snapshot-roles.js";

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
  // Only for matching copies during capture. Never store this descriptor in refs.
  value?: string;
};

type SnapshotValueNode = {
  role?: string;
  name?: string;
  description?: string;
  value?: string | number | boolean;
  children?: SnapshotValueNode[];
};

// Serialized into the browser. AI capture scans the rendered inputs once
// for live values, then classifies individual refs using metadata alone.
export function describeSnapshotFields(
  input: Element | Element[],
  policy: typeof SNAPSHOT_FIELD_POLICY & { visibleOnly?: boolean; metadataOnly?: boolean },
): (FieldDescriptor | null)[] {
  const elements = Array.isArray(input) ? input : [input];
  const autocompletePattern = new RegExp(policy.autocompletePattern, "i");
  return elements.map((element) => {
    let field: FieldDescriptor | null = null;
    try {
      if (!(element instanceof Element)) {
        return null;
      }
      if (
        policy.visibleOnly &&
        !Element.prototype.checkVisibility.call(element, { visibilityProperty: true })
      ) {
        return null;
      }
      const type = Element.prototype.getAttribute.call(element, "type");
      const marked = Element.prototype.hasAttribute.call(element, policy.passwordMarker);
      if (element instanceof HTMLInputElement && (marked || type?.toLowerCase() === "password")) {
        field = { tagName: "INPUT", type: "password", autocomplete: null };
        // An empty DOM marker is also visible to native CDP when the page
        // runtime fails after reveal. Never put a field value in the marker.
        if (!marked && !policy.metadataOnly) {
          Element.prototype.setAttribute.call(element, policy.passwordMarker, "");
        }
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
      // Read only sensitive values. Input wrappers can shadow value and AX
      // may supply only bullets or fold a value into an accessible name.
      if (element instanceof HTMLInputElement) {
        field.value = Reflect.get(HTMLInputElement.prototype, "value", element);
      } else if (element instanceof HTMLTextAreaElement) {
        field.value = Reflect.get(HTMLTextAreaElement.prototype, "value", element);
      }
      return field;
    } catch {
      // Keep known sensitivity if the optional value read fails. In MCP,
      // isolate the failure to this control so sibling inspection continues.
      return field;
    }
  });
}

function normalizeSnapshotText(text: string): string {
  // Playwright drops zero-width spaces and soft hyphens from accessible names.
  return text.replace(/[\u200b\u00ad]/g, "").replace(/\s+/g, " ");
}

// CDP and Chrome MCP evaluate the same descriptor as Playwright in the page.
export const SNAPSHOT_FIELD_EXPRESSION = `(element) => (${describeSnapshotFields.toString()})(element, ${JSON.stringify(SNAPSHOT_FIELD_POLICY)})[0]`;

export class SensitiveSnapshotValues {
  private readonly values = new Set<string>();
  private missingValue = false;

  addField(node: SnapshotValueNode, field: FieldDescriptor | null) {
    const rendered = node.value;
    const live = field?.value;
    if (
      !rendered &&
      live === undefined &&
      node.name &&
      !VALUE_FIELD_ROLES.has(node.role?.toLowerCase() ?? "")
    ) {
      // An unresolved native control can carry a password solely in its caption.
      if (!field) {
        this.add(node.name);
      } else if (field.type === "password") {
        this.missingValue = true;
      }
    }
    // Chromium's bullets cannot identify plaintext copies in other labels.
    if (!live && /^[•●]+$/u.test(String(rendered))) {
      this.missingValue = true;
    }
    if (field) {
      this.add(live);
      this.add(rendered);
    } else if (rendered) {
      // Unknown scalars are only evidence for this control's own labels.
      const local = new SensitiveSnapshotValues();
      local.add(rendered);
      if (node.name) {
        node.name = local.redact(node.name);
      }
      if (node.description) {
        node.description = local.redact(node.description);
      }
    }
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
    const text = normalizeSnapshotText(String(value ?? "")).trim();
    if (text) {
      this.values.add(text);
    }
  }

  redactLabel(text: string, limit: number): string {
    // Collectors keep one extra code unit. Check for a value cut at the boundary
    // without sending unbounded page text across the browser connection.
    if (text.length > limit) {
      const sample = normalizeSnapshotText(text.slice(0, limit + 1));
      for (const value of this.values) {
        for (
          let start = Math.max(0, sample.length - value.length + 1);
          start < sample.length - 1;
          start++
        ) {
          if (value.startsWith(sample.slice(start))) {
            return REDACTED_FIELD_VALUE;
          }
        }
      }
    }
    return truncateUtf16Safe(this.redact(text), limit);
  }

  // MCP duplicates option labels in value. Both transports also expose
  // the selected label as the parent control's value.
  redactSelection(role: string | undefined, value: string): string {
    return /^(?:option|combobox|listbox)$/i.test(role ?? "") ? this.redact(value) : value;
  }

  redact(text: string): string {
    if (!text || !this.needsRedaction) {
      return text;
    }
    if (this.missingValue) {
      return REDACTED_FIELD_VALUE;
    }
    const normalized = normalizeSnapshotText(text);
    for (const value of this.values) {
      if (!normalized.includes(value)) {
        continue;
      }
      if (/^\d+$/.test(value) && !normalized.split(/\D+/).includes(value)) {
        continue;
      }
      return REDACTED_FIELD_VALUE;
    }
    return text;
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

// A password changed to type=button exposes its value as a caption alone.
function isFieldCandidate(role: string, value: SnapshotValueNode["value"]): boolean {
  return Boolean(value) || role === "button" || VALUE_FIELD_ROLES.has(role);
}

export function findSnapshotFields<
  T extends Omit<SnapshotValueNode, "children"> & { children?: T[] },
>(root: T): T[] {
  const fields: T[] = [];
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    // MCP omits AX name sources. A named element can be a marked input
    // even if the page overrides its native role. Text nodes cannot be inputs.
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
  descriptor: FieldDescriptor | null = null,
): void {
  sensitive.addField(field, descriptor);
  if (!String(field.value ?? "").trim() && !descriptor?.value) {
    return;
  }
  const pending = [field];
  const seen = new Set<SnapshotValueNode>();
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (seen.has(node)) {
      continue;
    }
    seen.add(node);
    if (node.value !== undefined && String(node.value).trim()) {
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
  if (!node?.nodeName) {
    return null;
  }
  const attributes = node.attributes ?? [];
  const attribute = (name: string) => {
    for (let index = 0; index + 1 < attributes.length; index += 2) {
      if (attributes[index]!.toLowerCase() === name) {
        return attributes[index + 1];
      }
    }
    return undefined;
  };
  const marked = attribute(SNAPSHOT_FIELD_POLICY.passwordMarker) !== undefined;
  const field = {
    tagName: node.nodeName,
    type: marked ? "password" : attribute("type"),
    autocomplete: attribute("autocomplete"),
  };
  if (field.tagName.toLowerCase() !== "input" || !isSensitiveFieldDescriptor(field)) {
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
        return { ...field, value: observed.value };
      }
    } finally {
      await send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }
  if (!marked && field.type?.toLowerCase() === "password") {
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
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const redact = (node: RawAXNode) => {
    const pending = [node];
    const seen = new Set<RawAXNode>();
    for (let current = pending.pop(); current; current = pending.pop()) {
      if (seen.has(current)) {
        continue;
      }
      seen.add(current);
      if (axValue(current.value)) {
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
          // A button caption can originate from the input value even when
          // its role or accessible name was overridden.
          const caption = node.name?.sources?.find((source) => source.attribute === "value");
          sensitive.add(axValue(caption?.value));
          const control = {
            role: axValue(node.role),
            name: axValue(node.name),
            description: axValue(node.description),
            value,
          };
          sensitive.addField(control, field);
          if (node.name && control.name !== axValue(node.name)) {
            node.name = { value: control.name };
          }
          if (node.description && control.description !== axValue(node.description)) {
            node.description = { value: control.description };
          }
          if (!value && !field?.value) {
            return;
          }
          redact(node);
        }
      }),
  );
  if (unmarkedPasswords.length) {
    // Native CDP can mark a password even when the first runtime lookup fails.
    // Detached inputs have no frontend node and cannot be marked.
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

// A matched accessible name can span formatting nodes. Stop at an
// independent control or named subtree rather than hiding its contents.
export function labelChildKind(role: string | undefined, name: string | undefined) {
  const normalized = role?.toLowerCase() ?? "";
  if (normalized === "statictext" || normalized === "inlinetextbox") {
    return "text";
  }
  return !name && !INTERACTIVE_ROLES.has(normalized) ? "wrapper" : "independent";
}

export function redactAXLabels(nodes: RawAXNode[], sensitive: SensitiveSnapshotValues): void {
  if (!sensitive.needsRedaction) {
    return;
  }
  const textChildren = new Set<string>();
  for (const node of nodes) {
    if (typeof node.value?.value === "string") {
      node.value.value = sensitive.redactSelection(axValue(node.role), node.value.value);
    }
    if (typeof node.description?.value === "string") {
      node.description.value = sensitive.redact(node.description.value);
    }
    if (typeof node.name?.value === "string") {
      const name = sensitive.redact(node.name.value);
      if (name !== node.name.value) {
        node.name.value = name;
        for (const id of node.childIds ?? []) {
          textChildren.add(id);
        }
      }
    }
  }
  if (!textChildren.size) {
    return;
  }
  // Chromium can split a matched label across several spans. Follow its
  // text and layout children, stopping at independently named controls.
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  for (const id of textChildren) {
    const node = byId.get(id);
    if (!node) {
      continue;
    }
    const kind = labelChildKind(axValue(node.role), axValue(node.name));
    if (kind === "independent") {
      continue;
    }
    if (kind === "text") {
      node.name = { value: REDACTED_FIELD_VALUE };
    }
    for (const child of node.childIds ?? []) {
      textChildren.add(child);
    }
  }
}

import { createReadStream } from "node:fs";
import { Readable } from "node:stream";

// A dense edge table can exceed V8's backing-store limit for one Array.
// Fixed-size pages keep snapshot offsets directly addressable across batches.
const pageSize = 65536;
class SnapshotColumn {
  pages = [];
  length = 0;

  append(entries) {
    let page = this.pages.at(-1);
    for (const entry of entries) {
      if (!page || page.length === pageSize) {
        page = [];
        this.pages.push(page);
      }
      page.push(entry);
    }
    this.length += entries.length;
  }

  at(index) {
    return this.pages[Math.floor(index / pageSize)]?.[index % pageSize];
  }

  unsignedAt(index) {
    const value = this.at(index);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid numeric heap snapshot field");
    }
    return value;
  }
}

// V8 puts the large columns in top-level arrays. Parse batches of whole elements
// and parse the outer document with array references so order and JSON errors
// stay observable without constructing one enormous JavaScript string.
async function readSnapshot(file) {
  const arrays = [];
  const outer = [];
  let batch = [];
  let batchLength = 0;
  let values;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  function finishBatch(last, final) {
    batch.push(last);
    const entries = JSON.parse("[" + batch.join("") + "]");
    if (!entries.length && (!final || values.length)) {
      throw new Error("Missing array element");
    }
    values.append(entries);
    batch = [];
    batchLength = 0;
  }
  const stream = Readable.toWeb(createReadStream(file)).pipeThrough(
    new TextDecoderStream("utf-8", { fatal: true, ignoreBOM: true }),
  );
  for await (const chunk of stream) {
    // Runs of formatting whitespace carry no data between JSON tokens. Keep one
    // separator so very long padding is bounded and adjacent numbers stay distinct.
    if (!quoted && /^[ \n\r\t]+$/u.test(chunk)) {
      (values ? batch : outer).push(" ");
      continue;
    }
    let start = 0;
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index];
      if (quoted) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === '"') {
          quoted = false;
        }
      } else if (char === '"') {
        quoted = true;
      } else if (char === "[" || char === "{") {
        if (char === "[" && depth === 1) {
          outer.push(chunk.slice(start, index), "[" + arrays.length + "]");
          values = new SnapshotColumn();
          arrays.push(values);
          start = index + 1;
        }
        depth++;
      } else if (char === "]" || char === "}") {
        if (char === "]" && depth === 2 && values) {
          finishBatch(chunk.slice(start, index), true);
          values = undefined;
          start = index + 1;
        }
        depth--;
      } else if (
        char === "," &&
        depth === 2 &&
        values &&
        batchLength + index - start >= 1024 * 1024
      ) {
        finishBatch(chunk.slice(start, index), false);
        start = index + 1;
      }
    }
    const tail = chunk.slice(start);
    if (values) {
      batch.push(tail);
      batchLength += tail.length;
    } else {
      outer.push(tail);
    }
  }
  if (values) {
    throw new Error("Incomplete heap snapshot array");
  }
  const data = JSON.parse(outer.join(""));
  for (const [key, ref] of Object.entries(data)) {
    if (Array.isArray(ref)) {
      data[key] = arrays[ref[0]];
    }
  }
  return data;
}

export async function readHeapSnapshot(file) {
  const { snapshot, nodes, edges, strings } = await readSnapshot(file);
  const { meta } = snapshot;
  const nodeWidth = meta.node_fields.length;
  const edgeWidth = meta.edge_fields.length;
  const columns = (fields) => Object.fromEntries(fields.map((field, offset) => [field, offset]));
  const nodeFields = columns(meta.node_fields);
  const edgeFields = columns(meta.edge_fields);
  if (
    ![nodes, edges, strings].every((table) => table instanceof SnapshotColumn) ||
    !["type", "name", "edge_count", "self_size"].every((field) =>
      Object.hasOwn(nodeFields, field),
    ) ||
    !["type", "name_or_index", "to_node"].every((field) => Object.hasOwn(edgeFields, field))
  ) {
    throw new Error("Missing heap snapshot columns");
  }
  const count = nodes.length / nodeWidth;
  const edgeCount = edges.length / edgeWidth;
  if (
    !Number.isSafeInteger(count) ||
    !count ||
    !Number.isSafeInteger(edgeCount) ||
    (snapshot.node_count !== undefined && snapshot.node_count !== count) ||
    (snapshot.edge_count !== undefined && snapshot.edge_count !== edgeCount)
  ) {
    throw new Error("Incomplete heap snapshot tables");
  }
  const textField = (value, field) => {
    if (typeof value !== "string") {
      throw new Error(`Unknown heap snapshot ${field}`);
    }
    return value;
  };
  const kind = (node) =>
    textField(
      meta.node_types[nodeFields.type][nodes.unsignedAt(node * nodeWidth + nodeFields.type)],
      "node type",
    );
  const name = (node) =>
    textField(strings.at(nodes.unsignedAt(node * nodeWidth + nodeFields.name)), "node name");
  const edgeKind = (edge) =>
    textField(
      meta.edge_types[edgeFields.type][edges.unsignedAt(edge * edgeWidth + edgeFields.type)],
      "edge type",
    );
  const target = (edge) => {
    const node = edges.unsignedAt(edge * edgeWidth + edgeFields.to_node) / nodeWidth;
    if (!Number.isInteger(node) || node >= count) {
      throw new Error("Invalid heap snapshot edge target");
    }
    return node;
  };
  const label = (edge, type) => {
    const offset = edge * edgeWidth + edgeFields.name_or_index;
    // V8 writes numeric element and hidden indices as signed ints, including sparse array keys.
    if (type === "element" || type === "hidden") {
      if (!Number.isSafeInteger(edges.at(offset))) {
        throw new Error("Invalid heap snapshot edge index");
      }
      return edges.at(offset);
    }
    return textField(strings.at(edges.unsignedAt(offset)), "edge name");
  };
  const starts = new Uint32Array(count + 1);
  const selfSize = (node) => nodes.unsignedAt(node * nodeWidth + nodeFields.self_size);
  let shallowBytes = 0;
  // Reports may skip subgraphs or stop at the first marker. Validate every
  // node and edge reference before a traversal can publish partial evidence.
  for (let node = 0; node < count; node++) {
    kind(node);
    name(node);
    const outgoing = nodes.unsignedAt(node * nodeWidth + nodeFields.edge_count);
    if (outgoing > edgeCount - starts[node]) {
      throw new Error("Invalid outgoing edge count");
    }
    starts[node + 1] = starts[node] + outgoing;
    shallowBytes += selfSize(node);
  }
  if (starts[count] !== edgeCount) {
    throw new Error("Heap snapshot edge count mismatch");
  }
  for (let edge = 0; edge < edgeCount; edge++) {
    label(edge, edgeKind(edge));
    target(edge);
  }
  return { count, edgeCount, starts, kind, name, edgeKind, target, label, selfSize, shallowBytes };
}

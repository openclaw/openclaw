// SPDX-License-Identifier: Apache-2.0
// Adapted from Claude-Mem Lite 0.7 for OpenClaw. See THIRD_PARTY_NOTICES.md.
// Materialized view over scoped observation rows. Keys and edge targets never
// leave this timeline. Only explicit relationship queries can follow an edge.
type Entry = { entity?: string; field: string[]; value: string; text: string };
export class Relationships<T extends Entry> {
  private nodes = new Map<string, Map<string, T[]>>();
  add(chain: T[]) {
    const f = chain.at(-1);
    if (!f?.entity) {
      return;
    }
    const fields = this.nodes.get(f.entity) ?? new Map<string, T[]>();
    fields.set(f.field.join(" "), chain);
    this.nodes.set(f.entity, fields);
  }
  lookup(q: string): string[] | undefined {
    const text = q
      .toLowerCase()
      .replace(/[?!.]+$/, "")
      .trim();
    // Example: "Who is the owner of the vendor for Beacon?"
    const via = text.match(
      /^(?:who|what|which) is (?:the )?([\w -]+?) (?:of|for) (?:the )?([\w -]+?) (?:of|for) ([\w -]+)$/,
    );
    if (via) {
      const [, target = "", relation = "", source = ""] = via;
      const edge = this.nodes.get(source)?.get(relation)?.at(-1);
      const result = edge && this.nodes.get(edge.value)?.get(target)?.at(-1);
      if (edge) {
        return result ? [edge.text, result.text] : [];
      }
    }
    const reverse = text.match(
      /^which (?:projects?|teams?|entities) (?:use|uses|have|has) (.+?) (?:as|for) (?:their |the )?([\w -]+)$/,
    );
    if (reverse) {
      const [, value, field = ""] = reverse;
      const matches: string[] = [];
      for (const fields of this.nodes.values()) {
        const latest = fields.get(field)?.at(-1);
        if (latest && latest.value === value) {
          matches.push(latest.text);
        }
      }
      return matches.slice(0, 3);
    }
    return undefined;
  }
}

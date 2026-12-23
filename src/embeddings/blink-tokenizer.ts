import { closeSync, openSync, readSync } from "node:fs";

const hanOrPunctuation =
  /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{2A6DF}\u{2A700}-\u{2B81F}\u{2B920}-\u{2CEAF}\u{2F800}-\u{2FA1F}\p{P}!-/:-@[-`{-~]/u;
const mix = (hash: number, byte: number) => Math.imul(hash ^ byte, 16777619);

function readVocabulary(
  path: string,
  insert: (id: number, bytes: Buffer, start: number, end: number) => void,
) {
  const fd = openSync(path, "r");
  const buf = Buffer.allocUnsafe(65536);
  const content = Buffer.from('"content": "');
  const vocab = Buffer.from('"vocab": {');
  let carry = 0,
    added = 0,
    regular = 0,
    inVocab = false;
  try {
    for (;;) {
      const n = readSync(fd, buf, carry, buf.length - carry, null);
      if (!n) {
        break;
      }
      const limit = n + carry;
      let first = 0;
      while (first < limit) {
        const end = buf.indexOf(10, first);
        if (end < 0 || end >= limit) {
          break;
        }
        let p = first;
        first = end + 1;
        while (buf[p] === 32) {
          p++;
        }
        if (buf[p] !== 34) {
          continue;
        }
        if (!inVocab) {
          if (
            p + vocab.length <= end &&
            buf.compare(vocab, 0, vocab.length, p, p + vocab.length) === 0
          ) {
            inVocab = true;
          }
          if (
            p + content.length > end ||
            buf.compare(content, 0, content.length, p, p + content.length) !== 0
          ) {
            continue;
          }
          p += content.length;
          const id = added < 2 ? added : added + 219998;
          if (id >= 220000) {
            insert(id, buf, p, buf.indexOf(34, p));
          }
          added++;
        } else {
          p++;
          if (buf[p] === 92) {
            p++;
          }
          insert(regular++, buf, p, buf.indexOf(34, p + 1));
        }
      }
      carry = buf.copy(buf, 0, first, limit);
    }
  } finally {
    closeSync(fd);
  }
  if (regular !== 220000 || added !== 30002) {
    throw new Error("Unexpected Blink vocabulary");
  }
}

export function loadTokenizer(path: string) {
  const pool = Buffer.allocUnsafe(2 << 20);
  const positions = new Uint32Array(250000);
  const slots = new Uint32Array(1 << 19);
  const mask = slots.length - 1;
  let used = 0;
  readVocabulary(path, (id, bytes, start, end) => {
    if (
      end <= start ||
      end - start > 255 ||
      used + end - start > pool.length ||
      id >= positions.length
    ) {
      throw new Error("Invalid Blink vocabulary entry");
    }
    let hash = 2166136261;
    for (let i = start; i < end; i++) {
      hash = mix(hash, bytes[i]!);
    }
    let slot = hash & mask;
    while (slots[slot]) {
      slot = (slot + 1) & mask;
    }
    slots[slot] = id + 1;
    positions[id] = (used << 8) | (end - start);
    used += bytes.copy(pool, used, start, end);
  });

  function longest(bytes: Buffer, start: number, added: boolean) {
    let hash = 2166136261,
      found = -1;
    const end = Math.min(bytes.length, start + (added ? 24 : 141));
    for (let i = start; i < end; i++) {
      hash = mix(hash, bytes[i]!);
      for (let slot = hash & mask; slots[slot]; slot = (slot + 1) & mask) {
        const id = slots[slot]! - 1;
        if ((id < 2 || id >= 220000) !== added) {
          continue;
        }
        const pos = positions[id]! >>> 8;
        const size = positions[id]! & 255;
        if (size === i + 1 - start && pool.compare(bytes, start, i + 1, pos, pos + size) === 0) {
          found = id;
        }
      }
    }
    return found;
  }

  function wordpiece(word: string, ids: number[]) {
    if (!word) {
      return;
    }
    const bytes = Buffer.from("##" + word);
    const before = ids.length;
    let start = 2;
    while (start < bytes.length) {
      const continuation = start > 2;
      if (continuation) {
        start -= 2;
        bytes[start] = bytes[start + 1] = 35;
      }
      const id = longest(bytes, start, false);
      if (id < 0 || (continuation && (positions[id]! & 255) <= 2)) {
        ids.length = before;
        ids.push(1);
        return;
      }
      ids.push(id);
      start += positions[id]! & 255;
    }
  }

  function regular(text: string, ids: number[]) {
    let word = "",
      length = 0;
    for (const c of text) {
      if (c !== "\t" && c !== "\r" && c !== "\n" && /[\p{C}\uFFFD]/u.test(c)) {
        continue;
      }
      const space = /\p{White_Space}/u.test(c);
      if (space || hanOrPunctuation.test(c)) {
        wordpiece(word, ids);
        if (!space) {
          wordpiece(c.toLowerCase(), ids);
        }
        word = "";
        length = 0;
      } else {
        for (const lower of c.toLowerCase()) {
          word += lower;
          if (++length === 100) {
            wordpiece(word, ids);
            word = "";
            length = 0;
          }
        }
      }
    }
    wordpiece(word, ids);
  }

  return (text: string) => {
    const bytes = Buffer.from(text);
    const ids: number[] = [];
    let from = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] !== 91 && bytes[i]! < 0xe3) {
        continue;
      }
      const id = longest(bytes, i, true);
      if (id < 0) {
        continue;
      }
      regular(bytes.toString("utf8", from, i), ids);
      ids.push(id);
      from = i + (positions[id]! & 255);
      i = from - 1;
    }
    regular(bytes.toString("utf8", from), ids);
    return ids;
  };
}

export class LruCache<T> {
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #sizeOf: ((value: T) => number) | undefined;
  readonly #entries = new Map<string, { value: T; bytes: number }>();
  #bytes = 0;

  constructor(maxEntries: number, options?: { maxBytes: number; sizeOf: (value: T) => number }) {
    this.#maxEntries =
      Number.isFinite(maxEntries) && maxEntries > 0 ? Math.max(1, Math.floor(maxEntries)) : 1;
    this.#maxBytes = options?.maxBytes ?? Number.POSITIVE_INFINITY;
    this.#sizeOf = options?.sizeOf;
  }

  get size(): number {
    return this.#entries.size;
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }

  keys(): IterableIterator<string> {
    return this.#entries.keys();
  }

  delete(cacheKey: string): boolean {
    const entry = this.#entries.get(cacheKey);
    if (!entry) {
      return false;
    }
    this.#bytes -= entry.bytes;
    return this.#entries.delete(cacheKey);
  }

  deleteValue(value: T): void {
    for (const [key, entry] of this.#entries) {
      if (entry.value === value) {
        this.delete(key);
      }
    }
  }

  peek(cacheKey: string): T | undefined {
    return this.#entries.get(cacheKey)?.value;
  }

  get(cacheKey: string): T | undefined {
    const entry = this.#entries.get(cacheKey);
    if (!entry) {
      return undefined;
    }
    this.#entries.delete(cacheKey);
    this.#entries.set(cacheKey, entry);
    return entry.value;
  }

  set(cacheKey: string, value: T): void {
    this.delete(cacheKey);
    const bytes = this.#sizeOf?.(value) ?? 0;
    this.#entries.set(cacheKey, { value, bytes });
    this.#bytes += bytes;
    this.#prune();
  }

  replaceExisting(cacheKey: string, value: T): boolean {
    const entry = this.#entries.get(cacheKey);
    if (!entry) {
      return false;
    }
    // Background refreshes change the retained charge without making an entry recently used.
    const bytes = this.#sizeOf?.(value) ?? 0;
    this.#bytes += bytes - entry.bytes;
    entry.value = value;
    entry.bytes = bytes;
    this.#prune();
    return true;
  }

  #prune(): void {
    for (const key of this.#entries.keys()) {
      if (this.#entries.size <= this.#maxEntries && this.#bytes <= this.#maxBytes) {
        break;
      }
      this.delete(key);
    }
  }
}

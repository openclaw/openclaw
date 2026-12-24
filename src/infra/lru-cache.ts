export class LruCache<T> {
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #sizeOf: ((value: T) => number) | undefined;
  readonly #entries = new Map<string, T>();
  readonly #entryBytes: Map<string, number> | undefined;
  #bytes = 0;

  constructor(maxEntries: number, options?: { maxBytes: number; sizeOf: (value: T) => number }) {
    this.#maxEntries =
      Number.isFinite(maxEntries) && maxEntries > 0 ? Math.max(1, Math.floor(maxEntries)) : 1;
    this.#maxBytes = options?.maxBytes ?? Number.POSITIVE_INFINITY;
    this.#sizeOf = options?.sizeOf;
    this.#entryBytes = options?.sizeOf ? new Map() : undefined;
  }

  get size(): number {
    return this.#entries.size;
  }

  clear(): void {
    this.#entries.clear();
    this.#entryBytes?.clear();
    this.#bytes = 0;
  }

  keys(): IterableIterator<string> {
    return this.#entries.keys();
  }

  delete(cacheKey: string): boolean {
    if (!this.#entries.has(cacheKey)) {
      return false;
    }
    this.#bytes -= this.#entryBytes?.get(cacheKey) ?? 0;
    this.#entryBytes?.delete(cacheKey);
    return this.#entries.delete(cacheKey);
  }

  deleteValue(value: T): void {
    for (const [key, entry] of this.#entries) {
      if (entry === value) {
        this.delete(key);
      }
    }
  }

  peek(cacheKey: string): T | undefined {
    return this.#entries.get(cacheKey);
  }

  get(cacheKey: string): T | undefined {
    if (!this.#entries.has(cacheKey)) {
      return undefined;
    }
    const cached = this.#getExisting(cacheKey);
    this.#entries.delete(cacheKey);
    this.#entries.set(cacheKey, cached);
    return cached;
  }

  set(cacheKey: string, value: T): void {
    const bytes = this.#sizeOf?.(value) ?? 0;
    this.delete(cacheKey);
    this.#entries.set(cacheKey, value);
    if (this.#entryBytes) {
      this.#entryBytes.set(cacheKey, bytes);
      this.#bytes += bytes;
    }
    this.#prune();
  }

  replaceExisting(cacheKey: string, value: T): boolean {
    if (!this.#entries.has(cacheKey)) {
      return false;
    }
    // Background refreshes change the retained charge without making an entry recently used.
    const bytes = this.#sizeOf?.(value) ?? 0;
    if (this.#entryBytes) {
      this.#bytes += bytes - (this.#entryBytes.get(cacheKey) ?? 0);
      this.#entryBytes.set(cacheKey, bytes);
    }
    this.#entries.set(cacheKey, value);
    this.#prune();
    return true;
  }

  #getExisting(cacheKey: string): T {
    // SAFETY: has() proved the key exists; undefined remains a valid cached T.
    return this.#entries.get(cacheKey) as T;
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

// Adapted from Learn from GBrain 0.1.4 (MIT); see ../LICENSE.
// Runs in OpenClaw Code Mode. Only the admitted catalog supplies MCP callables.
const CHECKPOINT_TITLE = "Knowledge scribe checkpoint · Learn from GBrain";
const STATE_KEY = "knowledge:gbrain:run";
const MUTATION_KEY = "knowledge:gbrain:pending-mutation";
const PROVIDER = "gbrain";
const MAX_TRIES = 3;
const LIST_LIMIT = 100;
const MAX_WINDOWS = 128;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const PART_CHARS = 12000;
const MAX_CLAIMS = 12;
const CLAIM_KINDS = new Set(["fact", "decision", "commitment", "preference", "belief"]);
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const encoder = new TextEncoder();
const encode = (text) => encoder.encode(text);
const validBrain = (name) => typeof name === "string" && name.length > 0;
// Preserve standalone tokens; names containing separators use an explicit checkpoint escape.
const brainToken = (name) =>
  /^[^/\s\p{Cc}]+$/u.test(name) && name.isWellFormed()
    ? name
    : "encoded " + encodeURIComponent(JSON.stringify(name));
const brainName = (token) =>
  token.startsWith("encoded ") ? JSON.parse(decodeURIComponent(token.slice(8))) : token;
const validSource = (name) => typeof name === "string" && /^[^/\s\p{Cc}]{1,100}$/u.test(name);
const validSlug = (slug) => typeof slug === "string" && /^[^\s\p{Cc}]{1,250}$/u.test(slug);
const timestamp = (at) =>
  typeof at === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(at) &&
  Number.isFinite(Date.parse(at));
const validStart = (start) =>
  start === "all" ||
  (typeof start === "string" &&
    /^\d{4}-\d{2}-\d{2}T00:00:00(?:[+-]\d{2}:\d{2}|Z)$/.test(start) &&
    Number.isFinite(Date.parse(start)));
const published = (receipt) => receipt && (!receipt.state || receipt.state === "published");

function sha256(bytes) {
  const k = [];
  const h = [];
  for (let n = 2; k.length < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) {
      prime = prime && n % d !== 0;
    }
    if (prime) {
      if (h.length < 8) {
        h.push(Math.floor((Math.sqrt(n) % 1) * 2 ** 32));
      }
      k.push(Math.floor((Math.cbrt(n) % 1) * 2 ** 32));
    }
  }
  const words = new Uint32Array((((bytes.length + 8) >> 6) + 1) * 16);
  bytes.forEach((byte, i) => {
    words[i >> 2] |= byte << (24 - (i % 4) * 8);
  });
  words[bytes.length >> 2] |= 0x80 << (24 - (bytes.length % 4) * 8);
  words[words.length - 2] = Math.floor(bytes.length / 2 ** 29);
  words[words.length - 1] = (bytes.length * 8) >>> 0;
  const rotate = (x, n) => (x >>> n) | (x << (32 - n));
  const state = Uint32Array.from(h);
  const w = new Uint32Array(64);
  for (let block = 0; block < words.length; block += 16) {
    w.set(words.subarray(block, block + 16));
    for (let i = 16; i < 64; i++) {
      const s0 = rotate(w[i - 15], 7) ^ rotate(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotate(w[i - 2], 17) ^ rotate(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let [a, b, c, d, e, f, g, hh] = state;
    for (let i = 0; i < 64; i++) {
      const t1 =
        hh + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i];
      const t2 = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, hh].forEach((value, i) => {
      state[i] += value;
    });
  }
  return [...state].map((word) => word.toString(16).padStart(8, "0")).join("");
}

function sourceKey(brain, source, slug) {
  const legacy = PROVIDER + ":" + brain + "/" + source + "/" + slug;
  if (legacy.length <= 300 && !/[/\p{Cc}]/u.test(brain) && brain.isWellFormed()) {
    return legacy;
  }
  // The hash namespace cannot collide with an existing plain source key.
  return PROVIDER + "-sha256:" + sha256(encode(JSON.stringify([brain, source, slug])));
}

function parseTargetKey(key) {
  const [token, source, ...slug] = key.split("/");
  return { brain: brainName(token), source, slug: slug.join("/") };
}

function pendingSourceKey(key) {
  const { brain, source, slug } = parseTargetKey(key);
  return sourceKey(brain, source, slug);
}

function uuid(...parts) {
  const hex = sha256(encode(JSON.stringify(parts)));
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

const clip = (text, max) => (text.length > max ? text.slice(0, max - 1) + "…" : text);
const byKey = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
// GBrain's [[slug]] and [[slug|label]] name GBrain pages. In Knowledge the same syntax links a
// record, and none has a slug for a name, so no GBrain link is ever written as it stands.
const GBRAIN_LINK = /\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g;
// A title takes the link's words only.
const plainLinks = (text) => text.replace(GBRAIN_LINK, (_, slug, label) => (label ?? slug).trim());

function parseCheckpoint(body) {
  const cp = {
    start: "all",
    starts: new Map(),
    cursors: new Map(),
    sources: new Map(),
    pending: new Map(),
    other: [],
  };
  const seen = (brain, source) =>
    validBrain(brain) &&
    validSource(source) &&
    cp.sources.set(brain, (cp.sources.get(brain) ?? new Set()).add(source));
  for (const line of body.split("\n")) {
    let match;
    if ((match = /^Start: (\S+)$/.exec(line))) {
      cp.start = match[1];
    } else if ((match = /^Start (encoded \S+|\S+): (\S+)$/.exec(line))) {
      const name = brainName(match[1]);
      if (!validBrain(name) || !validStart(match[2])) {
        throw new Error("Invalid checkpoint start");
      }
      cp.starts.set(name, match[2]);
    } else if ((match = /^Cursor (.+): (\S+) (\S+)$/.exec(line))) {
      const name = brainName(match[1]);
      if (!validBrain(name) || !timestamp(match[2]) || !validSlug(match[3])) {
        throw new Error("Invalid checkpoint cursor");
      }
      cp.cursors.set(name, { at: match[2], slug: match[3] });
    } else if ((match = /^Sources (encoded \S+|\S+): (.+)$/.exec(line))) {
      match[2].split(" ").forEach((source) => seen(brainName(match[1]), source));
    } else if ((match = /^Canonical ([^/\s]+)\/(\S+): \S+$/.exec(line))) {
      // An earlier version kept a page per source: only the source's name is still read.
      seen(match[1], match[2]);
    } else if ((match = /^Pending ([^/]+\/[^/\s]+\/\S+): (.+)$/.exec(line))) {
      const tries = /^(.*) \(try (\d+)\)$/.exec(match[2]);
      const why = tries ? tries[1] : match[2];
      const enrich = /^enrich (\S+)(?: from (\d+))?(?: cursor ([A-Za-z0-9_-]{1,2000}))?$/.exec(why);
      const count = Number(tries?.[2] ?? 0);
      const { brain, source, slug } = parseTargetKey(match[1]);
      if (
        !validBrain(brain) ||
        !validSource(source) ||
        !validSlug(slug) ||
        !Number.isSafeInteger(count)
      ) {
        throw new Error("Invalid checkpoint pending entry");
      }
      cp.pending.set(
        [brainToken(brain), source, slug].join("/"),
        enrich
          ? {
              kind: "enrich",
              page: enrich[1],
              from: Number(enrich[2] ?? 1),
              cursor: enrich[3],
              tries: count,
            }
          : { kind: "retry", reason: why, tries: count },
      );
    } else if (line.trim()) {
      cp.other.push(line);
    }
  }
  return cp;
}

function renderCheckpoint(cp) {
  const why = (p) =>
    `${p.kind === "enrich" ? `enrich ${p.page}${p.from > 1 ? ` from ${p.from}` : ""}${p.cursor ? ` cursor ${p.cursor}` : ""}` : p.reason} (try ${p.tries})`;
  return (
    [
      `Start: ${cp.start}`,
      ...[...cp.starts]
        .toSorted(byKey)
        .map(([brain, start]) => `Start ${brainToken(brain)}: ${start}`),
      ...[...cp.cursors]
        .toSorted(byKey)
        .map(([brain, c]) => `Cursor ${brainToken(brain)}: ${c.at} ${c.slug}`),
      ...[...cp.sources]
        .toSorted(byKey)
        .map(
          ([brain, sources]) =>
            `Sources ${brainToken(brain)}: ${[...sources].toSorted((a, b) => byKey([a], [b])).join(" ")}`,
        ),
      ...[...cp.pending].toSorted(byKey).map(([key, p]) => `Pending ${key}: ${why(p)}`),
      ...cp.other,
    ].join("\n") + "\n"
  );
}

async function knowledge(name, input) {
  const native = globalThis[name];
  if (typeof native === "function") {
    return native(input);
  }
  const handle = (await catalog.search(name, { limit: 5 })).find(
    (item) => item.callableName === name && item.source === "openclaw",
  );
  if (!handle) {
    throw new Error("A required Knowledge tool is unavailable");
  }
  return handle(input);
}

async function discoverBrains(selected) {
  const groups = new Map();
  for (const tool of ["list_pages", "get_page"]) {
    for (const handle of await catalog.search(tool, { limit: 50 })) {
      const ns = /^MCP\.([^.]+)\./.exec(handle.callableName)?.[1];
      if (handle.source !== "mcp" || handle.toolName !== tool || !ns) {
        continue;
      }
      const name = (await handle.describe())?.server?.serverName;
      if (!selected.includes(name)) {
        continue;
      }
      const group = groups.get(name) ?? new Map();
      const pair = group.get(ns) ?? {};
      pair[tool] = Object.hasOwn(pair, tool) ? null : handle;
      group.set(ns, pair);
      groups.set(name, group);
    }
  }
  return selected.flatMap((name) => {
    const pair = groups.get(name);
    if (pair?.size !== 1) {
      return [];
    }
    const [{ list_pages: list, get_page: get }] = pair.values();
    return list && get ? [{ name, list, get }] : [];
  });
}

const mcpText = (result) =>
  (result.content ?? []).filter((block) => block.type === "text").map((block) => block.text);
const mcpJson = (result) => result.structuredContent ?? JSON.parse(mcpText(result)[0]);

async function listBrain(brain, cp, start) {
  const cursor = cp.cursors.get(brain.name);
  const result = await brain.list({
    source_id: "__all__",
    sort: "updated_asc",
    limit: LIST_LIMIT,
    ...(cursor
      ? { updated_after: cursor.at, updated_after_slug: cursor.slug }
      : start === "all"
        ? {}
        : { updated_after: start }),
  });
  if (result.isError) {
    throw new Error("Could not list selected brain");
  }
  const blocks = mcpText(result);
  const groups = blocks.filter(
    (item) => item.trimStart().startsWith("[") && !item.trimStart().startsWith("[gbrain notice"),
  );
  const listing =
    result.structuredContent ?? (groups.length ? groups.flatMap((item) => JSON.parse(item)) : null);
  if (
    !Array.isArray(listing) ||
    listing.length > LIST_LIMIT ||
    !listing.every(
      (row) =>
        row && validSlug(row.slug) && validSource(row.source_id) && timestamp(row.updated_at_iso),
    )
  ) {
    throw new Error("Invalid GBrain page listing");
  }
  const keys = new Set(
    listing.map((row) => JSON.stringify([withMicros(row.updated_at_iso), row.slug, row.source_id])),
  );
  if (keys.size !== listing.length) {
    throw new Error("Ambiguous GBrain pagination key");
  }
  const truncated =
    result._meta?.pagination?.truncated === true ||
    blocks.some((text) => text.startsWith("[gbrain notice listing_truncated"));
  if (!listing.length && truncated) {
    throw new Error("Incomplete GBrain page listing");
  }
  if (
    (truncated || listing.length === LIST_LIMIT) &&
    listing.length &&
    order(listing[0], listing.at(-1)) === 0
  ) {
    // The server cannot resume inside this group. Do not advance past unseen tied rows.
    throw new Error("GBrain listing truncates a tied pagination key");
  }
  return listing;
}

async function readPage(ctx, brain, target) {
  const base = { slug: target.slug, source_id: target.source_id };
  const first = await brain.get({ ...base, include_content: true, content_only: true });
  if (first.isError) {
    if (mcpJson(first)?.code === "page_not_found") {
      return { skipped: true };
    }
    throw new Error("Could not read GBrain page");
  }
  const page = mcpJson(first);
  const matches = (reply) =>
    reply &&
    (!reply.slug || reply.slug === base.slug) &&
    (!reply.source_id || reply.source_id === base.source_id);
  if (!matches(page)) {
    throw new Error("Mismatched GBrain page");
  }
  const windows = [];
  if (typeof page.content !== "string" && !page.quarantined && !page.deleted_at) {
    const cursors = new Set();
    let cursor;
    do {
      const result = await brain.get({
        ...base,
        body: "window",
        view: "markdown",
        ...(cursor ? { cursor } : {}),
      });
      if (result.isError) {
        throw new Error("Could not read GBrain page window");
      }
      const window = mcpJson(result);
      if (
        !matches(window) ||
        window.view !== "markdown" ||
        !window.window ||
        window.quarantined ||
        window.deleted_at ||
        (page.revision !== undefined && window.revision !== page.revision) ||
        !(window.size?.total_bytes > 0 && window.size.total_bytes <= MAX_PAGE_BYTES)
      ) {
        throw new Error("Invalid GBrain page window");
      }
      windows.push(window);
      cursor = window.next_cursor;
      if (
        cursor != null &&
        (typeof cursor !== "string" ||
          !cursor ||
          cursor.length > 4096 ||
          cursors.has(cursor) ||
          windows.length >= MAX_WINDOWS)
      ) {
        throw new Error("Incomplete GBrain page pagination");
      }
      cursors.add(cursor);
    } while (cursor);
  }
  if (typeof page.content === "string" && page.content.length > MAX_PAGE_BYTES) {
    throw new Error("GBrain page exceeds the import limit");
  }
  const row = ctx.normalizePage({
    brain: brain.name,
    source: base.source_id,
    slug: base.slug,
    page,
    windows,
    encode,
    hash: sha256,
  });
  if (row.original?.bytes.length > MAX_PAGE_BYTES) {
    throw new Error("GBrain page exceeds the import limit");
  }
  return row;
}

function base64(bytes) {
  let result = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i],
      b = bytes[i + 1] ?? 0,
      c = bytes[i + 2] ?? 0;
    result +=
      BASE64[a >> 2] +
      BASE64[((a & 3) << 4) | (b >> 4)] +
      (i + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >> 6)] : "=") +
      (i + 2 < bytes.length ? BASE64[c & 63] : "=");
  }
  return result;
}

async function attachOriginal(ctx, key, original) {
  const requestId = uuid("attach", key, original.sha256);
  let receipt;
  // Stay below the transport's per-call JSON limit, including the envelope.
  const chunkSize = 32 * 1024;
  for (let offset = 0; offset < original.bytes.length; offset += chunkSize) {
    const bytes = original.bytes.subarray(offset, offset + chunkSize);
    const final = offset + bytes.length === original.bytes.length;
    receipt = await ctx.call("knowledge_attach", {
      requestId,
      expectedVaultId: ctx.fence.expectedVaultId,
      filename: `gbrain-${original.sha256.slice(0, 16)}.md`,
      mediaType: "text/markdown",
      attribution: key,
      offset,
      data: base64(bytes),
      final,
    });
    if (
      receipt?.requestId !== requestId ||
      !Number.isInteger(receipt.receivedBytes) ||
      receipt.receivedBytes < offset + bytes.length ||
      receipt.receivedBytes > original.bytes.length
    ) {
      throw new Error("GBrain evidence upload was not confirmed");
    }
  }
  if (
    receipt?.state !== "complete" ||
    receipt.evidence?.sha256 !== original.sha256 ||
    !receipt.evidence.path
  ) {
    throw new Error("GBrain evidence upload was not verified");
  }
  return receipt.evidence;
}

// Resolve only within this exact source. Slugs are not globally unique within a brain.
async function importedPage(ctx, brain, source, slug) {
  const key = sourceKey(brain, source, slug);
  if (!ctx.imported.has(key)) {
    const check = await ctx.call("knowledge_source_check", {
      provider: PROVIDER,
      key,
      sha256: "0".repeat(64),
    });
    ctx.imported.set(key, published(check.receipt) ? check.receipt.items?.[0]?.id : undefined);
  }
  return ctx.imported.get(key);
}

// A body keeps the connection: a link to a page already imported becomes a link to its source
// page, and any other becomes its words and its GBrain citation.
async function renderLinks(ctx, brain, source, text) {
  let out = "";
  let at = 0;
  let lookups = 0;
  for (const match of text.matchAll(GBRAIN_LINK)) {
    const slug = match[1].trim();
    const label = (match[2] ?? slug).trim();
    const id =
      validSlug(slug) && lookups++ < 12 ? await importedPage(ctx, brain, source, slug) : undefined;
    const citation = sourceKey(brain, source, slug);
    out +=
      text.slice(at, match.index) +
      (id
        ? `[[${id}|${label}]]`
        : label === slug && citation.startsWith(PROVIDER + ":")
          ? citation
          : `${label} (${citation})`);
    at = match.index + match[0].length;
  }
  return out + text.slice(at);
}

// The claim GBrain already extracted from an atom or event page, as a claim under its source page.
async function extractedClaim(ctx, brain, source, row, page, evidence) {
  const { quote, ...claim } = row.claim;
  return {
    ...claim,
    title: plainLinks(claim.title),
    body: await renderLinks(ctx, brain, source, claim.body),
    source_page: page,
    dependencies: [page],
    evidence: [{ ...evidence, attribution: row.citation, ...(quote ? { quote } : {}) }],
  };
}

// Historical batches can include claims that Knowledge has since filed, edited,
// or retired. Verify the current source and retained attachment, not the old claim revision.
async function verifyRetainedSource(ctx, id, key, digest) {
  if (!id) {
    throw new Error("Source receipt is missing its original");
  }
  const { record, evidence } = await ctx.call("knowledge_record", { id, includeEvidence: true });
  if (
    record?.id !== id ||
    record.type !== "source" ||
    record.fields?.source_key !== key ||
    !evidence?.some((entry) => entry.sha256 === digest)
  ) {
    throw new Error("Historical GBrain source is not retained");
  }
  const verification = await ctx.call("knowledge_verify", {
    records: [{ id, expectedRevision: record.revision, expectedHash: record.hash }],
  });
  if (
    verification.index === "unavailable" ||
    verification.failed !== 0 ||
    verification.passed !== 1 ||
    verification.nextOffset != null
  ) {
    throw new Error("Historical GBrain source did not verify");
  }
  return id;
}

// Retains one page's original and publishes its source page, with the claim GBrain already extracted.
async function importPage(ctx, brain, row, revision) {
  const { original, source } = row;
  if (!original.bytes.length) {
    return { outcome: "skipped" };
  }
  const key = sourceKey(brain, source, row.id);
  const identity = { provider: PROVIDER, key, sha256: original.sha256 };
  const check = await ctx.call("knowledge_source_check", identity);
  for (const other of check.state === "missing"
    ? ctx.readBrains.filter((name) => name !== brain)
    : []) {
    const otherKey = sourceKey(other, source, row.id);
    const seen = await ctx.call("knowledge_source_check", {
      provider: PROVIDER,
      key: otherKey,
      sha256: original.sha256,
    });
    if (seen.state === "unchanged" && published(seen.receipt)) {
      await verifyRetainedSource(ctx, seen.receipt.items?.[0]?.id, otherKey, original.sha256);
      return { outcome: "duplicate" };
    }
  }
  if (check.state === "unchanged") {
    const receipt = await settle(ctx, check.receipt?.requestId, check.receipt);
    if (!published(check.receipt)) {
      await verifyRecords(ctx, receipt, original.sha256, true);
    }
    return {
      outcome: "unchanged",
      sourceId: await verifyRetainedSource(ctx, receipt.items?.[0]?.id, key, original.sha256),
    };
  }
  const previous = check.state === "changed" ? check.receipt : undefined;
  if (check.state === "changed" && !previous?.requestId) {
    throw new Error("The previous source revision has no recoverable receipt");
  }
  if (previous && !published(previous)) {
    const recovered = await settle(ctx, previous.requestId, previous);
    await verifyRecords(ctx, recovered, undefined, true);
  }
  const evidence = await attachOriginal(ctx, key, original);
  const title = plainLinks(row.title ?? row.id);
  const items = [
    {
      key: "page",
      kind: "page",
      input: {
        title: `${clip(title, 180)} · ${original.sha256.slice(0, 10)}`,
        type: "source",
        body: `GBrain ${row.type ?? "page"}: ${title}.\n\nOrigin: ${key}; revision ${revision}. The attachment keeps the page's markdown word for word.`,
        fields: {
          provider: PROVIDER,
          source_key: key,
          ...(revision ? { source_revision: revision } : {}),
        },
        attachments: [evidence],
      },
    },
  ];
  if (row.claim) {
    items.push({
      key: "claim",
      kind: "claim",
      input: await extractedClaim(ctx, brain, source, row, "@page", evidence),
    });
  }
  // The batch goes under the identity of the original it retains; changed bytes name the earlier one.
  const receipt = await mutate(
    ctx,
    "knowledge_publish_batch",
    {
      requestId: uuid("publish", key, original.sha256, previous?.requestId ?? ""),
      ...ctx.fence,
      source: identity,
      ...(previous ? { expectedPreviousRequestId: previous.requestId } : {}),
      items,
    },
    { evidenceHash: original.sha256, sourceDependency: true },
  );
  return { outcome: previous ? "changed" : "imported", receipt, sourceId: receipt.items[0].id };
}

// The next lines of a page's retained original, numbered, from the line its pending entry names.
async function readPart(ctx, key, pending) {
  const record = await ctx.call("knowledge_record", { id: pending.page, includeEvidence: true });
  const evidence = record.evidence?.[0];
  if (
    !evidence ||
    record.record?.id !== pending.page ||
    record.record?.fields?.source_key !== pendingSourceKey(key)
  ) {
    throw new Error("its source page has no retained original");
  }
  const locator = { id: pending.page, path: evidence.path, sha256: evidence.sha256 };
  let text = "";
  let cursor = pending.cursor;
  const cursors = new Set([cursor]);
  do {
    const read = await ctx.call("knowledge_evidence_read", {
      ...locator,
      maxChars: 3000,
      ...(cursor ? { cursor } : { startLine: pending.from }),
    });
    if (
      typeof read.text !== "string" ||
      !Number.isInteger(read.range?.endLine) ||
      (read.nextCursor && (!read.text || cursors.has(read.nextCursor)))
    ) {
      throw new Error("Incomplete retained evidence read");
    }
    text += read.text;
    cursor = read.nextCursor;
    cursors.add(cursor);
  } while (cursor && text.length < PART_CHARS);
  const lines = text.split("\n");
  const nextLine = pending.from + lines.length - 1;
  // The next passage can start inside a line. Do not hand out its line number before its text.
  if (lines.length > 1 && lines.at(-1) === "") {
    lines.pop();
  }
  return {
    title: String(record.record?.title ?? "").replace(/ · [a-f0-9]{10}$/, ""),
    path: evidence.path,
    sha256: evidence.sha256,
    from: pending.from,
    to: pending.from + lines.length - 1,
    cursor: pending.cursor,
    nextCursor: cursor,
    nextLine,
    text: lines.map((line, index) => `${pending.from + index}: ${line}`).join("\n"),
  };
}

// Publishes the claims a model read in one part under the page's source page, each citing its lines.
async function publishClaims(ctx, asked, claims) {
  const requestId = uuid(
    "claims",
    asked.key,
    asked.page,
    String(asked.from),
    asked.sha256,
    ...(asked.cursor ? [asked.cursor] : []),
  );
  const prior = (await ctx.call("knowledge_mutation", { requestId, includeFiles: false })).receipt;
  const citation = pendingSourceKey(asked.key);
  if (prior) {
    if (published(prior)) {
      // A previous run may already have finished this passage. Consolidation can edit or
      // retire its claims without changing the source. Never create replacements for them.
      await verifyRetainedSource(ctx, asked.page, citation, asked.sha256);
      return 0;
    }
    const receipt = await settle(ctx, requestId, prior);
    await verifyRecords(ctx, receipt, undefined, asked.page);
    return receipt.items.length;
  }
  const { brain, source } = parseTargetKey(asked.key);
  const subjects = new Map();
  const items = [];
  if (claims.length > MAX_CLAIMS) {
    throw new Error("Too many claims for one passage");
  }
  for (const claim of claims) {
    const body = typeof claim?.text === "string" ? claim.text.trim() : "";
    const lines = claim?.lines;
    if (
      !body ||
      !Array.isArray(lines) ||
      lines.length !== 2 ||
      !lines.every(Number.isInteger) ||
      lines[0] < asked.from ||
      lines[1] > asked.to ||
      lines[0] > lines[1]
    ) {
      throw new Error("A claim does not cite the handed-out passage");
    }
    const about = typeof claim.about === "string" ? clip(claim.about.trim(), 200) : "";
    if (about && !subjects.has(about)) {
      // Knowledge resolves an exact title or alias and never picks between two pages.
      const found = await ctx.call("knowledge_lookup", { query: about });
      const [hit] = found.hits ?? [];
      const entity =
        found.outcome === "found" &&
        found.hits.length === 1 &&
        !hit.kind &&
        !["source", "note"].includes(hit.type);
      subjects.set(about, entity ? hit.id : undefined);
    }
    items.push({
      key: `c${items.length}`,
      kind: "claim",
      input: {
        title: clip(plainLinks(body), 200),
        // A model can copy a GBrain link out of the page: it is rendered like the page's own.
        body: await renderLinks(ctx, brain, source, clip(body, 2000)),
        claim_kind: CLAIM_KINDS.has(claim.kind) ? claim.kind : "fact",
        assertion_origin: "source",
        attribution: citation,
        source_page: asked.page,
        dependencies: [asked.page],
        // A subject Knowledge has no page for stays a hint: the Consolidation scribe files it.
        ...(subjects.get(about) ? { entities: [subjects.get(about)] } : {}),
        ...(about && !subjects.get(about) ? { subject_hint: about } : {}),
        evidence: [
          {
            path: asked.path,
            sha256: asked.sha256,
            start_line: Math.min(...lines),
            end_line: Math.max(...lines),
            attribution: citation,
          },
        ],
      },
    });
  }
  if (!items.length) {
    return 0;
  }
  await mutate(
    ctx,
    "knowledge_publish_batch",
    {
      requestId,
      ...ctx.fence,
      items,
    },
    { sourceDependency: asked.page },
  );
  return items.length;
}

const checkedStatus = (status) =>
  status.scope === "private" &&
  status.store === "ready" &&
  status.writesEnabled &&
  typeof status.vault === "string" &&
  status.vault &&
  typeof status.ontologyFingerprint === "string" &&
  status.ontologyFingerprint;

async function settle(ctx, requestId, receipt) {
  if (published(receipt)) {
    return receipt;
  }
  if (requestId && receipt?.state === "accepted") {
    const inspected = (await ctx.call("knowledge_mutation", { requestId, includeFiles: false }))
      .receipt;
    if (inspected?.requestId !== requestId) {
      throw new Error("Could not confirm accepted Knowledge mutation");
    }
    if (published(inspected)) {
      return inspected;
    }
    if (inspected.state === "accepted") {
      const resumed = await ctx.call("knowledge_resume", { requestId });
      if (published(resumed)) {
        return resumed;
      }
    }
  }
  throw new Error("Knowledge mutation needs attention");
}

async function verifyRecords(ctx, receipt, evidenceHash, sourceDependency, body) {
  const items = receipt.items ?? [receipt];
  if (
    !items.length ||
    items.some(
      ({ id, revision, hash }) => !id || !Number.isInteger(revision) || revision < 1 || !hash,
    )
  ) {
    throw new Error("Incomplete Knowledge receipt");
  }
  const records = [];
  for (const [index, item] of items.entries()) {
    const expectedSource =
      typeof sourceDependency === "string"
        ? sourceDependency
        : sourceDependency && index > 0
          ? items[0].id
          : undefined;
    records.push({
      id: item.id,
      expectedRevision: item.revision,
      expectedHash: item.hash,
      ...(expectedSource
        ? { source_page: expectedSource, expectedDependencies: [expectedSource] }
        : {}),
    });
    const exact = await ctx.call("knowledge_record", {
      id: item.id,
      ...(body !== undefined ? { maxChars: 48000 } : {}),
      ...(evidenceHash && index === 0 ? { includeEvidence: true } : {}),
    });
    const { record } = exact;
    if (
      record?.id !== item.id ||
      record.revision !== item.revision ||
      record.hash !== item.hash ||
      (body !== undefined && (exact.nextOffset != null || record.body !== body)) ||
      (evidenceHash &&
        index === 0 &&
        !exact.evidence?.some((entry) => entry.sha256 === evidenceHash))
    ) {
      throw new Error("Knowledge exact readback did not match publication");
    }
  }
  const verification = await ctx.call("knowledge_verify", { records, limit: 50 });
  if (
    verification.index === "unavailable" ||
    verification.failed !== 0 ||
    verification.passed !== records.length ||
    verification.nextOffset != null
  ) {
    throw new Error("Knowledge verification was incomplete");
  }
}

async function recoverMutation(ctx, pending, inspect) {
  const { tool, input, expected } = pending;
  const { requestId } = input;
  if (
    input.expectedVaultId !== ctx.fence.expectedVaultId ||
    input.expectedOntologyFingerprint !== ctx.fence.expectedOntologyFingerprint
  ) {
    throw new Error("Original Knowledge scope is unavailable for recovery");
  }
  // Inspect the original receipt before replay. A missing journal can only be retried with the exact original request.
  let receipt = inspect
    ? (await ctx.call("knowledge_mutation", { requestId, includeFiles: false })).receipt
    : undefined;
  if (!receipt) {
    try {
      receipt = await ctx.call(tool, input);
    } catch (error) {
      receipt = (await ctx.call("knowledge_mutation", { requestId, includeFiles: false })).receipt;
      // Correct only definite pre-acceptance refusals with an authoritative missing receipt.
      if (
        tool === "knowledge_publish_batch" &&
        receipt === null &&
        /(?:[Nn]o batch accepted[.]|Invalid resolved payload for batch item [a-z][a-z0-9_-]{0,39})$/.test(
          error?.message,
        )
      ) {
        await store(MUTATION_KEY, undefined);
        throw new Error("Knowledge rejected the write before acceptance", { cause: error });
      }
    }
  }
  if (receipt?.requestId && receipt.requestId !== requestId) {
    throw new Error("Knowledge receipt did not match the original request");
  }
  receipt = await settle(ctx, requestId, receipt);
  await verifyRecords(
    ctx,
    receipt,
    expected.evidenceHash,
    expected.sourceDependency,
    expected.body,
  );
  await store(MUTATION_KEY, undefined);
  return receipt;
}

async function mutate(ctx, tool, input, expected = {}) {
  const pending = { tool, input, expected };
  await store(MUTATION_KEY, pending);
  return recoverMutation(ctx, pending, false);
}

// A scheduled child may not have the previous run's session store. Keep the
// request identity stable for each revision so the next run can recover it.
const checkpointRequest = (record) =>
  uuid("edit-checkpoint", record.id, String(record.revision), record.hash);

async function readCheckpoint(ctx) {
  const lookup = await ctx.call("knowledge_lookup", { query: CHECKPOINT_TITLE });
  let id;
  if (lookup.outcome === "missing") {
    const body = "Start: all\n";
    const requestId = uuid("create-checkpoint", CHECKPOINT_TITLE);
    const prior = (await ctx.call("knowledge_mutation", { requestId, includeFiles: false }))
      .receipt;
    if (prior) {
      const receipt = await settle(ctx, requestId, prior);
      await verifyRecords(ctx, receipt, undefined, undefined, body);
      id = receipt.id;
    } else {
      id = (
        await mutate(
          ctx,
          "knowledge_save_page",
          {
            ...ctx.fence,
            requestId,
            title: CHECKPOINT_TITLE,
            type: "note",
            body,
          },
          { body },
        )
      ).id;
    }
  } else if (
    lookup.outcome === "found" &&
    lookup.hits?.length === 1 &&
    lookup.hits[0].title === CHECKPOINT_TITLE &&
    lookup.hits[0].type === "note"
  ) {
    id = lookup.hits[0].id;
  } else {
    throw new Error("GBrain checkpoint identity is ambiguous");
  }
  let checkpoint = await ctx.call("knowledge_record", { id, maxChars: 48000 });
  if (checkpoint.record?.id === id && checkpoint.record.hash && checkpoint.record.revision) {
    const requestId = checkpointRequest(checkpoint.record);
    const prior = (await ctx.call("knowledge_mutation", { requestId, includeFiles: false }))
      .receipt;
    if (prior) {
      const receipt = await settle(ctx, requestId, prior);
      await verifyRecords(ctx, receipt);
      checkpoint = await ctx.call("knowledge_record", { id, maxChars: 48000 });
      if (
        checkpoint.record?.revision !== receipt.revision ||
        checkpoint.record?.hash !== receipt.hash
      ) {
        throw new Error("The recovered checkpoint did not match its receipt");
      }
    }
  }
  if (
    checkpoint.nextOffset != null ||
    checkpoint.record?.id !== id ||
    checkpoint.record.title !== CHECKPOINT_TITLE ||
    typeof checkpoint.record.body !== "string"
  ) {
    throw new Error("Could not read GBrain checkpoint in full");
  }
  const cp = parseCheckpoint(checkpoint.record.body);
  return { checkpoint: checkpoint.record, cp };
}

const targetKey = (brain, row) => `${brainToken(brain)}/${row.source_id}/${row.slug}`;
const withMicros = (at) =>
  at.replace(/(?:\.(\d+))?Z$/, (_, fraction = "") => `.${fraction.padEnd(6, "0")}Z`);
const order = (a, b) =>
  byKey([withMicros(a.updated_at_iso)], [withMicros(b.updated_at_iso)]) ||
  byKey([a.slug], [b.slug]);

async function importNext(ctx, brains, settings) {
  const cp = ctx.cp;
  const started = Date.now();
  const first = ctx.nextBrain % brains.length;
  for (const brain of [...brains.slice(first), ...brains.slice(0, first)]) {
    if (ctx.idleBrains.has(brain.name)) {
      ctx.nextBrain++;
      continue;
    }
    if (Date.now() - started > 5500) {
      return true;
    }
    ctx.nextBrain++;
    let listing;
    const start = cp.starts.get(brain.name) ?? settings.start;
    try {
      listing = await listBrain(brain, cp, start);
      const cursor = cp.cursors.get(brain.name);
      if (
        !cursor &&
        start !== "all" &&
        listing.some((row) => Date.parse(row.updated_at_iso) < Date.parse(start))
      ) {
        throw new Error("GBrain listing exceeded its requested date range");
      }
      if (
        listing.some((row, index) =>
          index
            ? order(listing[index - 1], row) > 0
            : cursor && order({ updated_at_iso: cursor.at, slug: cursor.slug }, row) >= 0,
        )
      ) {
        throw new Error("Out-of-order GBrain pagination");
      }
    } catch {
      ctx.unavailableBrains.add(brain.name);
      ctx.idleBrains.add(brain.name);
      continue;
    }
    cp.starts.set(brain.name, start);
    const pendingPrefix = brainToken(brain.name) + "/";
    const due = [...cp.pending].find(
      ([key, value]) =>
        key.startsWith(pendingPrefix) && value.kind === "retry" && !ctx.failedReads.has(key),
    );
    const listed = listing[0];
    const [key, previous] = due ?? [listed && targetKey(brain.name, listed), undefined];
    if (!key) {
      ctx.idleBrains.add(brain.name);
      continue;
    }
    if (!due) {
      // GBrain only accepts timestamp/slug keysets. Keep every other row at
      // this key by exact source identity before moving the cursor past it.
      for (const tied of listing.slice(1)) {
        if (order(listed, tied) !== 0) {
          break;
        }
        const tiedKey = targetKey(brain.name, tied);
        if (!cp.pending.has(tiedKey)) {
          cp.pending.set(tiedKey, { kind: "retry", reason: "tied GBrain cursor", tries: 0 });
        }
      }
      cp.cursors.set(brain.name, { at: listed.updated_at_iso, slug: listed.slug });
      if (ctx.failedReads.has(key)) {
        return true;
      }
    }
    const { source, slug } = parseTargetKey(key);
    let row;
    try {
      row = await readPage(ctx, brain, { source_id: source, slug });
    } catch {
      ctx.failedReads.add(key);
      cp.pending.set(key, {
        kind: "retry",
        reason: "incomplete GBrain read",
        tries: Math.min((previous?.tries ?? 0) + 1, MAX_TRIES),
      });
    }
    if (row) {
      if (row.skipped) {
        ctx.totals.skipped++;
        cp.pending.delete(key);
      } else {
        // A failed or uncertain write exits this cell before its checkpoint is changed.
        const result = await importPage(ctx, brain.name, row, row.revision);
        const outcome = result.outcome === "changed" ? "imported" : result.outcome;
        ctx.totals[outcome]++;
        cp.pending.delete(key);
        if (result.sourceId) {
          const sources = cp.sources.get(brain.name) ?? new Set();
          cp.sources.set(brain.name, sources.add(source));
        }
        if (result.receipt) {
          ctx.totals.claims += result.receipt.items.length - 1;
        }
        if (row.class === "enrich" && result.sourceId) {
          cp.pending.set(key, { kind: "enrich", page: result.sourceId, from: 1, tries: 0 });
        }
      }
    }
    return true;
  }
  return false;
}

async function run(given, normalizePage) {
  const initial = Object.hasOwn(given, "brains");
  let state;
  if (initial) {
    if (
      !Array.isArray(given.brains) ||
      !given.brains.length ||
      given.brains.length > 50 ||
      !given.brains.every(validBrain) ||
      new Set(given.brains).size !== given.brains.length ||
      !validStart(given.start) ||
      !Number.isSafeInteger(given.share) ||
      given.share < 1
    ) {
      return {
        ok: false,
        failed: "Select at least one valid GBrain server and supply valid run settings",
      };
    }
    const { brains, start, share } = given;
    state = {
      settings: { brains, start, share },
      totals: { imported: 0, unchanged: 0, skipped: 0, duplicate: 0, claims: 0, enriched: 0 },
      handout: 0,
      failedReads: [],
      deferredEnrichment: [],
      idleBrains: [],
      unavailableBrains: [],
      nextBrain: 0,
    };
  } else {
    state = await load(STATE_KEY);
    if (!state || given.run !== state.run) {
      return { ok: false, failed: "Start with this run's explicit GBrain settings" };
    }
  }
  const pending = await load(MUTATION_KEY);
  let status = await knowledge("knowledge_status", {});
  if (
    initial &&
    !pending &&
    status.scope === "private" &&
    status.writesEnabled &&
    status.store === "unprovisioned"
  ) {
    // Opening the ontology through a Knowledge tool provisions the authorized private store.
    await knowledge("knowledge_ontology", {});
    status = await knowledge("knowledge_status", {});
  }
  if (!checkedStatus(status)) {
    return {
      ok: false,
      failed: "This run needs a ready private Knowledge store with writes enabled",
    };
  }
  const fence = {
    expectedVaultId: status.vault,
    expectedOntologyFingerprint: status.ontologyFingerprint,
  };
  if (!initial && (state.vault !== status.vault || state.ontology !== status.ontologyFingerprint)) {
    return { ok: false, failed: "The private Knowledge vault or ontology changed during the run" };
  }
  if (initial) {
    await store(STATE_KEY, undefined);
  }
  const ctx = {
    call: knowledge,
    fence,
    imported: new Map(),
    totals: state.totals,
    readBrains: [],
    failedReads: new Set(state.failedReads),
    idleBrains: new Set(state.idleBrains),
    unavailableBrains: new Set(state.unavailableBrains),
    nextBrain: state.nextBrain,
  };
  if (pending) {
    await recoverMutation(ctx, pending, true);
  }

  const settings = state.settings;
  const brains = await discoverBrains(settings.brains);
  if (!brains.length) {
    return {
      ok: false,
      stop: "retry",
      failed: "No selected GBrain MCP server exposes both read tools unambiguously to this run",
    };
  }
  ctx.readBrains = brains.map(({ name }) => name);
  if (initial) {
    state.run = `${Date.now()}-${Math.random()}`;
    state.vault = status.vault;
    state.ontology = status.ontologyFingerprint;
  }
  const { checkpoint, cp } = await readCheckpoint(ctx);
  ctx.cp = cp;
  const selected = (key) => ctx.readBrains.includes(parseTargetKey(key).brain);
  const deferredEnrichment = new Set(state.deferredEnrichment);
  const queue = () =>
    [...cp.pending].filter(
      ([key, entry]) => selected(key) && entry.kind === "enrich" && !deferredEnrichment.has(key),
    );
  const asked = state.asked;
  const waiting = asked && cp.pending.get(asked.key);
  if (given.claims !== undefined) {
    if (
      !asked ||
      !selected(asked.key) ||
      given.handout !== asked.handout ||
      waiting?.kind !== "enrich" ||
      waiting.page !== asked.page ||
      waiting.from !== asked.from ||
      waiting.cursor !== asked.cursor ||
      !Array.isArray(given.claims)
    ) {
      return { ok: false, failed: "The claim answer does not match this run's current page" };
    }
    ctx.totals.claims += await publishClaims(ctx, asked, given.claims);
    if (asked.nextCursor) {
      cp.pending.set(asked.key, {
        ...waiting,
        from: asked.nextLine,
        cursor: asked.nextCursor,
        tries: 0,
      });
    } else {
      cp.pending.delete(asked.key);
      ctx.totals.enriched++;
    }
    delete state.asked;
  }
  let workLeft = true;
  const shareSpent = () => ctx.totals.enriched >= settings.share;
  if (!shareSpent() && !queue().length && given.claims === undefined) {
    ctx.normalizePage = normalizePage;
    workLeft = await importNext(ctx, brains, settings);
  }
  let page;
  if (!shareSpent() && queue().length) {
    const [key, entry] = queue()[0];
    try {
      const { title, text, ...where } = await readPart(ctx, key, entry);
      const handout = ++state.handout;
      state.asked = { key, page: entry.page, handout, ...where };
      page = {
        handout,
        title,
        text,
        lines: [where.from, where.to],
        more: Boolean(where.nextCursor),
      };
    } catch {
      // The original and this passage position stay pending. A different page can proceed.
      deferredEnrichment.add(key);
      delete state.asked;
    }
  }
  const body = renderCheckpoint(cp);
  if (body !== checkpoint.body) {
    await mutate(
      ctx,
      "knowledge_edit_body",
      {
        ...fence,
        requestId: checkpointRequest(checkpoint),
        id: checkpoint.id,
        expectedRevision: checkpoint.revision,
        expectedHash: checkpoint.hash,
        start: 0,
        end: checkpoint.body.length,
        replacement: body,
        reason: "Update verified GBrain import coverage and pending pages.",
      },
      { body },
    );
  }
  const pendingReads = [...cp.pending].filter(
    ([key, entry]) => entry.kind === "retry" && settings.brains.includes(parseTargetKey(key).brain),
  ).length;
  const unavailable =
    settings.brains.length -
    brains.length +
    brains.filter(({ name }) => ctx.unavailableBrains.has(name)).length;
  const waitingForRetry = pendingReads > 0 || unavailable > 0 || deferredEnrichment.size > 0;
  const stop = page
    ? undefined
    : shareSpent()
      ? "share"
      : !workLeft && !queue().length
        ? waitingForRetry
          ? "retry"
          : "done"
        : undefined;
  const totals = ctx.totals;
  const report = `GBrain pages imported ${totals.imported}, unchanged ${totals.unchanged}, duplicates ${totals.duplicate}, skipped ${totals.skipped}, reads pending ${pendingReads + deferredEnrichment.size}; claims verified ${totals.claims}; selected brains unavailable ${unavailable}`;
  state.failedReads = [...ctx.failedReads];
  state.deferredEnrichment = [...deferredEnrichment];
  state.idleBrains = [...ctx.idleBrains];
  state.unavailableBrains = [...ctx.unavailableBrains];
  state.nextBrain = ctx.nextBrain % brains.length;
  await store(STATE_KEY, stop ? undefined : state);
  return {
    ok: true,
    run: state.run,
    ...(page ? { page } : {}),
    ...(stop ? { stop } : {}),
    attention: waitingForRetry,
    report,
  };
}

async function gbrainImport(given, normalizePage) {
  if (typeof catalog === "undefined" || typeof load !== "function" || typeof store !== "function") {
    return {
      ok: false,
      failed: "Learn from GBrain requires OpenClaw Code Mode with session storage",
    };
  }
  try {
    return await run(given ?? {}, normalizePage);
  } catch (error) {
    const pending = await load(MUTATION_KEY).catch(() => undefined);
    // A pending publication fences catalog reads, including knowledge_status.
    // Without a verified vault status, leave recovery to the original writer.
    if (!pending && String(error).includes("Knowledge publication pending or conflicted")) {
      return {
        ok: false,
        failed:
          "The Knowledge vault is blocked; inspect the original Knowledge publication in this private vault before retrying. Do not resume an unidentified request or overwrite a conflict.",
      };
    }
    return {
      ok: false,
      failed: pending
        ? "Knowledge publication was not verified; inspect the original request before continuing"
        : "GBrain ingestion could not complete; inspect the checkpoint before continuing",
      ...(pending ? { requestId: pending.input.requestId } : {}),
    };
  }
}

module.exports = gbrainImport;

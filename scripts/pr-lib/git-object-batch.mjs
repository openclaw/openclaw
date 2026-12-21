export const objectBatchCount = 64;
export const objectBatchBytes = 8 * 1024 * 1024;

const oidPattern = /^[a-f0-9]{40}$/u;

function parseBatch(output, oids, expected) {
  const records = [];
  let offset = 0;
  for (const [index, oid] of oids.entries()) {
    const end = output.indexOf(10, offset);
    if (end < offset) {
      throw new Error("Incomplete Git object header.");
    }
    const header = output.toString("utf8", offset, end);
    offset = end + 1;
    if (!expected && header === `${oid} missing`) {
      records.push(null);
      continue;
    }
    const match = /^([a-f0-9]{40}) (blob|tree|commit|tag) (0|[1-9][0-9]*)$/u.exec(header);
    const size = Number(match?.[3]);
    if (match?.[1] !== oid || !Number.isSafeInteger(size)) {
      throw new Error("Invalid Git object header.");
    }
    const info = { oid, type: match[2], size };
    if (expected) {
      if (info.type !== "blob" || info.size !== expected[index].size) {
        throw new Error("Git blob metadata changed before content read.");
      }
      const contentEnd = offset + size;
      if (!Number.isSafeInteger(contentEnd) || output[contentEnd] !== 10) {
        throw new Error("Incomplete Git blob content.");
      }
      records.push(output.subarray(offset, contentEnd));
      offset = contentEnd + 1;
    } else {
      records.push(info);
    }
  }
  if (offset !== output.length) {
    throw new Error("Unexpected trailing Git object output.");
  }
  return records;
}

function requests(oids) {
  if (oids.length > objectBatchCount || oids.some((oid) => !oidPattern.test(oid))) {
    throw new Error("Invalid Git object batch.");
  }
  return oids.map((oid) => `${oid}\n`).join("");
}

export async function inspectGitObjects(run, oids) {
  if (!oids.length) {
    return new Map();
  }
  const output = await run(["cat-file", "--batch-check"], requests(oids), {
    maxBuffer: 64 * 1024,
  });
  const records = parseBatch(output, oids);
  return new Map(oids.map((oid, index) => [oid, records[index]]));
}

export async function readGitBlobs(run, objects) {
  if (
    objects.length > objectBatchCount ||
    (objects.length > 3 &&
      (objects.some(({ type }) => type !== "blob") ||
        objects.reduce((total, { size }) => total + size, 0) > objectBatchBytes))
  ) {
    throw new Error("Git contents exceed one bounded merge window.");
  }
  const result = [];
  let chunk = [];
  let bytes = 0;
  const flush = async () => {
    if (!chunk.length) {
      return;
    }
    const oids = chunk.map(({ oid }) => oid);
    const output = await run(["cat-file", "--batch"], requests(oids), {
      maxBuffer: Math.max(64 * 1024, bytes + objectBatchCount * 128),
    });
    result.push(...parseBatch(output, oids, chunk));
    chunk = [];
    bytes = 0;
  };
  for (const object of objects) {
    if (object.type !== "blob") {
      await flush();
      // Explicit blob mode can peel a replacement tag; batch contents cannot.
      // Keep Git's coercion and error contract without caching its target.
      result.push(await run(["cat-file", "blob", object.oid], "", { maxBuffer: Infinity }));
      continue;
    }
    if (
      chunk.length &&
      (chunk.length === objectBatchCount || bytes + object.size > objectBatchBytes)
    ) {
      await flush();
    }
    chunk.push(object);
    bytes += object.size;
    if (bytes >= objectBatchBytes) {
      await flush();
    }
  }
  await flush();
  return result;
}

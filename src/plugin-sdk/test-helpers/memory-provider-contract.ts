import assert from "node:assert/strict";
import type { MemoryPluginCapability } from "openclaw/plugin-sdk/memory-host-core";

type Runtime = NonNullable<MemoryPluginCapability["providerRuntime"]>;
type Handle = NonNullable<Awaited<ReturnType<Runtime["open"]>>["provider"]>;
type Reference = Awaited<ReturnType<Handle["search"]>>["hits"][number]["reference"];

export async function assertMemorySearchContract(
  provider: Pick<Handle, "search" | "capabilities">,
  fixture: { query: string; minScore: number; expected: readonly Reference[] },
) {
  const { query, minScore, expected } = fixture;
  const request = { query, minScore };
  const full = await provider.search({ ...request, maxResults: expected.length + 1 });
  assert.deepEqual(
    full.hits.map((hit) => hit.reference),
    expected,
  );

  let page = await provider.search({ ...request, maxResults: 1 });
  assert.deepEqual(
    page.hits.map((hit) => hit.reference),
    expected.slice(0, 1),
  );
  if (!provider.capabilities.pagination) {
    assert.equal(full.nextCursor, undefined, "provider returned a cursor without pagination");
    assert.equal(page.nextCursor, undefined, "provider returned a cursor without pagination");
    return;
  }
  for (const reference of expected.slice(1)) {
    assert.ok(page.nextCursor, "missing continuation for a qualifying record");
    page = await provider.search({ ...request, maxResults: 1, cursor: page.nextCursor });
    assert.deepEqual(
      page.hits.map((hit) => hit.reference),
      [reference],
    );
  }
  if (page.nextCursor) {
    page = await provider.search({ ...request, maxResults: 1, cursor: page.nextCursor });
    assert.deepEqual(page.hits, []);
    assert.equal(page.nextCursor, undefined);
  }
}

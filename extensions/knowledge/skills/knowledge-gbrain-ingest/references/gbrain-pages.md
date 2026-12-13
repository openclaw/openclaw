# GBrain pages

## Source identity and coverage

A brain is an explicitly selected MCP server. Its exact name and a unique
pair of admitted `list_pages` and `get_page` tools identify it for this run.
The importer lists pages across that server's sources, oldest change first,
and continues after the last timestamp and slug. The private checkpoint keeps
one initial start and one cursor per server. Existing standalone cursors are
reused; removing a server leaves its cursor and imported records intact.

Pages from different sources at the same cursor are checkpointed together.
A selected server with no usable tool pair, an invalid listing, or a listing
truncated inside a single tied key counts as unavailable; its cursor does not
advance past an incomplete group. A failed page read is saved as pending and
retried once per run until it succeeds. Paused or unavailable work is not
reported as complete. A failed publication or verification stops before updating the
checkpoint. A page missing from a listing is never treated as a deletion.

## Read and retain

A whole page is read with `include_content` and `content_only`. When GBrain
returns an outline instead, the importer reads Markdown windows. It follows
only the cursor from each response, not response-supplied tool arguments. It
requires contiguous byte ranges, one revision, and a matching SHA-256 digest.
The reader removes GBrain's transcript quote wrappers and retains the page
bytes as an original. It does not import deleted, quarantined, or unavailable
content or remove anything from Knowledge based on a source response.

Each retained source page keeps its existing `gbrain:<brain>/<source>/<slug>`
identity when the key fits Knowledge's limit and the brain name can be used
unambiguously. Longer or ambiguous keys use a deterministic `gbrain-sha256:`
identity for the exact brain, source, and slug. Source checks compare the
digest of the retained bytes, and each retained page cites its revision.
An unchanged page is not republished. An updated page is recorded against its
prior source receipt. A first-seen copy with the same source, slug, and bytes already verified in
another selected brain counts as a duplicate. A source with its own earlier
receipt records its own byte changes even if another brain already has them.

## Claims

GBrain atoms and events yield a claim attributed to the provider's extraction,
with the retained original as evidence. Receipt and manifest pages are kept
as source only. For other pages the model sees one numbered passage of the
retained original at a time. A long line can continue in the next passage
with the same line number. The model can return durable claims with line ranges,
or no claims if the passage has nothing worth saving. The publication is
verified before the pending passage advances. Claims link to an exact existing
subject when Knowledge can resolve one; otherwise the subject is left as a hint.

A claim's GBrain wiki links become links to already imported Knowledge source
records when available, or plain text with a GBrain citation. Links in the
original Markdown remain unchanged.

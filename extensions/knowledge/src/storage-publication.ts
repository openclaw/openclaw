import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  runSqliteImmediateTransactionSync,
  sqliteStringSet,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Check } from "typebox/value";
import { parseDocument, stringify } from "yaml";
import type { VaultAccess } from "./access.js";
import { annotationEvidence } from "./annotations.js";
import { ATTACHMENT_CHUNK_BYTES } from "./attachment-contract.js";
import { checkClaimReplacement, claimCorrectionWrite } from "./claim-correction-write.js";
import { EvidenceInspector, inspectEvidence, settledStamp } from "./evidence-files.js";
import { parseYaml } from "./files.js";
import { checkpointOriginal } from "./git-history.js";
import { GroupOriginals } from "./git-originals.js";
import { hashMatches } from "./hash-fence.js";
import { lifecycleRecord, lifecycleImpact, assertLifecycleTarget } from "./lifecycle.js";
import { RECORD_MAX_BYTES } from "./limits.js";
import { effectiveRecord, mergeRedirects, referenceIds } from "./merge.js";
import { Envelope, RecordAnnotations, type Evidence, type LoadedRecord } from "./model.js";
import {
  SavePage,
  ClaimInput,
  RelationshipInput,
  CorrectInput,
  ClaimUserExcerpt,
  type ClaimCorrectionWrite,
  type WriteInput,
  type WriteKind,
  type Receipt,
} from "./mutation-contract.js";
import { DEFAULT_HUB_PERCENTILE, pageBudgetRejection } from "./page-budget.js";
import { PublicationFiles, type FileChange } from "./publication-files.js";
import { claimPublication, publicationReceipt } from "./publication-receipt.js";
import { recordPath } from "./record-path.js";
import { applyClaimOccurrence } from "./remember.js";
import { withdrawnIds, eligible } from "./retrieval.js";
import {
  encodeRecordEvidence,
  readSourceDescriptor,
  recordSourceDependencies,
} from "./source-records.js";
import { StorageJournal } from "./storage-journal.js";
import type { StorageTables } from "./storage-tables.js";
import { canonical, scopeKey, PageBudgetError, type Plan, type Prepared } from "./storage-types.js";
import type { SampleVault } from "./vault.js";
import { digest } from "./vault.js";
export class StoragePublication extends StorageJournal {
  save(input: SavePage, access: VaultAccess, actor: string) {
    return this.publish(input, "page", access, actor);
  }
  createClaim(input: ClaimInput, access: VaultAccess, actor: string) {
    return this.publish(input, "claim", access, actor);
  }
  createRelationship(input: RelationshipInput, access: VaultAccess, actor: string) {
    return this.publish(input, "relationship", access, actor);
  }
  protected async publish(
    input: WriteInput | ClaimCorrectionWrite,
    kind: WriteKind,
    access: VaultAccess,
    actor: string,
    correction?: CorrectInput,
    authoredExcerpt?: string,
  ): Promise<Receipt> {
    const schema = kind === "page" ? SavePage : kind === "claim" ? ClaimInput : RelationshipInput;
    if (!correction && !Check(schema, input)) {
      throw new Error("Invalid structured write input.");
    }
    // SAFETY: only a schema-validated page save accepts edit fences or inline source text.
    const page = kind === "page" ? (input as SavePage) : undefined;
    access.assertCurrent();
    if (input.expectedVaultId && input.expectedVaultId !== this.config.vaultId) {
      throw new Error(
        "Connected vault changed; this draft belongs to a different vault. No publication was accepted.",
      );
    }
    if (!this.config.writesEnabled) {
      throw new Error("Knowledge writes are disabled.");
    }
    if (
      page &&
      (Boolean(page.id) !== Boolean(page.expectedHash && page.expectedRevision) ||
        (!page.id && (page.expectedHash || page.expectedRevision)))
    ) {
      throw new Error(
        "Create must omit id, expectedRevision and expectedHash; the server assigns the record ID. Edit requires all three from knowledge_record. expectedVaultId and expectedOntologyFingerprint are allowed on both. No publication accepted.",
      );
    }
    const scope = scopeKey(access.scope),
      intent = digest(
        canonical(
          correction
            ? { operation: "correct", input: correction }
            : kind === "page"
              ? input
              : { operation: kind, input },
        ),
      );
    const prior = this.store.withDatabase((db) => this.row(db, scope, input.requestId));
    if (prior) {
      this.checkReplay(prior, intent);
      return this.resume(access, input.requestId);
    }
    let draft = input;
    if ("userExcerpt" in input) {
      if (!Check(ClaimUserExcerpt, authoredExcerpt)) {
        throw new Error(
          "Nothing was corrected. Copy up to 500 characters directly from the current user's message. Keep the exact first letter, including lowercase mid-sentence. Retry the same verified target. If you cannot verify it, ask. Do not save a second claim.",
        );
      }
      draft = { ...input, userExcerpt: authoredExcerpt };
    }
    this.assertReadable();
    let sourceAttachment: import("./model.js").Evidence | undefined;
    if (page?.source && Buffer.byteLength(page.source.text) > 65536) {
      const bytes = Buffer.from(page.source.text);
      for (let offset = 0; offset < bytes.length; offset += ATTACHMENT_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES);
        const receipt = await this.attach(
          {
            requestId: input.requestId,
            filename: "source.txt",
            mediaType: "text/plain",
            attribution: page.source.attribution,
            offset,
            data: chunk.toString("base64"),
            final: offset + chunk.length === bytes.length,
          },
          access,
        );
        sourceAttachment = receipt.evidence;
      }
    }
    const prepared = await this.real.run(access, (vault) =>
      this.prepare(vault, draft, kind, access, actor, correction, sourceAttachment),
    );
    return this.accept(input.requestId, intent, prepared, access, actor);
  }
  protected async prepare(
    vault: SampleVault,
    draft: WriteInput | ClaimCorrectionWrite,
    kind: WriteKind,
    access: VaultAccess,
    actor: string,
    correction?: CorrectInput,
    sourceAttachment?: import("./model.js").Evidence,
    batch?: {
      id: string;
      data: Prepared["data"];
      snapshot: string;
      occupied?: (path: string) => boolean;
    },
    bodyEditReason?: string,
  ): Promise<Prepared> {
    const scope = scopeKey(access.scope);
    const snapshot = batch?.snapshot ?? new PublicationFiles(this.config.root).snapshot(scope);
    const data = batch?.data ?? (await vault.scan());
    if (
      draft.expectedOntologyFingerprint &&
      draft.expectedOntologyFingerprint !== data.ontology?.fingerprint
    ) {
      throw new Error(
        "Ontology changed; inspect the current definitions before submitting a new request.",
      );
    }
    const corrected = correction
      ? assertLifecycleTarget(data.records, correction, true)
      : undefined;
    if (corrected && corrected.kind !== kind) {
      throw new Error("A correction must preserve record kind.");
    }
    const redirects = mergeRedirects(data.records);
    const priorClaim = corrected && effectiveRecord(corrected, redirects);
    const claimChange = "kind" in draft && draft.kind === "claim" ? draft : undefined;
    const resolved =
      priorClaim && claimChange
        ? claimCorrectionWrite(priorClaim, claimChange, path.join(this.config.root, scope))
        : draft;
    // SAFETY: Full writes pass their schema. Compact corrections expand only after fencing a claim of the same kind.
    const input = resolved as SavePage & ClaimInput & RelationshipInput;
    const allowed = batch
      ? []
      : this.store.withDatabase((db) =>
          eligible(data, withdrawnIds(db, this.retrievalBinding(access)), false),
        );
    const references = [
      ...(input.dependencies ?? []),
      ...(input.entities ?? []),
      ...[input.from, input.to, input.owner].filter((id): id is string => Boolean(id)),
    ];
    const affected = corrected
      ? new Set([
          corrected.id,
          ...lifecycleImpact(data.records, corrected.id).items.map((r) => r.id),
        ])
      : undefined;
    if (affected && references.some((id) => affected.has(id))) {
      throw new Error("Replacement cannot depend on its superseded original.");
    }
    const stale = [...references, ...(input.source_page ? [input.source_page] : [])].find((id) =>
      redirects.has(id),
    );
    if (stale) {
      throw new Error(
        `Reference ${stale} is a page that was merged into ${redirects.get(stale)}. Reference ${redirects.get(stale)} instead. No publication accepted.`,
      );
    }
    if (!batch && references.some((id) => !allowed.some((r) => r.id === id))) {
      throw new Error("Reference unavailable or inactive in this scope.");
    }
    if (
      !batch &&
      [
        ...(input.entities ?? []),
        ...[input.from, input.to, input.owner].filter((id): id is string => Boolean(id)),
      ].some((id) => !allowed.some((r) => r.id === id && r.kind === "page"))
    ) {
      throw new Error("Entity, owner and endpoint references must be pages.");
    }
    const matches = input.id ? data.records.filter((r) => r.id === input.id) : [];
    const previous = input.id && matches.length === 1 ? matches[0] : undefined;
    if (previous?.lifecycle === "merged") {
      throw new Error(
        `${previous.title} was merged into ${previous.metadata.merged_into}. Edit that page instead. No files were changed.`,
      );
    }
    if (
      input.id &&
      (!previous ||
        previous.lifecycle !== "active" ||
        !previous.valid ||
        previous.kind !== "page" ||
        !hashMatches(previous.hash, input.expectedHash!) ||
        previous.revision !== input.expectedRevision)
    ) {
      throw new Error(
        "Edit conflict: record changed, disappeared, is ambiguous, or is invalid. No files were changed by this request, and this draft was not saved. Retain your proposed text, reread the current record, and reconcile before creating a new request.",
      );
    }
    const type =
      kind === "claim"
        ? input.claim_kind
        : kind === "relationship"
          ? input.label
          : (input.type ?? previous?.type);
    const definition = data.ontology?.definitions.find(
      (d) => d.definition.name === type && d.definition.kind === kind,
    )?.definition;
    if (kind !== "claim" && !definition) {
      if (kind === "page" && type === "decision") {
        throw new Error('Save decisions as claims with knowledge_remember using kind="decision".');
      }
      throw new Error("Choose a valid type from the current ontology.");
    }
    if (previous && type !== previous.type) {
      throw new Error("Type changes are not supported by this page editor.");
    }
    const now = new Date().toISOString(),
      id = previous?.id ?? batch?.id ?? randomUUID();
    const relative =
      previous?.path ??
      recordPath(
        kind === "claim"
          ? (corrected?.path.slice(0, corrected.path.lastIndexOf("/") + 1) ?? "claims/")
          : definition!.directory,
        input.title,
        id,
        (candidate) =>
          Boolean(batch?.occupied?.(candidate)) ||
          existsSync(path.join(this.config.root, scope, candidate)),
      );
    const revision = (previous?.revision ?? 0) + 1;
    const metadata: Envelope = previous
      ? { ...previous.metadata, title: input.title, revision, updated_at: now }
      : {
          format: "knowledge-record-v1",
          id,
          revision,
          kind,
          title: input.title,
          scope: access.scope,
          ...(kind === "page" ? { type, fields: {} } : {}),
          recorded_at: now,
          updated_at: now,
          lifecycle: "active",
        };
    if (corrected && correction) {
      metadata.supersedes = corrected.id;
      metadata.lifecycle_change = {
        reason: correction.reason,
        at: now,
        actor,
        request_id: correction.requestId,
      };
    }
    // SAFETY: record metadata is parsed frontmatter, a plain object keyed by field name.
    delete (metadata as Record<string, unknown>).acceptance;
    const portable = [
      ...Object.keys(RecordAnnotations.properties),
      "aliases",
      "tags",
      "dependencies",
      ...(kind === "page"
        ? []
        : ["attribution", "evidence", "valid_from", "valid_until", "expires_at"]),
      ...(kind === "claim"
        ? ["claim_kind", "assertion_origin", "entities", "subject_hint", "owner", "due_at"]
        : kind === "relationship"
          ? ["from", "to", "label"]
          : []),
    ];
    for (const key of portable) {
      // SAFETY: validated inputs and frontmatter metadata are plain objects keyed by field name.
      if ((input as Record<string, unknown>)[key] !== undefined) {
        // SAFETY: validated inputs and frontmatter metadata are plain objects keyed by field name.
        (metadata as Record<string, unknown>)[key] = (input as Record<string, unknown>)[key];
      }
    }
    if (kind !== "page" && !input.attribution.trim()) {
      throw new Error("Attribution must not be blank.");
    }
    if (input.fields !== undefined) {
      metadata.fields = input.fields;
    }
    if (input.attachments?.length) {
      metadata.evidence = [...(metadata.evidence ?? [])];
      for (const attachment of input.attachments) {
        inspectEvidence(path.join(this.config.root, scope), attachment);
        if (!metadata.evidence.some((e) => canonical(e) === canonical(attachment))) {
          metadata.evidence.push(attachment);
        }
      }
    }
    const artifacts: Record<string, string> = {};
    if (sourceAttachment) {
      metadata.evidence = [...(metadata.evidence ?? []), sourceAttachment];
      metadata.attribution = input.source!.attribution;
    }
    if (input.source && !sourceAttachment) {
      const artifact = `artifacts/${input.requestId}.txt`;
      artifacts[artifact] = input.source.text;
      metadata.evidence = [
        ...(metadata.evidence ?? []),
        {
          path: artifact,
          sha256: digest(input.source.text),
          attribution: input.source.attribution,
          start_line: 1,
          end_line: input.source.text.split(/\r?\n/).length,
        },
      ];
      metadata.attribution = input.source.attribution;
    }
    const extra = annotationEvidence(metadata);
    if (extra.length) {
      metadata.evidence = [
        ...new Map([...(metadata.evidence ?? []), ...extra].map((e) => [canonical(e), e])).values(),
      ];
    }
    if (kind === "claim") {
      applyClaimOccurrence(metadata, input, path.join(this.config.root, scope), priorClaim);
      if (priorClaim && claimChange) {
        checkClaimReplacement(priorClaim.metadata, metadata, claimChange);
      }
    }
    let yaml: string;
    if (previous) {
      const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(previous.raw)!;
      const doc = parseDocument(match[1]!);
      doc.delete("acceptance");
      for (const key of [
        "title",
        "revision",
        "updated_at",
        // SAFETY: validated inputs are plain objects keyed by field name.
        ...portable.filter((field) => (input as Record<string, unknown>)[field] !== undefined),
        ...(input.fields !== undefined ? ["fields"] : []),
        ...(input.source
          ? ["evidence", "attribution"]
          : input.attachments?.length || extra.length
            ? ["evidence"]
            : []),
      ]) {
        doc.set(
          key,
          // SAFETY: record metadata is parsed frontmatter, a plain object keyed by field name.
          doc.createNode((metadata as Record<string, unknown>)[key], {
            aliasDuplicateObjects: false,
          }),
        );
      }
      if (bodyEditReason !== undefined) {
        doc.set("body_change", { reason: bodyEditReason, request_id: input.requestId, at: now });
      }
      yaml = doc.toString();
    } else {
      yaml = stringify(metadata, { aliasDuplicateObjects: false });
    }
    const raw = `---\n${yaml}---\n${input.body}`;
    parseYaml(yaml);
    if (!Check(Envelope, metadata)) {
      throw new Error("Record has invalid metadata.");
    }
    let record: LoadedRecord = {
      id,
      title: input.title,
      kind,
      type: type!,
      path: relative,
      revision,
      lifecycle: metadata.lifecycle,
      metadata,
      raw,
      body: input.body,
      hash: digest(raw),
      valid: true,
    };
    const encoded = encodeRecordEvidence(
      record,
      (p) => readSourceDescriptor(path.join(this.config.root, scope), p),
      kind === "claim" && priorClaim ? { retainInlineFrom: priorClaim.metadata } : "compact",
    );
    record = encoded.record;
    Object.assign(artifacts, encoded.descriptors);
    if (Buffer.byteLength(record.raw) > RECORD_MAX_BYTES) {
      throw new Error("Record exceeds limits.");
    }
    if (!batch) {
      const preview = await vault.scan({ record, artifacts });
      if (!record.valid) {
        throw new Error(
          "Record validation failed: " +
            preview.issues
              .filter((i) => i.path === relative)
              .map((i) => i.code)
              .join(", "),
        );
      }
    }
    let shared: LoadedRecord | undefined;
    if (
      corrected &&
      claimChange &&
      "userExcerpt" in claimChange &&
      claimChange.body !== undefined
    ) {
      const assertion = (item: LoadedRecord) => {
        const fields = new Map<string, unknown>(Object.entries(item.metadata));
        return canonical([
          item.body,
          Object.keys(ClaimInput.properties).map((key) => {
            const value =
              key === "evidence"
                ? (item.metadata.evidence ?? []).map(
                    ({ sha256, start_line, end_line, attribution, quote }) => ({
                      sha256,
                      start_line,
                      end_line,
                      attribution,
                      quote,
                    }),
                  )
                : fields.get(key);
            return [key, Array.isArray(value) ? value.map(canonical).toSorted() : value];
          }),
        ]);
      };
      const expected = assertion(record);
      shared = allowed.find(
        (item) => item.kind === "claim" && item.id !== corrected.id && assertion(item) === expected,
      );
    }
    const additional =
      corrected && correction
        ? [
            {
              before: corrected,
              after: lifecycleRecord(corrected, "superseded", correction, actor, shared?.id ?? id),
            },
          ]
        : undefined;
    return {
      record: shared ?? record,
      artifacts: shared ? {} : artifacts,
      requiredDescriptors: shared
        ? encodeRecordEvidence(
            shared,
            (p) => readSourceDescriptor(path.join(this.config.root, scope), p),
            { retainInlineFrom: shared.metadata },
          ).requiredDescriptors
        : encoded.requiredDescriptors,
      previous: shared ?? previous,
      data,
      snapshot,
      additional,
      lifecycle: correction,
    };
  }
  protected accept(
    requestId: string,
    intent: string,
    prepared: Prepared,
    access: VaultAccess,
    actor: string,
  ): Receipt {
    const scope = scopeKey(access.scope);
    this.hook("before-accept");
    access.assertCurrent();
    const rejection = pageBudgetRejection({
      changes: [
        { before: prepared.previous, after: prepared.record },
        ...(prepared.additional ?? []),
      ],
      records: prepared.data.records,
      current: () =>
        this.store.withDatabase((db) =>
          eligible(prepared.data, withdrawnIds(db, this.retrievalBinding(access)), false),
        ),
      hubPercentile: this.config.hubPercentile ?? DEFAULT_HUB_PERCENTILE,
    });
    if (rejection) {
      const target = prepared.previous;
      throw new PageBudgetError({
        requestId,
        state: "rejected",
        id: target?.id ?? "",
        path: target?.path ?? "",
        revision: target?.revision ?? 0,
        hash: target?.hash ?? "",
        at: new Date().toISOString(),
        message: rejection.message,
        indexed: false,
        ...(prepared.data.ontology
          ? { ontologyFingerprint: prepared.data.ontology.fingerprint }
          : {}),
        budget: rejection.budget,
      });
    }
    this.store.withDatabase((db) => {
      const rival = this.row(db, scope, requestId);
      if (rival) {
        this.checkReplay(rival, intent);
        if (prepared.claims) {
          throw new Error("Claims changed during validation; retry the publication.");
        }
        return;
      }
      this.assertNoPendingPublication(db);
      const files = new PublicationFiles(this.config.root),
        before = this.identity(db, files);
      if (files.snapshot(scope) !== prepared.snapshot) {
        throw new Error("Edit conflict: vault changed during validation.");
      }
      for (const [p, raw] of Object.entries(prepared.requiredDescriptors ?? {})) {
        if (readSourceDescriptor(path.join(this.config.root, scope), p) !== raw) {
          throw new Error("Source descriptor changed during validation.");
        }
      }
      // SAFETY: the snapshot is the JSON [path, stamp] list PublicationFiles serialized.
      const stamps = new Map(JSON.parse(prepared.snapshot) as [string, string][]);
      for (const r of prepared.data.records) {
        const stamp = stamps.get(`${scope}/${r.path}`);
        if ((!stamp || !settledStamp(stamp)) && files.hash(`${scope}/${r.path}`) !== r.hash) {
          throw new Error("Edit conflict: vault changed during validation.");
        }
      }
      for (const source of prepared.data.sources.filter((s) => !s.path.startsWith("bundled:"))) {
        if (files.read(`${scope}/${source.path}`) !== source.raw) {
          throw new Error("Ontology changed during validation.");
        }
      }
      const originals = prepared.claims ? new GroupOriginals(scope) : undefined;
      const cited = new EvidenceInspector(path.join(this.config.root, scope));
      const retainedPaths: Record<string, string> = {};
      const inspectOriginal = (evidence: Evidence) => {
        const { size } = cited.inspect(evidence);
        if (originals) {
          originals.collect(evidence, size, cited);
        } else if (evidence.path.startsWith("artifacts/") && checkpointOriginal(evidence, size)) {
          retainedPaths[evidence.path] = evidence.sha256;
        }
      };
      const records =
        prepared.annotation ||
        prepared.metadataOnly ||
        (prepared.lifecycle && !("replacement" in prepared.lifecycle))
          ? []
          : [prepared.record];
      if (prepared.batch || prepared.claims) {
        records.push(...(prepared.additional ?? []).map(({ after }) => after));
      }
      for (const record of records) {
        for (const evidence of record.metadata.evidence ?? []) {
          if (!(evidence.path in prepared.artifacts)) {
            inspectOriginal(evidence);
          }
        }
      }
      for (const evidence of prepared.annotationEvidence ?? []) {
        inspectOriginal(evidence);
      }
      const paths = Object.keys(retainedPaths);
      if (paths.length) {
        const tracked = executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<StorageTables>(db)
            .selectFrom("git_files")
            .select(["path", "hash"])
            .where("scope", "=", scope)
            .where("path", "in", sqliteStringSet(paths.map((p) => `${scope}/${p}`))),
        );
        for (const file of tracked.rows) {
          const relative = file.path.slice(scope.length + 1);
          if (file.hash === retainedPaths[relative]) {
            delete retainedPaths[relative];
          }
        }
      }
      const references = prepared.batch
        ? []
        : records.flatMap((record) => referenceIds(record.metadata));
      if (references.length || prepared.annotationReferences?.length) {
        const active = new Map(
          eligible(prepared.data, withdrawnIds(db, this.retrievalBinding(access)), false).map(
            (record) => [record.id, record.kind],
          ),
        );
        if (
          references.some((id) => !active.has(id)) ||
          prepared.annotationReferences?.some((id) => active.get(id) !== "page")
        ) {
          throw new Error("Reference unavailable or inactive in this scope.");
        }
      }
      const descriptors: Record<string, string> = {};
      const changed = [prepared.record, ...(prepared.additional ?? []).map((c) => c.after)];
      const memberFiles: string[][] = [];
      for (const record of changed) {
        const sources = recordSourceDependencies(
          record,
          (p) =>
            prepared.artifacts[p] ?? readSourceDescriptor(path.join(this.config.root, scope), p),
        );
        Object.assign(descriptors, sources);
        if (prepared.claims) {
          memberFiles.push([record.path, ...Object.keys(sources)]);
        }
      }
      const after = { ...before, generation: before.generation + 1, publicationId: randomUUID() };
      const changes: FileChange[] = [];
      const add = (target: string, old: string | null, raw: string) => {
        const n = changes.length;
        changes.push({
          path: target,
          before: old,
          after: raw,
          backup: `${scope}/.knowledge-history/${requestId}/${n}.before`,
          stage: `${scope}/.knowledge-history/${requestId}/${n}.stage`,
        });
      };
      for (const [p, raw] of Object.entries(prepared.artifacts)) {
        if (p.startsWith("artifacts/sources/")) {
          const existing = files.read(`${scope}/${p}`);
          if (existing !== null) {
            if (existing !== raw) {
              throw new Error("Immutable source descriptor changed.");
            }
            continue;
          }
        }
        add(`${scope}/${p}`, null, raw);
      }
      add(`${scope}/${prepared.record.path}`, prepared.previous?.raw ?? null, prepared.record.raw);
      for (const change of prepared.additional ?? []) {
        add(`${scope}/${change.after.path}`, change.before?.raw ?? null, change.after.raw);
      }
      add("vault.json", files.read("vault.json"), JSON.stringify(after) + "\n");
      for (const change of changes) {
        if (files.read(change.path) !== change.before) {
          throw new Error("Edit conflict: destination changed or already exists.");
        }
      }
      const receipt = publicationReceipt(requestId, prepared, changed);
      const plan: Plan = {
        memoryImportRows: prepared.memoryImportRows,
        originals:
          originals?.paths ?? (Object.keys(retainedPaths).length ? retainedPaths : undefined),
        descriptors,
        activity: access.activity,
        rootIdentity: files.identity(),
        before,
        after,
        changes,
        actor,
        agentId: actor === "agent" ? access.agentId : undefined,
        scope,
        source: prepared.batch?.source,
        conversationWindow: prepared.batch?.conversationWindow,
        rememberPlan: prepared.batch?.rememberPlan,
        record: prepared.record,
        records: changed,
        ...(prepared.supersede?.operation === "unsupersede"
          ? { restored: changed.map((r) => r.id) }
          : {}),
      };
      if (prepared.claims) {
        files.checkBulkInstall(scope, changes);
      }
      const bulk = prepared.claims && claimPublication(plan, receipt, prepared.claims, memberFiles);
      const storedPlan = bulk?.plan ?? JSON.stringify(plan);
      const members = bulk?.members;
      this.hook("before-accept-commit");
      access.assertCurrent();
      runSqliteImmediateTransactionSync(
        db,
        () => {
          const current = this.row(db, scope, requestId);
          if (current) {
            this.checkReplay(current, intent);
            if (prepared.claims) {
              throw new Error("Claims changed during validation; retry the publication.");
            }
            return;
          }
          this.assertNoPendingPublication(db);
          this.assertCheckpoint(db, before);
          if (members) {
            const prior = db.prepare("SELECT 1 FROM mutations WHERE scope=? AND request=?");
            if (members.some((c) => prior.get(scope, c.request))) {
              throw new Error("Claims changed during validation; retry the publication.");
            }
          }
          if (prepared.batch?.source) {
            const prior = this.sourceRow(db, scope, prepared.batch.source);
            if (prior?.request !== prepared.batch.expectedPreviousRequestId) {
              throw new Error("Source changed during validation; no batch accepted.");
            }
          }
          const insert = db.prepare("INSERT INTO mutations VALUES (?,?,?,?,?,?)");
          originals?.retain(db, scope, this.publicationToken(scope, requestId));
          if (members) {
            const bind = db.prepare("INSERT INTO claim_publications_v1 VALUES(?,?,?,?,?)");
            for (const [i, member] of members.entries()) {
              bind.run(scope, member.request, requestId, i, i === 0 ? storedPlan : null);
              insert.run(scope, member.request, member.intent, "bulk", member.plan, member.receipt);
            }
          } else {
            insert.run(scope, requestId, intent, "accepted", storedPlan, JSON.stringify(receipt));
          }
        },
        { operationLabel: "knowledge.accept" },
      );
    });
    this.hook("after-accept");
    return this.resume(access, requestId);
  }
}

#!/usr/bin/env bash
# Host-only snapshot preparation/publication shared by upgrade harnesses.
prepare_diagnostics_capture() {
  # A previous attempt must never be published as this container's evidence.
  if [ -L "$ARTIFACT_DIR" ] || [ -L "$ARTIFACT_DIR/diagnostics" ] || [ -L "$ARTIFACT_DIR/missing-load-path" ] ||
    ! rm -f "$ARTIFACT_DIR/diagnostics/raw.json" "$ARTIFACT_DIR/diagnostics/post-core.json" "$ARTIFACT_DIR/summary.json" \
      "$ARTIFACT_DIR"/formerly-bundled-doctor-*.{out,err,log} \
      "$ARTIFACT_DIR/update.json" "$ARTIFACT_DIR/repair.json" "$ARTIFACT_DIR/recovery-update.json" \
      "$ARTIFACT_DIR"/{update,recovery-update}.json.{serving-before,trial,trial.after,status,settled,probe,probe.err} \
      "$ARTIFACT_DIR"/pending-activation{.json,-launcher.log} \
      "$ARTIFACT_DIR"/update-noop.{json,err} \
      "$ARTIFACT_DIR"/doctor-lint.{json,err} \
      "$ARTIFACT_DIR/candidate-cohort.json" \
      "$ARTIFACT_DIR"/deferred-schema-private.json{,.after} \
      "$ARTIFACT_DIR"/deferred-schema-doctor-private.{json,err} "$ARTIFACT_DIR/deferred-schema-doctor.json" \
      "$ARTIFACT_DIR"/native-assignment-{eligibility,baseline,first-hop,proof,ready,phase}.json \
      "$ARTIFACT_DIR"/native-assignment-inventory-{after-first-hop,before-recovery,after-recovery,live-final}.json \
      "$ARTIFACT_DIR/native-assignment-messages.jsonl" "$ARTIFACT_DIR/native-assignment-server.log" \
      "$ARTIFACT_DIR"/native-recover{,-wait}.{out,err} \
      "$ARTIFACT_DIR/backup-rollback.json" \
      "$ARTIFACT_DIR"/backup-rollback-{create,restore}.json \
      "$ARTIFACT_DIR"/backup-rollback-{create,restore}.json.err \
      "$ARTIFACT_DIR/legacy-operator-restored-index.json" \
      "$ARTIFACT_DIR/legacy-operator-pending-delivery.json" \
      "$ARTIFACT_DIR/legacy-operator-pending-delivery-before-start.json" \
      "$ARTIFACT_DIR"/restored-index-{post-update,candidate-import,rollback}.json \
      "$ARTIFACT_DIR"/legacy-operator-baseline-turn.{out,err} \
      "$ARTIFACT_DIR"/legacy-operator-candidate-turn.{out,err} \
      "$ARTIFACT_DIR"/legacy-operator-{add,run}-survivor-{default,ops}-owner.{out,err} \
      "$ARTIFACT_DIR"/legacy-operator-{post-update,candidate}-transcript-{0,1}{,-earlier}.{out,err} \
      "$ARTIFACT_DIR/missing-load-path/baseline-gateway.log" \
      "$ARTIFACT_DIR/missing-load-path/baseline-gateway-convergence-refusal.log" \
      "$ARTIFACT_DIR/sibling-registrations.jsonl" "$ARTIFACT_DIR/sibling-source.json" "$ARTIFACT_DIR/sibling-update-imports.json" \
      "$ARTIFACT_DIR/sibling-refusal.armed" "$ARTIFACT_DIR/sibling-refusal-preload.mjs" \
      "$ARTIFACT_DIR"/sibling-refusal-{update,status}.{json,err} \
      "$ARTIFACT_DIR"/sibling-refusal-{baseline,worker,child,cleanup}.json \
      "$ARTIFACT_DIR/sibling-refusal-registrations.jsonl" \
      "$ARTIFACT_DIR"/diagnostics/doctor-*.json; then
    echo "Upgrade survivor diagnostics missing: private capture setup failed." >&2
    return 0
  fi
  diagnostics_ready=1
}
publish_diagnostics() {
  # This directory is host-owned and is never mounted into the candidate.
  local log_root="${OPENCLAW_DOCKER_ALL_LOG_DIR:-$ROOT_DIR/.artifacts/docker-tests}"
  local diagnostic_dir
  local private_root
  private_root="$(cd "$ARTIFACT_DIR" && pwd)" || return
  mkdir -p "$log_root" || return
  log_root="$(cd "$log_root" && pwd)" || return
  diagnostic_dir="$(mktemp -d "$log_root/upgrade-survivor-$LANE_ARTIFACT_SUFFIX.XXXXXX")" || return
  (cd "$HARNESS_ROOT_DIR" && node --import "$HARNESS_ROOT_DIR/scripts/tsx.mjs" \
    "$HARNESS_ROOT_DIR/scripts/upgrade-survivor-diagnostics.mjs" \
    publish "$private_root" "$diagnostic_dir" "${1:-failed}")
}

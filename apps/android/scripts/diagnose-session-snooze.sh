#!/usr/bin/env bash
set -euo pipefail
export GIT_NO_LAZY_FETCH=1

driver="$(cd "$(dirname "$0")/../../.." && pwd)"
inputs="$RUNNER_TEMP/android-snooze-inputs"
evidence="$RUNNER_TEMP/android-snooze-evidence"
apk_dir=apps/android/app/build/outputs/apk/play/debug
mkdir -p "$inputs" "$evidence"
test "$(git -C "$driver" rev-parse HEAD)" = "$CAPTURE_SOURCE"
test "$(git rev-parse HEAD)" = "$BEFORE_BASE"

stage_driver() {
  local checkout="$inputs/checkout" file
  git -C "$driver" ls-tree -rz --name-only "$CAPTURE_SOURCE" -- \
    scripts/android-screenshots.sh apps/android/scripts/capture-session-snooze.mjs \
    apps/android/scripts/vendor/snooze-xml > "$inputs/capture-files"
  # git archive can request unrelated blobs from a sparse promisor clone.
  # Verify each materialized file against the tree before the APK build starts.
  while IFS= read -r -d '' file; do
    test -f "$driver/$file" && test ! -L "$driver/$file"
    mkdir -p "$checkout/$(dirname "$file")"
    cp "$driver/$file" "$checkout/$file"
    test "$(git hash-object --no-filters "$checkout/$file")" = "$(git -C "$driver" rev-parse "$CAPTURE_SOURCE:$file")"
  done < "$inputs/capture-files"
  bash -n "$checkout/scripts/android-screenshots.sh"
  node "$checkout/apps/android/scripts/capture-session-snooze.mjs" --check
}

after_apk() {
  local api="repos/$GITHUB_REPOSITORY"
  local artifact run_id producer recipe digest app_tree apk_path apk_hash manifest prefix output
  artifact="$(gh api "$api/actions/artifacts/$ARTIFACT_ID")"
  jq -e '.expired == false' <<<"$artifact" >/dev/null
  recipe="$(jq -r .name <<<"$artifact")"
  [[ "$recipe" =~ ^android-access-native-4096-([0-9a-f]{40})-([0-9]+)$ ]]
  producer="${BASH_REMATCH[1]}"
  local attempt="${BASH_REMATCH[2]}"
  run_id="$(jq -er '.workflow_run.id' <<<"$artifact")"
  local run source_head
  run="$(gh api "$api/actions/runs/$run_id")"
  jq -e --arg repo "$GITHUB_REPOSITORY" --arg attempt "$attempt" '
    .path == ".github/workflows/ci.yml" and .conclusion == "success" and
    .head_repository.full_name == $repo and (.run_attempt | tostring) == $attempt
  ' <<<"$run" >/dev/null
  source_head="$(jq -er .head_sha <<<"$run")"
  if [[ "$producer" != "$source_head" ]]; then
    gh api "$api/git/commits/$producer" | jq -e --arg head "$source_head" 'any(.parents[]; .sha == $head)' >/dev/null
  fi
  app_tree="$(gh api "$api/contents/apps/android?ref=$producer" --jq '.[] | select(.name == "app" and .type == "dir") | .sha')"
  test "$app_tree" = "$(git -C "$driver" rev-parse HEAD:apps/android/app)"

  digest="$(jq -er '.digest | select(test("^sha256:[a-f0-9]{64}$"))' <<<"$artifact")"
  gh api "$api/actions/artifacts/$ARTIFACT_ID/zip" > "$inputs/after.zip"
  printf '%s  %s\n' "${digest#sha256:}" "$inputs/after.zip" | sha256sum --check --status
  manifest="$(unzip -Z1 "$inputs/after.zip" | grep -E '(^|/)APK\.sha256$')"
  [[ "$manifest" =~ ^([a-zA-Z0-9._-]+/)*APK\.sha256$ ]]
  prefix="${manifest%APK.sha256}"
  output="$(unzip -p "$inputs/after.zip" "${prefix}$apk_dir/output-metadata.json" | jq -er '
    select(.applicationId == "ai.openclaw.app.debug" and .variantName == "playDebug" and (.elements | length) == 1)
    | .elements[0].outputFile
  ')"
  [[ "$output" =~ ^[a-zA-Z0-9._-]+-play-debug\.apk$ ]]
  apk_path="$apk_dir/$output"
  apk_hash="$(unzip -p "$inputs/after.zip" "$manifest" | awk -v file="$apk_path" '$2 == file {print $1}')"
  [[ "$apk_hash" =~ ^[0-9a-f]{64}$ ]]
  unzip -p "$inputs/after.zip" "$prefix$apk_path" > "$inputs/after.apk"
  printf '%s  %s\n' "$apk_hash" "$inputs/after.apk" | sha256sum --check --status
  {
    printf 'workflow_run=%s\nartifact_id=%s\narchive_digest=%s\n' "$run_id" "$ARTIFACT_ID" "$digest"
    printf 'ci_source=%s\napp_tree=%s\napk_sha256=%s\n' "$producer" "$app_tree" "$apk_hash"
  } > "$evidence/after-apk.txt"
  rm "$inputs/after.zip"
}

before_apk() {
  local fixture_dir=apps/android/app/src/main/java/ai/openclaw/app
  local file blob
  for file in AndroidScreenshotFixture.kt AndroidScreenshotMode.kt; do
    case "$file" in
      AndroidScreenshotFixture.kt) blob=1b6acf6e23d199d368b916295c5675dd3f5eef57 ;;
      AndroidScreenshotMode.kt) blob=99e6608036ab3a40caf557e7fd2afb047aa47ffe ;;
    esac
    curl --fail --silent --show-error --location \
      "https://raw.githubusercontent.com/$GITHUB_REPOSITORY/$FIXTURE_SOURCE/$fixture_dir/$file" > "$fixture_dir/$file"
    test "$(git hash-object "$fixture_dir/$file")" = "$blob"
  done
  diff -u <(printf '%s\n' "$fixture_dir/AndroidScreenshotFixture.kt" "$fixture_dir/AndroidScreenshotMode.kt") <(git diff --name-only)
  pnpm install --frozen-lockfile --prefer-offline --optional --filter '@openclaw/mermaid-renderer...' --config.ignore-scripts=false
  bash "$driver/.github/actions/setup-android-toolchain/install-packages.sh" 'build-tools;36.0.0'
  (cd apps/android && ./gradlew --no-daemon :app:assemblePlayDebug)
  local apks=("$apk_dir"/*-play-debug.apk)
  test "${#apks[@]}" -eq 1
  cp "${apks[0]}" "$inputs/before.apk"
  {
    printf 'base=%s\nfixture_source=%s\n' "$BEFORE_BASE" "$FIXTURE_SOURCE"
    sha256sum "$fixture_dir/AndroidScreenshotFixture.kt" "$fixture_dir/AndroidScreenshotMode.kt"
    sha256sum "$inputs/before.apk" | awk '{print "apk_sha256=" $1}'
  } > "$evidence/before-apk.txt"
}

capture() {
  local capture_root="$inputs/checkout" user_home="$inputs/home" tools="$inputs/bin"
  local avd=OpenClaw_Snooze_API36
  mkdir -p "$tools" "$user_home/.android/avd"
  for tool in awk bash cat dirname find grep mkdir node ps rm sed sh sleep sort tail tr uname wc; do
    ln -s "$(type -P "$tool")" "$tools/$tool"
  done
  ln -s "$ANDROID_SDK_ROOT/platform-tools/adb" "$tools/adb"
  local image='system-images;android-36;google_apis;x86_64'
  ANDROID_USER_HOME="$user_home/.android" ANDROID_AVD_HOME="$user_home/.android/avd" \
    avdmanager create avd --name "$avd" --package "$image" --device pixel_2 <<<no
  {
    printf 'capture_source=%s\nimage=%s\navd=%s\n' "$CAPTURE_SOURCE" "$image" "$avd"
    node --version
    "$ANDROID_SDK_ROOT/emulator/emulator" -version
    cat "$RUNNER_TEMP/android-emulator-kvm-check.txt"
    df -Pk "$RUNNER_TEMP"
  } > "$evidence/capture.txt"
  local phase name source target failed=0
  mkdir -p "$capture_root/$apk_dir"
  for phase in before after; do
    cp "$inputs/$phase.apk" "$capture_root/$apk_dir/fixture-play-debug.apk"
    cmp "$inputs/$phase.apk" "$capture_root/$apk_dir/fixture-play-debug.apk"
    # Only loopback is available to this ADB server and the emulator it starts.
    # Drop privileges before running the ordinary capture against the retained AVD.
    source="$capture_root/.artifacts/android-snooze-proof/$phase"
    target="$evidence/$phase"
    mkdir -p "$target"
    if sudo -n unshare --net --pid --fork --mount-proc --kill-child -- /bin/bash -c '
      set -euo pipefail
      ip link set lo up
      test -z "$(ip route show default)"
      user=$1
      shift
      exec runuser -u "$user" -- "$@"
    ' sh "$(id -un)" /usr/bin/env -i HOME="$user_home" PATH="$tools" LANG=C.UTF-8 \
      ANDROID_HOME="$ANDROID_SDK_ROOT" ANDROID_SDK_ROOT="$ANDROID_SDK_ROOT" \
      ANDROID_USER_HOME="$user_home/.android" ANDROID_AVD_HOME="$user_home/.android/avd" \
      ANDROID_EMULATOR="$ANDROID_SDK_ROOT/emulator/emulator" ANDROID_SCREENSHOT_AVD="$avd" \
      ANDROID_SCREENSHOT_EMULATOR_ARGS="-no-snapshot -wipe-data -gpu swiftshader_indirect" \
      /bin/bash -c '
        set -euo pipefail
        trap "adb kill-server >/dev/null 2>&1 || true" EXIT
        bash "$1" --skip-build --snooze-proof "$2"
        test -z "$(adb devices | awk "NR > 1 && NF {print}")"
      ' sh "$capture_root/scripts/android-screenshots.sh" "$phase" 2>&1 | tee "$evidence/$phase.log"; then
      :
    else
      failed=$?
      printf '%s: capture failed (exit %s)\n' "$phase" "$failed" >> "$evidence/capture.txt"
      # If setup failed before any UI dump, the other phase shares the same missing prerequisite.
      [[ -f "$source/last-ui-dump.txt" ]] || return "$failed"
      local partial
      for partial in "$source"/*.xml "$source"/*.png "$source/last-ui-dump.txt"; do
        [[ ! -f "$partial" ]] || cp "$partial" "$target/"
      done
      continue
    fi
    local menu=threads-snoozed
    [[ "$phase" == after ]] || menu=threads-no-snoozed-pill
    for name in threads-recent "$menu" active-row-menu snoozed-row-menu; do
      file -b "$source/$name.png" | grep -q '^PNG image data,'
      test -s "$source/$name.xml"
      cp "$source/$name.png" "$source/$name.xml" "$target/"
    done
    test -s "$source/last-ui-dump.txt"
    cp "$source/last-ui-dump.txt" "$target/"
    (cd "$target" && sha256sum -- *.png *.xml last-ui-dump.txt) > "$evidence/$phase.sha256"
    printf '%s: four PNGs and XMLs, raw UI dump, ADB device list empty\n' "$phase" >> "$evidence/capture.txt"
  done
  return "$failed"
}

case "${1:-}" in
  stage-driver) stage_driver ;;
  after-apk) after_apk ;;
  before-apk) before_apk ;;
  capture) capture ;;
  *) echo 'Expected stage-driver, after-apk, before-apk, or capture' >&2; exit 2 ;;
esac

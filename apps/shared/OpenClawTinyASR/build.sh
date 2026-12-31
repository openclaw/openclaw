#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 3 ]]; then
  echo "Usage: $0 <iphoneos|iphonesimulator|macosx|android> <output-directory> <architecture> [...]" >&2
  exit 2
fi

asr_platform="$1"
asr_output="$2"
shift 2
asr_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
asr_manifest="$asr_root/../OpenClawKit/Sources/OpenClawKit/Resources/dictation-packs.json"
asr_toolchain=1.99.0
asr_revision="$(sed -n 's/^ *"revision": "\([0-9a-f]\{40\}\)".*/\1/p' "$asr_manifest")"
asr_repository="$(sed -n 's/^ *"repository": "\([^"]*\)".*/\1/p' "$asr_manifest")"
[[ -n "$asr_revision" && -n "$asr_repository" ]] || { echo "Missing engine revision in $asr_manifest" >&2; exit 1; }

if ! command -v rustup >/dev/null; then
  echo "On-device dictation requires Rust. Install rustup, then rerun this build." >&2
  exit 1
fi

mkdir -p "$asr_output"
asr_output="$(cd -- "$asr_output" && pwd)"
asr_source="$asr_output/source-$asr_revision"
if [[ ! -f "$asr_source/.complete" ]]; then
  # The upstream repository also carries every model; fetch only the pinned library source.
  rm -rf "$asr_source"
  git init -q "$asr_source"
  git -C "$asr_source" remote add origin "$asr_repository"
  git -C "$asr_source" sparse-checkout set --no-cone /Cargo.toml /LICENSE /src/ /include/
  git -C "$asr_source" fetch -q --depth 1 --filter=blob:none origin "$asr_revision"
  git -C "$asr_source" -c advice.detachedHead=false checkout -q "$asr_revision"
  [[ "$(git -C "$asr_source" rev-parse HEAD)" == "$asr_revision" ]]
  touch "$asr_source/.complete"
fi

asr_targets=()
for asr_arch in "$@"; do
  case "$asr_platform/$asr_arch" in
    iphoneos/arm64) asr_targets+=(aarch64-apple-ios) ;;
    iphonesimulator/arm64) asr_targets+=(aarch64-apple-ios-sim) ;;
    iphonesimulator/x86_64) asr_targets+=(x86_64-apple-ios) ;;
    macosx/arm64) asr_targets+=(aarch64-apple-darwin) ;;
    macosx/x86_64) asr_targets+=(x86_64-apple-darwin) ;;
    android/arm64-v8a) asr_targets+=(aarch64-linux-android) ;;
    android/armeabi-v7a) asr_targets+=(armv7-linux-androideabi) ;;
    android/x86_64) asr_targets+=(x86_64-linux-android) ;;
    android/x86) asr_targets+=(i686-linux-android) ;;
    *) echo "Unsupported dictation build: $asr_platform/$asr_arch" >&2; exit 2 ;;
  esac
done
for asr_target in "${asr_targets[@]}"; do
  if ! rustup target list --installed --toolchain "$asr_toolchain" 2>/dev/null | grep -qx "$asr_target"; then
    rustup toolchain install "$asr_toolchain" --profile minimal --no-self-update --target "$asr_target" >&2
  fi
done

export CARGO_PROFILE_RELEASE_STRIP=debuginfo
asr_build() {
  rustup run "$asr_toolchain" cargo rustc --offline --release --lib --features c-api \
    --manifest-path "$asr_source/Cargo.toml" --target-dir "$asr_output/target" "$@"
}

if [[ "$asr_platform" == android ]]; then
  : "${ANDROID_NDK_HOME:?Set ANDROID_NDK_HOME to an installed Android NDK}"
  asr_clang=("$ANDROID_NDK_HOME"/toolchains/llvm/prebuilt/*/bin/clang)
  asr_index=0
  for asr_arch in "$@"; do
    asr_target="${asr_targets[$asr_index]}"
    asr_index=$((asr_index + 1))
    asr_features=""
    [[ "$asr_arch" != armeabi-v7a ]] || asr_features="-C target-feature=+neon "
    asr_variable="CARGO_TARGET_$(tr 'a-z-' 'A-Z_' <<<"$asr_target")_LINKER"
    env "$asr_variable=${asr_clang[0]}" \
      RUSTFLAGS="${asr_features}-C link-arg=--target=${asr_target/armv7-/armv7a-}31 -C link-arg=-Wl,-z,max-page-size=16384 -C link-arg=-Wl,-soname,libtinyasr.so --remap-path-prefix=$asr_source=tinyasr" \
      bash -c "$(declare -f asr_build); asr_toolchain='$asr_toolchain' asr_source='$asr_source' asr_output='$asr_output'; asr_build --target '$asr_target' --crate-type cdylib"
    mkdir -p "$asr_output/jniLibs/$asr_arch"
    cp "$asr_output/target/$asr_target/release/libtinyasr.so" "$asr_output/jniLibs/$asr_arch/libtinyasr.so"
  done
  exit 0
fi

export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-18.0}"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
export RUSTFLAGS="--remap-path-prefix=$asr_source=tinyasr"
asr_archives=()
for asr_target in "${asr_targets[@]}"; do
  SDKROOT="$(xcrun --sdk "$asr_platform" --show-sdk-path)" asr_build --target "$asr_target" --crate-type staticlib
  asr_archives+=("$asr_output/target/$asr_target/release/libtinyasr.a")
done
xcrun lipo -create "${asr_archives[@]}" -output "$asr_output/libtinyasr.a"

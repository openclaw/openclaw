#!/bin/bash
set -euo pipefail

fixture="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$fixture/../../../../.." && pwd)"
revision="${1:-}"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/openclaw-voice-wake.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
swift=(/usr/bin/xcrun swiftc -swift-version 6)

source_file() {
    local path=$1
    if [[ -n "$revision" ]]; then
        git -C "$repo" show "$revision:$path" > "$scratch/${path##*/}"
    else
        cp "$repo/$path" "$scratch/${path##*/}"
    fi
}

source_file apps/swabble/Sources/SwabbleKit/WakeWordGate.swift
source_file apps/shared/OpenClawKit/Sources/OpenClawKit/TalkPlaybackLevelMeters.swift
owners=(AudioInputDeviceObserver VoiceWakeRuntime SpeechCaptureResources SpeechAudioBufferNormalizer
    SpeechRecognizerCache SpeechRecognitionRequestPolicy SimpleTaskSupport VoiceWakeTextUtils
    VoiceWakeRecognitionDebugSupport)
owner_sources=()
for owner in "${owners[@]}"; do
    source_file "apps/macos/Sources/OpenClaw/$owner.swift"
    owner_sources+=("$scratch/$owner.swift")
done

sources=(WakeWordGate TalkPlaybackLevelMeters)
modules=(SwabbleKit OpenClawKit)
for index in 0 1; do
    module=${modules[$index]}
    "${swift[@]}" -emit-library -emit-module -module-name "$module" \
        -Xlinker -install_name -Xlinker "@rpath/lib$module.dylib" \
        -emit-module-path "$scratch/$module.swiftmodule" \
        "$scratch/${sources[$index]}.swift" -o "$scratch/lib$module.dylib"
done

"${swift[@]}" -I "$scratch" -L "$scratch" -lSwabbleKit -lOpenClawKit \
    -Xlinker -rpath -Xlinker '@executable_path' \
    "$fixture/AppSupport.swift" "$fixture/CoreAudioInputFixture.swift" \
    "$fixture/SpeechFramework.swift" "$fixture/Driver.swift" "${owner_sources[@]}" \
    -o "$scratch/VoiceWakeRecovery"
for scenario in enabled disabled paused; do
    "$scratch/VoiceWakeRecovery" "$scenario"
done

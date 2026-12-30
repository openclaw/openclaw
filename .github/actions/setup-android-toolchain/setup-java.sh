#!/usr/bin/env bash

if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi

set -euo pipefail

case "${RUNNER_OS}/${RUNNER_ARCH}" in
  Linux/X64) platform=linux; architecture=x64 ;;
  macOS/X64) platform=mac; architecture=x64 ;;
  macOS/ARM64) platform=mac; architecture=aarch64 ;;
  *)
    echo "::error::Unsupported Android Java runner: ${RUNNER_OS}/${RUNNER_ARCH}" >&2
    exit 2
    ;;
esac

case "${GRADLE_JAVA_VERSION}" in
  21|21.0.12+101.0.LTS) ;;
  *)
    echo "::error::Unsupported Gradle Java version: ${GRADLE_JAVA_VERSION}" >&2
    exit 2
    ;;
esac

read_temurin_version() {
  local home="$1"
  [[ -x "$home/bin/java" && -x "$home/bin/javac" && -f "$home/release" ]] || return 1
  grep -Fqx 'IMPLEMENTOR="Eclipse Adoptium"' "$home/release" || return 1
  java_version="$(sed -n 's/^JAVA_RUNTIME_VERSION="\([^"]*\)"$/\1/p' "$home/release")"
  [[ -n "$java_version" ]]
}

prepare_java() {
  local major="$1" expected="$2" use_image_major="$3"
  local image_variable="JAVA_HOME_${major}_${RUNNER_ARCH/ARM64/arm64}"
  local image_home="${!image_variable:-}" digest archive url work
  if [[ -n "$image_home" ]] && read_temurin_version "$image_home" &&
    [[ "$java_version" == "$major".* ]] &&
    [[ "$use_image_major" == true || "${java_version%-LTS}" == "$expected" ]]; then
    java_home="$image_home"
    echo "Using runner Temurin $java_version for Java $major"
    return
  fi

  case "$major/$platform/$architecture" in
    17/linux/x64) digest=0b0ac5eab6db6abaec68c9913bcddb31321e5da411c45073d520d9c125e6f7b4 ;;
    17/mac/x64) digest=63a1469b52a8063a9f70e539f815093f3a33ef71e6f901b5f43545dbe4e72858 ;;
    17/mac/aarch64) digest=2a88ccb044a8fb00957be93245da6357c11b55717511509d147cbcc5d93b2109 ;;
    21/linux/x64) digest=ce79869e1307ed8ee1e2baa86a412b1eb5b75d10a01006d788a6f968bcfaee94 ;;
    21/mac/x64) digest=44db0f08196daf19a47f90d13388b0c943b67663cb537f998fe29e836fa842ce ;;
    21/mac/aarch64) digest=3623232f33a9c3baadf304480b2535f9a3cba8a58d42ecbb438ba267315d9998 ;;
  esac
  archive="OpenJDK${major}U-jdk_${architecture}_${platform}_hotspot_${expected/+/_}.tar.gz"
  url="https://github.com/adoptium/temurin${major}-binaries/releases/download/jdk-${expected/+/%2B}/${archive}"
  work="$(mktemp -d "${RUNNER_TEMP}/openclaw-temurin-${major}.XXXXXX")"
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 --connect-timeout 10 --max-time 600 "$url" -o "$work/$archive"
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 --connect-timeout 10 --max-time 60 "$url.sig" -o "$work/$archive.sig"
  if [[ "$platform" == linux ]]; then
    (cd "$work" && printf '%s  %s\n' "$digest" "$archive" | sha256sum --check -)
  else
    (cd "$work" && printf '%s  %s\n' "$digest" "$archive" | shasum -a 256 --check -)
  fi
  mkdir -m 700 "$work/gnupg"
  gpg --batch --homedir "$work/gnupg" --dearmor --output "$work/adoptium.gpg" "${GITHUB_ACTION_PATH}/adoptium.asc"
  gpgv --homedir "$work/gnupg" --keyring "$work/adoptium.gpg" "$work/$archive.sig" "$work/$archive"
  mkdir "$work/jdk"
  tar -xzf "$work/$archive" -C "$work/jdk" --strip-components=1
  rm -f "$work/$archive" "$work/$archive.sig"
  java_home="$work/jdk"
  if [[ "$platform" == mac ]]; then
    java_home="$java_home/Contents/Home"
  fi
  if ! read_temurin_version "$java_home" || [[ "${java_version%-LTS}" != "$expected" ]]; then
    echo "::error::Downloaded Temurin archive does not contain Java $expected" >&2
    return 1
  fi
  echo "Installed verified Temurin $java_version for Java $major"
}

prepare_java 17 17.0.21.1+2 true
sdk_home="$java_home"
use_image_major=false
if [[ "$GRADLE_JAVA_VERSION" == 21 ]]; then
  use_image_major=true
fi
prepare_java 21 21.0.12.1+1 "$use_image_major"

resolved_version="${java_version%-LTS}"
if [[ "$resolved_version" == 21.0.12.1+1 ]]; then
  resolved_version=21.0.12+101.0.LTS
fi
gradle_options="${GRADLE_OPTS:-}"
for property in \
  "java.installations.auto-download=false" \
  "java.installations.auto-detect=false" \
  "java.installations.fromEnv=JAVA_HOME_17_${RUNNER_ARCH},JAVA_HOME_21_${RUNNER_ARCH}"; do
  gradle_options+=" -Dorg.gradle.$property -Dorg.gradle.project.org.gradle.$property"
done
{
  echo "JAVA_HOME=$sdk_home"
  echo "JAVA_HOME_17_${RUNNER_ARCH}=$sdk_home"
  echo "JAVA_HOME_21_${RUNNER_ARCH}=$java_home"
  echo "GRADLE_OPTS=${gradle_options# }"
} >> "$GITHUB_ENV"
printf '%s\n' "$sdk_home/bin" >> "$GITHUB_PATH"
{
  echo "path=$java_home"
  echo "version=$resolved_version"
} >> "$GITHUB_OUTPUT"

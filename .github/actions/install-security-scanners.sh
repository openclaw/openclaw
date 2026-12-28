#!/usr/bin/env bash
set -euo pipefail
case "$RUNNER_ARCH" in
  X64)
    target=x86_64-unknown-linux-gnu
    prek_digest=fb79ab5581e7aec52bb13c5e00903c71f8e2e7502af9d4b0a5428229cd735e00
    wheel_platform=manylinux_2_28_x86_64
    zizmor_digest=58e878eb2dbd2c6183c105e1ac28c14f7dd1eca44a783f1fe2a69647d012c410 ;;
  ARM64)
    target=aarch64-unknown-linux-gnu
    prek_digest=1e26cae7fefd0055291923dd0b2492dad502696a7acc29d64bc9110218f61712
    wheel_platform=manylinux_2_24_aarch64
    zizmor_digest=d9b36840c560a8abe39d9ef3d077239aabf6d572c5c2b629c970592a617dbf6f ;;
  *) echo "Unsupported security-fast runner architecture: $RUNNER_ARCH" >&2; exit 1 ;;
esac
bin_dir="$(mktemp -d "$RUNNER_TEMP/security-fast-scanners.XXXXXXXX")"
prek_archive="prek-$target.tar.gz"
zizmor_wheel="zizmor-1.31.1-py3-none-$wheel_platform.whl"
curl --fail --silent --show-error --location --retry 3 --max-time 120 \
  -o "$bin_dir/$prek_archive" "https://github.com/j178/prek/releases/download/v0.6.2/$prek_archive"
curl --fail --silent --show-error --location --retry 3 --max-time 120 \
  -o "$bin_dir/$zizmor_wheel" "https://files.pythonhosted.org/packages/py3/z/zizmor/$zizmor_wheel"
(
  cd "$bin_dir"
  printf '%s  %s\n' "$prek_digest" "$prek_archive" "$zizmor_digest" "$zizmor_wheel" | sha256sum -c -
  tar -xzf "$prek_archive" --strip-components=1 "prek-$target/prek"
  unzip -p "$zizmor_wheel" "zizmor-1.31.1.data/scripts/zizmor" > zizmor
  chmod 755 prek zizmor
  rm "$prek_archive" "$zizmor_wheel"
)
"$bin_dir/prek" --version
"$bin_dir/zizmor" --version
echo "$bin_dir" >> "$GITHUB_PATH"

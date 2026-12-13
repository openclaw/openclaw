#!/usr/bin/env bash

set -euo pipefail

source_root="${1:?trusted ClawHub CLI source root is required}"
destination="${2:?ClawHub CLI destination is required}"
github_output="${3:-}"
cli_label=ClawHub
cli_package=clawhub
expected_version=0.28.0
expected_lock_sha256="09e54d4f1bf552f516da7a18f3e03c84ab29225c8f36dce8dd3ba16aae897070"
expected_integrity="sha512-of1IHTV2ZLDJkwsnnhRvfpvoTv4uUqbCQZMkLZCKDcoOByLx5GY8vhr9rsGkQT6GQKzfU/NDeOUNOIz83ZtJaQ=="
additional_bin=""
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/materialize-pinned-cli.sh"

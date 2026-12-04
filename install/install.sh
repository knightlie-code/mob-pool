#!/bin/sh
# mobpool installer for Mac and Linux. The pool serves this file with its own address filled in;
# the Download page gives the command:
#
#   curl -fsSL https://POOL/install.sh | MODE=hopper ADDRESS=bc1q... sh
#
# MODE is joey, hopper or bigred; ADDRESS is your payout address (leave it out to contribute
# anonymously). It keeps everything in ~/.mobpool: a private Node.js from nodejs.org (only when
# this machine has no Node 20 or newer), the CPU worker from the pool, and your identity and
# credit. Nothing is installed system-wide and nothing needs sudo. Ctrl-C stops the worker and
# hands its walks back to the pool; run the same command to start again. While it runs, updates
# install themselves.
#
# Everything is inside main(), so a download cut short runs nothing.

main() {
  set -eu
  POOL="${SERVER:-__POOL__}"
  POOL="${POOL%/}"
  MODE="${MODE:-hopper}"
  ADDRESS="${ADDRESS:-}"
  dir="$HOME/.mobpool/.install"

  for c in curl tar uname; do command -v "$c" >/dev/null 2>&1 || die "this needs $c"; done
  mkdir -p "$dir"

  NODE=$(system_node) || NODE=$(private_node)

  say "mobpool: downloading the worker from $POOL"
  fetch_client || die "could not download the worker from $POOL"

  if command -v nvidia-smi >/dev/null 2>&1; then
    say "mobpool: this machine has an NVIDIA GPU, which is thousands of times faster than its CPU."
    say "         To use it instead, see the Linux tab at $POOL/download.html#linux"
  fi

  # The worker gets Ctrl-C and stops gently; this shell only waits for it, then either exits
  # with it or, on exit code 75 (a newer client is out), fetches the update and starts again.
  trap ':' INT TERM HUP
  tries=0
  while :; do
    started=$(date +%s)
    MOBPOOL_AUTOUPDATE=1 "$NODE" "$dir/app/worker/cli.js" --server "$POOL" --mode "$MODE" \
      ${ADDRESS:+--address "$ADDRESS"} </dev/null && code=0 || code=$?
    [ "$code" -eq 75 ] || exit "$code"
    [ $(( $(date +%s) - started )) -lt 600 ] || tries=0
    tries=$((tries + 1))
    [ "$tries" -le 5 ] || die "updating keeps failing; run this again later"
    sleep 3
    say "mobpool: updating the worker"
    fetch_client || die "could not download the update from $POOL"
  done
}

say() { printf '%s\n' "$*"; }
die() { printf 'mobpool: %s\n' "$*" >&2; exit 1; }

# this machine's own Node.js, if it is 20 or newer
system_node() {
  command -v node >/dev/null 2>&1 || return 1
  v=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null) || return 1
  [ "$v" -ge 20 ] 2>/dev/null || return 1
  command -v node
}

# a copy of the current Node.js 24 from nodejs.org in ~/.mobpool/.install/node, checked against
# its published SHA-256, downloaded once
private_node() {
  if [ -x "$dir/node/bin/node" ]; then printf '%s\n' "$dir/node/bin/node"; return; fi
  case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) die "no build for $(uname -s): install Node.js 20 or newer and run this again" ;; esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) die "no Node.js build for a $(uname -m) processor: install Node.js 20 or newer and run this again" ;;
  esac
  if [ "$os" = linux ] && (ldd --version 2>&1 || true) | grep -qi musl; then
    die "this Linux uses musl (Alpine): install Node.js 20 or newer (apk add nodejs) and run this again"
  fi
  say "mobpool: fetching Node.js from nodejs.org (one time)" >&2
  base=https://nodejs.org/dist/latest-v24.x
  sums=$(curl -fsSL "$base/SHASUMS256.txt") || die "could not reach nodejs.org"
  file=$(printf '%s\n' "$sums" | awk -v f="-$os-$arch.tar.gz" 'substr($2, length($2) - length(f) + 1) == f { print $2; exit }')
  [ -n "$file" ] || die "nodejs.org has no Node.js for $os-$arch: install Node.js 20 or newer and run this again"
  want=$(printf '%s\n' "$sums" | awk -v f="$file" '$2 == f { print $1; exit }')
  curl -fsSL "$base/$file" -o "$dir/node.tar.gz" || die "could not download Node.js"
  got=$({ sha256sum "$dir/node.tar.gz" 2>/dev/null || shasum -a 256 "$dir/node.tar.gz"; } | awk '{ print $1 }')
  [ "$got" = "$want" ] || die "the Node.js download does not match its checksum; run this again"
  rm -rf "$dir/node" "$dir/node.tmp" && mkdir "$dir/node.tmp"
  tar -xzf "$dir/node.tar.gz" -C "$dir/node.tmp"
  mv "$dir/node.tmp/${file%.tar.gz}" "$dir/node"
  rm -rf "$dir/node.tmp" "$dir/node.tar.gz"
  printf '%s\n' "$dir/node/bin/node"
}

# the worker as this pool serves it, swapped in whole
fetch_client() {
  curl -fsSL "$POOL/client.tar.gz" -o "$dir/client.tar.gz" || return 1
  rm -rf "$dir/app.new" && mkdir "$dir/app.new" || return 1
  tar -xzf "$dir/client.tar.gz" -C "$dir/app.new" || return 1
  rm -rf "$dir/app" && mv "$dir/app.new" "$dir/app" && rm -f "$dir/client.tar.gz"
}

main "$@"

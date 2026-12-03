#!/usr/bin/env bash
# Builds the GPU worker binary (RCKangaroo fork) on Linux.
# Needs: NVIDIA driver, CUDA Toolkit 12.x (12.8 for RTX 50xx), cmake >= 3.17, g++.
# Then run `node gpu/selftest.js` before joining a pool.
set -euo pipefail
cd "$(dirname "$0")/rckangaroo"
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release "$@"
cmake --build build --config Release -j "$(nproc 2>/dev/null || echo 4)"
echo
echo "built $(pwd)/build/bin/rckangaroo"
echo "next: node gpu/selftest.js"

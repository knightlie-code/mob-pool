#!/bin/sh
# Builds rckangaroo-emu: the kangaroo-pool fork's host code (gpu/rckangaroo,
# unmodified) linked against a CPU port of the reference kernels, so the whole
# GPU worker path runs on a machine with no NVIDIA card. Test-only.
set -e
cd "$(dirname "$0")"
SRC=../rckangaroo
${CXX:-c++} -std=c++20 -O2 -pthread -Wall -Wno-unused-variable -Wno-unused-but-set-variable \
  -Wno-unknown-pragmas -Wno-deprecated-declarations -Wno-format-security \
  -I. -I"$SRC" -o rckangaroo-emu \
  "$SRC/RCKangaroo.cpp" "$SRC/GpuKang.cpp" "$SRC/Ec.cpp" "$SRC/utils.cpp" "$SRC/CallCubin.cpp" kernels_cpu.cpp
echo "built $(pwd)/rckangaroo-emu"

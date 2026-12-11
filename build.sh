#!/bin/bash
# 重建 smcfan（Mac mini M4 / Apple Silicon）
# 依赖：Xcode Command Line Tools 的 clang，系统自带 IOKit，无需任何第三方库。
set -euo pipefail
cd "$(dirname "$0")"

echo "[build] clang $(clang --version | head -1 | sed 's/.*clang version //;s/ .*//')"
clang -O2 -Wall -Wextra -o smcfan smcfan.c -framework IOKit -framework CoreFoundation

echo "[build] ok -> $(pwd)/smcfan"
./smcfan info

#!/usr/bin/env bash
# POC WSL environment setup (Phase A):
#   - user-local ninja (~/bin, no sudo) for the OCCT cmake -G Ninja build
#   - RapidJSON headers into occt-wasm/3rdparty (gitignored upstream, required by OCCT cmake)
#   - resolve pinned Rust toolchain (rust-toolchain.toml -> 1.95) and verify emsdk
set -euo pipefail

echo "== ninja (user-local ~/bin) =="
mkdir -p ~/bin
if [ ! -x ~/bin/ninja ]; then
  cd /tmp
  curl -fsSL -o ninja.zip https://github.com/ninja-build/ninja/releases/download/v1.12.1/ninja-linux.zip
  if command -v unzip >/dev/null 2>&1; then
    unzip -o -q ninja.zip -d ~/bin
  else
    python3 -c 'import zipfile,os; zipfile.ZipFile("ninja.zip").extractall(os.path.expanduser("~/bin"))'
  fi
  rm -f ninja.zip
fi
~/bin/ninja --version

echo "== rapidjson =="
cd ~/mvp-occt-build/occt-wasm
./scripts/fetch-rapidjson.sh

echo "== rust toolchain (pinned via rust-toolchain.toml) =="
rustup show active-toolchain || true
cargo --version

echo "== emsdk =="
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh
emcc --version | head -1

echo "SETUP_OK"

#!/bin/bash
# 仅在发布机的临时源码目录内调用。钥匙串只在本次签名期间存在。
set -euo pipefail
umask 077
cert="${TESSERA_CERT_DIR:?缺少证书目录}/tessera-signing"
expected="${TESSERA_EXPECTED_SIGNER:?缺少已安装版的签名指纹}"
[[ "$expected" =~ ^[a-fA-F0-9]{40}$ ]] || exit 1
test -s "$cert.p12" && test -s "$cert.password" || { echo '找不到 Tessera 发布证书或密码文件' >&2; exit 1; }
tmp="$(mktemp -d "${TMPDIR:-/tmp}/tessera-sign.XXXXXXXX")"
keychain="$tmp/release.keychain-db"
kcpass="$(openssl rand -hex 32)"
cleanup() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rmdir "$tmp" 2>/dev/null || true
}
trap cleanup EXIT
chains=()
while IFS= read -r line; do chains+=("$line"); done < <(security list-keychains -d user | sed -E 's/^ *"//;s/"$//')
test "${#chains[@]}" -gt 0
security create-keychain -p "$kcpass" "$keychain"
security set-keychain-settings -lut 1800 "$keychain"
security unlock-keychain -p "$kcpass" "$keychain"
security import "$cert.p12" -k "$keychain" -P "$(< "$cert.password")" -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$kcpass" "$keychain" >/dev/null
unset kcpass
if ! security find-identity -p codesigning "$keychain" | grep -Fi "$expected" | grep -q 'Tessera Desktop Release'; then
  echo '签名身份与已安装版不符，停止打包' >&2
  exit 1
fi
if ! security list-keychains -d user | grep -Fq "$keychain"; then
  security list-keychains -d user -s "${chains[@]}" "$keychain"
fi
export TESSERA_MAC_SIGN_IDENTITY="$expected" TESSERA_MAC_SIGN_KEYCHAIN="$keychain"
./node_modules/.bin/electron-builder --mac dmg zip --arm64 --x64 --publish never
for app in release/mac/Tessera.app release/mac-arm64/Tessera.app; do
  codesign --verify --deep --strict "$app"
  codesign -d -r- "$app" 2>/dev/null | grep -Fiq "identifier \"app.tessera.desktop\" and certificate leaf = H\"$expected\""
  test -s "$app/Contents/Resources/self-update"
done

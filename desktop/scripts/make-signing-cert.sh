#!/bin/sh
# 生成桌面端 macOS 发布用的自签名代码签名证书（docs/desktop-client-design.md §8「自动更新」）。只需运行一次。
#
#   sh desktop/scripts/make-signing-cert.sh <输出目录>
#
# 输出目录里得到 tessera-signing.p12、密码和 base64，把它们填进仓库的 Actions 机密：
#   TESSERA_MAC_CERT_P12（p12 的 base64）、TESSERA_MAC_CERT_PASSWORD。
# 证书必须长期妥善保存（不要放进仓库）：丢失或更换后，已安装的版本不能再自动更新，只能手动下载一次新版本。
set -eu
out="${1:?用法：make-signing-cert.sh <输出目录（不要放在仓库里）>}"
mkdir -p "$out"
[ -e "$out/tessera-signing.p12" ] && { echo "$out/tessera-signing.p12 已存在，不覆盖" >&2; exit 1; }
umask 077
work=$(mktemp -d)
cat > "$work/cert.cnf" <<'CNF'
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=Tessera Desktop Release
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
CNF
openssl req -x509 -newkey rsa:3072 -nodes -keyout "$work/key.pem" -out "$work/cert.pem" -days 36500 -config "$work/cert.cnf" 2>/dev/null
password=$(openssl rand -hex 24)
# macOS 的 security 只认旧式加密的 p12；OpenSSL 3 需要 -legacy。
openssl pkcs12 -export -legacy -inkey "$work/key.pem" -in "$work/cert.pem" -name "Tessera Desktop Release" -out "$out/tessera-signing.p12" -passout "pass:$password" 2>/dev/null \
  || openssl pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" -name "Tessera Desktop Release" -out "$out/tessera-signing.p12" -passout "pass:$password"
printf '%s' "$password" > "$out/tessera-signing.password"
base64 < "$out/tessera-signing.p12" | tr -d '\n' > "$out/tessera-signing.p12.base64"
rm -f "$work/key.pem" "$work/cert.pem" "$work/cert.cnf"; rmdir "$work"
echo "已生成：$out/tessera-signing.p12"
echo "SHA-1 指纹：$(openssl pkcs12 -in "$out/tessera-signing.p12" -passin "pass:$password" -nokeys -legacy 2>/dev/null | openssl x509 -noout -fingerprint -sha1 | cut -d= -f2 | tr -d :)"
echo "设置 Actions 机密（在仓库根目录运行）："
echo "  gh secret set TESSERA_MAC_CERT_P12 < \"$out/tessera-signing.p12.base64\""
echo "  gh secret set TESSERA_MAC_CERT_PASSWORD < \"$out/tessera-signing.password\""

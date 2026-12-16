#!/bin/bash
# Signs Operator.app and its helpers.
#   bash scripts/sign-mac.sh path/to/Operator.app
# With MAC_SIGNING_P12 (base64 PKCS#12) and MAC_SIGNING_PASSWORD (see scripts/release/setup-signing.sh)
# every build is signed by the same certificate under a fixed designated requirement, so macOS
# keeps Operator's privacy permissions across updates and the updater accepts only builds from
# this identity. Without them the build is signed ad hoc (local development).
set -euo pipefail
app=$1
id=dev.anant-x.operator
helpers=("$app/Contents/Helpers/OperatorMac" "$app/Contents/Helpers/operatord")
# v17 bundles carry their own Node runtime; it is signed by the same identity as everything else.
node_rt="$app/Contents/Helpers/node"
[ -f "$node_rt" ] && helpers+=("$node_rt")
xattr -cr "$app"
if [ -z "${MAC_SIGNING_P12:-}" ]; then
  echo "sign-mac: no MAC_SIGNING_P12; signing ad hoc (macOS may ask for permissions again after each update)"
  for h in "${helpers[@]}"; do codesign --force --sign - "$h"; done
  codesign --force --sign - --identifier "$id" "$app"
  codesign --verify --deep --strict "$app"
  exit 0
fi
work=$(mktemp -d); chmod 700 "$work"
kc="$work/operator-signing.keychain-db"
kcpass=$(openssl rand -hex 16)
cleanup() { security delete-keychain "$kc" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT
printf '%s' "$MAC_SIGNING_P12" | base64 --decode > "$work/cert.p12"
security create-keychain -p "$kcpass" "$kc"
security set-keychain-settings -lut 3600 "$kc"
security unlock-keychain -p "$kcpass" "$kc"
if ! security import "$work/cert.p12" -k "$kc" -P "${MAC_SIGNING_PASSWORD:-}" -T /usr/bin/codesign >/dev/null 2>"$work/import.err"; then
  # A PKCS#12 written by OpenSSL 3+ with its defaults (AES, PBKDF2) is refused by the keychain as a
  # wrong password. Re-wrap the same key and certificate in the format it reads, then import that.
  echo "sign-mac: the keychain refused the PKCS#12 ($(tr -d '\n' < "$work/import.err")); re-wrapping it as 3DES/SHA-1" >&2
  (umask 077
   openssl pkcs12 -in "$work/cert.p12" -nodes -passin "pass:${MAC_SIGNING_PASSWORD:-}" -out "$work/all.pem" 2>/dev/null \
     || openssl pkcs12 -legacy -in "$work/cert.p12" -nodes -passin "pass:${MAC_SIGNING_PASSWORD:-}" -out "$work/all.pem")
  if [ -x /usr/bin/openssl ] && /usr/bin/openssl version | grep -q '^LibreSSL'; then
    /usr/bin/openssl pkcs12 -export -in "$work/all.pem" -out "$work/rewrapped.p12" -passout "pass:$kcpass"
  else
    rewrap() { openssl pkcs12 -export "$@" -in "$work/all.pem" -out "$work/rewrapped.p12" -passout "pass:$kcpass" -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1; }
    rewrap 2>/dev/null || rewrap -legacy
  fi
  rm -f "$work/all.pem"
  security import "$work/rewrapped.p12" -k "$kc" -P "$kcpass" -T /usr/bin/codesign >/dev/null
fi
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$kcpass" "$kc" >/dev/null
security list-keychains -d user -s "$kc" $(security list-keychains -d user | tr -d '"')
# The certificate is identified by its SHA-1, which also pins the designated requirement.
openssl pkcs12 -in "$work/cert.p12" -nokeys -passin "pass:${MAC_SIGNING_PASSWORD:-}" -out "$work/cert.pem" 2>/dev/null \
  || openssl pkcs12 -legacy -in "$work/cert.p12" -nokeys -passin "pass:${MAC_SIGNING_PASSWORD:-}" -out "$work/cert.pem"
sha1=$(openssl x509 -in "$work/cert.pem" -noout -fingerprint -sha1 | cut -d= -f2 | tr -d :)
sign() { # path identifier
  codesign --force --timestamp=none --keychain "$kc" --sign "$sha1" --identifier "$2" \
    -r="designated => identifier \"$2\" and certificate leaf = H\"$sha1\"" "$1"
}
sign "${helpers[0]}" "$id.helper"
sign "${helpers[1]}" "$id.operatord"
[ -f "$node_rt" ] && sign "$node_rt" "$id.node"
sign "$app" "$id"
codesign --verify --deep --strict "$app"
codesign --verify -R="identifier \"$id\" and certificate leaf = H\"$sha1\"" "$app"
echo "sign-mac: signed with certificate $sha1"

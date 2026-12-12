#!/bin/bash
# One-time setup of Operator's release signing, run by the repository owner on their own Mac:
#   bash scripts/release/setup-signing.sh [owner/repo]
# It creates
#   1. the Ed25519 update key: installed copies of Operator only install updates signed with it
#      (secret OPERATOR_UPDATE_PRIVATE_KEY, variable OPERATOR_UPDATE_PUBLIC_KEY), and
#   2. a code-signing certificate that every build is signed with, so macOS keeps Operator's
#      permissions (screen recording, accessibility) across updates (secrets MAC_SIGNING_P12 and
#      MAC_SIGNING_PASSWORD, variable MAC_SIGNING_IDENTITY),
# stores them in the repository's GitHub Actions settings with your own `gh` login, and keeps a
# backup in a folder you choose. Nothing is written inside the repository.
# Replacing either later means everyone reinstalls Operator by hand once, so it refuses to
# overwrite existing ones unless you pass --rotate.
set -euo pipefail
cd "$(dirname "$0")/../.."
repo=anant-x/operator; rotate=false
for a in "$@"; do case "$a" in --rotate) rotate=true ;; *) repo=$a ;; esac; done
for tool in gh openssl node; do command -v "$tool" >/dev/null || { echo "$tool is required"; exit 1; }; done
gh auth status >/dev/null 2>&1 || { echo "Sign in first: gh auth login"; exit 1; }

existing=$(gh secret list --repo "$repo" 2>/dev/null | awk '{print $1}')
if ! $rotate && printf '%s\n' "$existing" | grep -qx 'OPERATOR_UPDATE_PRIVATE_KEY\|MAC_SIGNING_P12'; then
  echo "Release signing is already set up for $repo. Replacing it breaks automatic updates for"
  echo "installed copies; run again with --rotate only if the old keys are lost or exposed."
  exit 1
fi

backup="${OPERATOR_KEY_BACKUP:-$HOME/Documents/Operator release keys}"
printf 'Backup folder for the keys [%s]: ' "$backup"; read -r answer || true
backup=${answer:-$backup}
mkdir -p "$backup"; chmod 700 "$backup"
work=$(mktemp -d); chmod 700 "$work"; trap 'rm -rf "$work"' EXIT

echo "1/2 Update signing key"
node scripts/release/manifest.js keys > "$work/keys.json"
priv=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).private)' "$work/keys.json")
pub=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).public)' "$work/keys.json")
printf '%s' "$priv" | gh secret set OPERATOR_UPDATE_PRIVATE_KEY --repo "$repo"
gh variable set OPERATOR_UPDATE_PUBLIC_KEY --repo "$repo" --body "$pub"
(umask 077; cp "$work/keys.json" "$backup/update-signing-key.json")

echo "2/2 Code-signing certificate"
name="Operator Release Signing"
cat > "$work/req.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = $name
[v3]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes -keyout "$work/key.pem" -out "$work/cert.pem" -config "$work/req.cnf" 2>/dev/null
pass=$(openssl rand -base64 24)
# A PKCS#12 that macOS `security import` reads: LibreSSL's default, or 3DES with a SHA-1 MAC from
# OpenSSL (whose own default since 3.0, AES with PBKDF2, the keychain rejects as a wrong password).
pbe=(); openssl version | grep -q '^LibreSSL' || pbe=(-keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1)
p12() { openssl pkcs12 -export "$@" -inkey "$work/key.pem" -in "$work/cert.pem" -name "$name" -out "$work/cert.p12" -passout "pass:$pass" ${pbe[@]+"${pbe[@]}"}; }
p12 2>/dev/null || p12 -legacy
base64 < "$work/cert.p12" | tr -d '\n' | gh secret set MAC_SIGNING_P12 --repo "$repo"
printf '%s' "$pass" | gh secret set MAC_SIGNING_PASSWORD --repo "$repo"
gh variable set MAC_SIGNING_IDENTITY --repo "$repo" --body "$name"
(umask 077; cp "$work/cert.p12" "$backup/code-signing.p12"; printf '%s\n' "$pass" > "$backup/code-signing-password.txt"; cp "$work/cert.pem" "$backup/code-signing.pem")

echo
echo "Done. Public update key: $pub"
echo "Certificate SHA-1: $(openssl x509 -in "$work/cert.pem" -noout -fingerprint -sha1 | cut -d= -f2 | tr -d :)"
echo "Backups are in: $backup (keep them offline; anyone with them can publish Operator updates)."
echo "The next release builds are signed and publish the update feed."

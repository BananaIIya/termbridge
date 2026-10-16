#!/bin/sh
# Install a prebuilt TermBridge release (macOS only). DRAFT: nothing has been
# released yet, so this script has not been run end to end. See docs/RELEASING.md.
#
#   curl -fsSL https://raw.githubusercontent.com/BananaIIya/codex_terminal/main/scripts/install-release.sh | sh
#
# Environment:
#   TERMBRIDGE_VERSION   release to install, e.g. 0.1.0 (default: latest)
#   TERMBRIDGE_REPO      GitHub owner/name (default: BananaIIya/codex_terminal)
#   TERMBRIDGE_APP_DIR   where releases are unpacked
#                        (default: ~/Library/Application Support/TermBridge/app)
#
# Needs Node.js 22.13+ and curl. Does not need Rust or sudo. curl does not set
# the quarantine attribute, so Gatekeeper does not block the ad-hoc signed
# binaries the way it would after a browser download.

set -eu

REPO="${TERMBRIDGE_REPO:-BananaIIya/codex_terminal}"
VERSION="${TERMBRIDGE_VERSION:-latest}"
APP_DIR="${TERMBRIDGE_APP_DIR:-$HOME/Library/Application Support/TermBridge/app}"

die() { printf 'termbridge install: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "TermBridge supports macOS only."
case "$(uname -m)" in
  arm64) ARCH=arm64 ;;
  x86_64) ARCH=x64 ;;
  *) die "unsupported architecture $(uname -m)" ;;
esac

command -v curl >/dev/null 2>&1 || die "curl is required."
command -v node >/dev/null 2>&1 || die "Node.js 22.13+ is required (https://nodejs.org)."
node -e '
  const [maj, min] = process.versions.node.split(".").map(Number);
  process.exit(maj > 22 || (maj === 22 && min >= 13) ? 0 : 1);
' || die "Node.js 22.13+ is required; found $(node --version)."

if [ "$VERSION" = "latest" ]; then
  # /releases/latest redirects to /releases/tag/vX.Y.Z (drafts are never "latest").
  url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest") \
    || die "could not find the latest release of $REPO"
  VERSION="${url##*/v}"
fi
case "$VERSION" in
  v*) VERSION="${VERSION#v}" ;;
esac
case "$VERSION" in
  *[!0-9A-Za-z.-]*|"") die "unexpected version '$VERSION'" ;;
esac

NAME="termbridge-$VERSION-darwin-$ARCH"
BASE="https://github.com/$REPO/releases/download/v$VERSION"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM

printf 'Downloading %s\n' "$NAME.tar.gz"
curl -fsSL -o "$TMP/$NAME.tar.gz" "$BASE/$NAME.tar.gz" || die "download failed: $BASE/$NAME.tar.gz"
curl -fsSL -o "$TMP/SHA256SUMS" "$BASE/SHA256SUMS" || die "download failed: $BASE/SHA256SUMS"

expected=$(awk -v f="$NAME.tar.gz" '$2 == f || $2 == "*" f { print $1 }' "$TMP/SHA256SUMS")
[ -n "$expected" ] || die "$NAME.tar.gz is not listed in SHA256SUMS"
actual=$(shasum -a 256 "$TMP/$NAME.tar.gz" | awk '{ print $1 }')
[ "$expected" = "$actual" ] || die "checksum mismatch for $NAME.tar.gz"

mkdir -p "$APP_DIR"
DEST="$APP_DIR/$VERSION"
rm -rf "$DEST.partial"
mkdir "$DEST.partial"
tar -xzf "$TMP/$NAME.tar.gz" -C "$DEST.partial" --strip-components 1
rm -rf "$DEST"
mv "$DEST.partial" "$DEST"

# Registers the LaunchAgent, copies the daemon and worker into the state
# directory, and writes the Codex (and Grok) MCP config. The launchers it writes
# point at $DEST, so keep it until the next upgrade.
node "$DEST/dist/apps/cli/main.js" install

# Keep this version and the one before it (open Codex chats may still be running
# an MCP server from the previous one); remove anything older.
ls -1t "$APP_DIR" | grep -v '\.partial$' | tail -n +3 | while IFS= read -r old; do
  rm -rf "${APP_DIR:?}/$old"
done

cat <<EOF

TermBridge $VERSION installed.

Add this line to ~/.zshrc, then open a new terminal:

  export PATH="\$HOME/Library/Application Support/TermBridge/bin:\$PATH"

Start a new Codex chat to load the MCP server, then check:

  termbridge doctor --project .
EOF

#!/bin/sh
# Install a prebuilt TermBridge release (macOS only). See docs/INSTALL.md.
#
#   curl -fsSL https://raw.githubusercontent.com/BananaIIya/termbridge/vX.Y.Z/scripts/install-release.sh | sh
#
# Fetch the script from a release tag, not main, so what you run is the
# reviewed version for that release.
#
# Environment:
#   TERMBRIDGE_VERSION   release to install, e.g. 0.1.0 (default: latest)
#   TERMBRIDGE_REPO      GitHub owner/name (default: BananaIIya/termbridge)
#   TERMBRIDGE_APP_DIR   where releases are unpacked
#                        (default: ~/Library/Application Support/TermBridge/app)
#
# Needs Node.js 22.13+ and curl. Does not need Rust or sudo. curl does not set
# the quarantine attribute, so Gatekeeper does not block the ad-hoc signed
# binaries the way it would after a browser download.
#
# Everything runs inside main(), called on the last line, so a download cut off
# halfway through `curl | sh` runs nothing at all.

set -eu

main() {

REPO="${TERMBRIDGE_REPO:-BananaIIya/termbridge}"
VERSION="${TERMBRIDGE_VERSION:-latest}"
APP_DIR="${TERMBRIDGE_APP_DIR:-$HOME/Library/Application Support/TermBridge/app}"

die() { printf 'termbridge install: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "TermBridge supports macOS only."
# A shell running under Rosetta reports x86_64 from uname -m on Apple silicon;
# the hardware flag tells the truth either way.
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then
  ARCH=arm64
else
  case "$(uname -m)" in
    arm64) ARCH=arm64 ;;
    x86_64) ARCH=x64 ;;
    *) die "unsupported architecture $(uname -m)" ;;
  esac
fi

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
# Strict X.Y.Z[-pre]: the version becomes a directory name that is removed and
# replaced, so "..", "/" or an empty segment must never get through.
is_version() {
  printf '%s\n' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$'
}
is_version "$VERSION" || die "unexpected version '$VERSION'"

# APP_DIR is pruned below, so it must be a directory this script owns: never /,
# $HOME or one of its parents, and, when it already has contents, one that
# carries the marker written on first use.
MARKER=".termbridge-app"
case "$APP_DIR" in
  /) die "TERMBRIDGE_APP_DIR must not be /" ;;
  /*) ;;
  *) die "TERMBRIDGE_APP_DIR must be an absolute path" ;;
esac
APP_DIR="${APP_DIR%/}"
case "$HOME/" in
  "$APP_DIR"/*) die "TERMBRIDGE_APP_DIR must not be $HOME or a parent of it: $APP_DIR" ;;
esac
if [ -d "$APP_DIR" ] && [ ! -e "$APP_DIR/$MARKER" ] && [ -n "$(ls -A "$APP_DIR")" ]; then
  die "$APP_DIR is not empty and was not created by this installer; choose an empty TERMBRIDGE_APP_DIR"
fi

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

# SHA256SUMS ships in the same release as the tarball, so it only proves an
# intact download. With an authenticated GitHub CLI, also check that the
# release workflow built this tarball.
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  gh attestation verify "$TMP/$NAME.tar.gz" -R "$REPO" >/dev/null \
    || die "build provenance check failed for $NAME.tar.gz"
  printf 'Verified build provenance\n'
else
  printf 'Note: install and sign in to the GitHub CLI (gh) to also verify build provenance.\n'
fi

mkdir -p "$APP_DIR"
: > "$APP_DIR/$MARKER"
DEST="$APP_DIR/$VERSION"
rm -rf "$DEST.partial" "$DEST.old"
mkdir "$DEST.partial"
tar -xzf "$TMP/$NAME.tar.gz" -C "$DEST.partial" --strip-components 1
# Reinstalling the same version: existing launchers point at $DEST, so swap the
# new copy in with two renames and delete the old one only afterwards.
[ -e "$DEST" ] && mv "$DEST" "$DEST.old"
mv "$DEST.partial" "$DEST"
rm -rf "$DEST.old"

# Registers the LaunchAgent, copies the daemon and worker into the state
# directory, and writes the Codex (and Grok) MCP config. The launchers it writes
# point at $DEST, so keep it until the next upgrade. stdin is the piped script
# under `curl | sh`, so the installer must not read from it.
node "$DEST/dist/apps/cli/main.js" install </dev/null

# Keep this version and the one before it (open Codex chats may still be running
# an MCP server from the previous one); remove anything older.
# Only unpacked releases are candidates: a version-named directory that holds
# TermBridge's package.json. Anything else in APP_DIR is left alone.
ls -1t "$APP_DIR" | while IFS= read -r old; do
  is_version "$old" || continue
  [ -d "$APP_DIR/$old" ] && [ ! -L "$APP_DIR/$old" ] || continue
  grep -q '"name": "termbridge"' "$APP_DIR/$old/package.json" 2>/dev/null || continue
  printf '%s\n' "$old"
done | tail -n +3 | while IFS= read -r old; do
  rm -rf "${APP_DIR:?}/$old"
done

cat <<EOF

TermBridge $VERSION installed.

Add this line to ~/.zshrc, then open a new terminal:

  export PATH="\$HOME/Library/Application Support/TermBridge/bin:\$PATH"

Start a new Codex chat to load the MCP server, then check:

  termbridge doctor --project .
EOF
}

main "$@"

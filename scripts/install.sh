#!/bin/sh
# Install parlar for the current user: binaries, libmoonshine, models, harness plugins, the GNOME
# indicator and a systemd user service. Nothing here needs root.
#
#   scripts/install.sh            build, install, fetch models, enable the service
#   PREFIX=/opt/parlar scripts/install.sh
#   scripts/install.sh --no-service
#
# Build needs: cargo, a C toolchain, clang, and on Linux the PipeWire and ALSA headers
# (Debian/Ubuntu: libpipewire-0.3-dev libasound2-dev, Fedora: pipewire-devel alsa-lib-devel,
# Arch: pipewire alsa-lib). Fetching needs curl and tar.
set -eu

SERVICE=1
for a in "$@"; do
    case "$a" in
        --no-service) SERVICE=0 ;;
        *) echo "unknown option: $a" >&2; exit 2 ;;
    esac
done

ROOT=$(cd "$(dirname "$0")/.." && pwd)
PREFIX=${PREFIX:-$HOME/.local}
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
BIN=$PREFIX/bin
MARKET=$DATA/parlar/marketplace

cargo build --release --manifest-path "$ROOT/Cargo.toml"
T=$ROOT/target/release

install -d "$BIN"
install -m 755 "$T/parlar" "$T/parlard" "$BIN/"
[ -f "$T/parlar-overlay" ] && install -m 755 "$T/parlar-overlay" "$BIN/"
# macOS: libmoonshine is linked in and ONNX Runtime sits next to the binaries (or fetch installs it)
[ -f "$T/libonnxruntime.1.23.0.dylib" ] && install -m 644 "$T/libonnxruntime.1.23.0.dylib" "$BIN/"

# plugins: a local marketplace per harness. Harnesses copy a plugin into their own cache and drop
# symlinks on the way, so bin/parlar is a real copy.
plugin() {
    harness=$1 dst=$2
    rm -rf "$dst"
    mkdir -p "$dst"
    cp -R "$ROOT/plugin/$harness/." "$dst/"
    rm -rf "$dst/bin"
    mkdir "$dst/bin"
    install -m 755 "$T/parlar" "$dst/bin/parlar"
}
plugin claude "$MARKET/claude/parlar"
mkdir -p "$MARKET/claude/.claude-plugin"
cat > "$MARKET/claude/.claude-plugin/marketplace.json" <<JSON
{
  "name": "parlar",
  "owner": { "name": "parlar" },
  "plugins": [{ "name": "parlar", "source": "./parlar", "description": "Voice conversation mode" }]
}
JSON
plugin codex "$MARKET/codex/parlar"
mkdir -p "$MARKET/codex/.agents/plugins"
cat > "$MARKET/codex/.agents/plugins/marketplace.json" <<JSON
{
  "name": "parlar",
  "plugins": [{ "name": "parlar", "source": "./parlar" }]
}
JSON
# Muse and Antigravity install a plugin straight from a path, so no marketplace file is needed.
plugin muse "$MARKET/muse/parlar"
plugin antigravity "$MARKET/antigravity/parlar"
# OpenCode loads a local plugin directory directly and talks to parlard over its socket.
rm -rf "$MARKET/opencode/parlar"
mkdir -p "$MARKET/opencode/parlar"
cp -R "$ROOT/plugin/opencode/." "$MARKET/opencode/parlar/"

# libmoonshine (pinned, sha256 checked) and the models, into $DATA/parlar
"$BIN/parlard" fetch

if command -v gnome-shell >/dev/null 2>&1; then
    EXT=$DATA/gnome-shell/extensions/parlar@avifenesh
    rm -rf "$EXT"
    mkdir -p "$EXT"
    cp -R "$ROOT/shell/gnome/parlar@avifenesh/." "$EXT/"
fi

# systemd on Linux, launchd on macOS
if [ "$SERVICE" = 1 ] && { command -v systemctl >/dev/null 2>&1 || command -v launchctl >/dev/null 2>&1; }; then
    "$BIN/parlard" service
fi

cat <<MSG

parlar is installed in $PREFIX.

Claude Code:
  claude plugin marketplace add "$MARKET/claude"
  claude plugin install parlar@parlar
  parlar setup claude        (lets say run without a permission prompt)
  Status line (optional): set statusLine.command to "parlar status" with refreshInterval 1.

Codex:
  codex plugin marketplace add "$MARKET/codex"
  codex plugin add parlar@parlar
  Then trust the parlar hooks once from the hooks review prompt.

Muse:
  muse plugins install "$MARKET/muse/parlar" --scope user
  muse plugins approve parlar
  Approve any capability still listed as review_needed by: muse plugins inspect parlar
  Then start a new muse session and run /parlar:talk.

OpenCode:
  Add "$MARKET/opencode/parlar" to "plugins" in ~/.config/opencode/opencode.json,
  then run /parlar:talk (or /parlar to open the voice panel).

Antigravity:
  agy plugin install "$MARKET/antigravity/parlar"
  Then run the parlar-talk skill (or say "switch session" from another harness).

GNOME indicator (Wayland picks up new extensions after you log out and back in):
  gnome-extensions enable parlar@avifenesh

Devices: parlar ctl devices, then parlar ctl input <id> or parlar ctl output <id>.
MSG

#!/usr/bin/env bash
# BotDesk Linux desktop installer.
#
# Single source of truth for the "computer" that the computer-server runs in:
#   - src/computer-server/Dockerfile   (ACA Sandbox disk image, ACA dynamic session image)
#   - scripts/wsl-setup.ps1            (dedicated WSL2 distro "botdesk-computer")
#
# Installs: Xvfb + openbox (the desktop), x11vnc + noVNC + websockify (human debugging, off by default at runtime),
# xdotool + ImageMagick + scrot (pixel input/capture), fonts, xterm, Node.js, Playwright + Chromium (with system
# dependencies), the unprivileged `bot` user and the /workspace directory. LibreOffice is optional.
#
# Target: Ubuntu 24.04 (noble), run as root. Idempotent: safe to run again. Reads no secrets and writes none.
#
# Environment (all optional):
#   NODE_MAJOR=24              Node.js major version (official tarball, SHA-256 verified)
#   PLAYWRIGHT_VERSION=1.65.1  Must match the playwright version of the workspaces (scripts/build-computer-server.mjs checks)
#   BOT_USER=bot BOT_UID=10001 The unprivileged user that runs the desktop, the browser and every exec
#   INSTALL_ROOT=/opt/botdesk  Holds computer/ (server bundle + node_modules) and browsers/ (Playwright browsers)
#   WORKSPACE_DIR=/workspace   Files the bot may read and write
#   DATA_DIR=/var/lib/botdesk  Browser profile and server state
#   INSTALL_LIBREOFFICE=0|1    Office suite for document tasks (large; off by default)
#   INSTALL_TEST_TOOLS=0|1     tesseract-ocr, used by the opt-in live tests to read screenshots (off by default)
#   CLEAN_APT=0|1              Remove apt lists afterwards (the Dockerfile sets 1)
set -euo pipefail

NODE_MAJOR="${NODE_MAJOR:-24}"
PLAYWRIGHT_VERSION="${PLAYWRIGHT_VERSION:-1.65.1}"
BOT_USER="${BOT_USER:-bot}"
BOT_UID="${BOT_UID:-10001}"
INSTALL_ROOT="${INSTALL_ROOT:-/opt/botdesk}"
WORKSPACE_DIR="${WORKSPACE_DIR:-/workspace}"
DATA_DIR="${DATA_DIR:-/var/lib/botdesk}"
INSTALL_LIBREOFFICE="${INSTALL_LIBREOFFICE:-0}"
INSTALL_TEST_TOOLS="${INSTALL_TEST_TOOLS:-0}"
CLEAN_APT="${CLEAN_APT:-0}"

BROWSERS_DIR="${INSTALL_ROOT}/browsers"
COMPUTER_DIR="${INSTALL_ROOT}/computer"

log() { printf '\n==> %s\n' "$*"; }
warn() { printf 'install-desktop: warning: %s\n' "$*" >&2; }
die() { printf 'install-desktop: error: %s\n' "$*" >&2; exit 1; }

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  echo "Usage: [NODE_MAJOR=24 PLAYWRIGHT_VERSION=1.65.1 INSTALL_LIBREOFFICE=0 INSTALL_TEST_TOOLS=0 CLEAN_APT=0] install-desktop.sh"
  echo "Installs the BotDesk Linux desktop on Ubuntu 24.04 (run as root). See the header of this file for every setting."
  exit 0
fi

[ "$(id -u)" -eq 0 ] || die "run as root (inside the dedicated distro or the image build)."

if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  if [ "${ID:-}" != "ubuntu" ] || [ "${VERSION_ID:-}" != "24.04" ]; then
    warn "tested on Ubuntu 24.04; found ${PRETTY_NAME:-unknown}. Continuing."
  fi
fi

export DEBIAN_FRONTEND=noninteractive
export LC_ALL=C.UTF-8

apt_install() {
  apt-get -o Acquire::Retries=5 -o Dpkg::Options::=--force-confnew install -y --no-install-recommends "$@"
}

# ---------------------------------------------------------------------------------------------------------------------
log "System packages (desktop, input, capture, fonts, tools)"
apt-get -o Acquire::Retries=5 update
apt_install \
  ca-certificates libnss3-tools curl wget gnupg xz-utils unzip zip tar gzip git jq procps psmisc less nano python3 \
  xvfb openbox x11vnc novnc websockify \
  xdotool imagemagick scrot x11-utils x11-xserver-utils x11-apps xclip xsel wmctrl dbus-x11 xterm \
  fonts-liberation fonts-dejavu-core fonts-noto-color-emoji fonts-freefont-ttf

if [ "$INSTALL_LIBREOFFICE" = "1" ]; then
  log "LibreOffice (INSTALL_LIBREOFFICE=1)"
  apt_install libreoffice-writer libreoffice-calc libreoffice-impress
fi
if [ "$INSTALL_TEST_TOOLS" = "1" ]; then
  log "Test tools (INSTALL_TEST_TOOLS=1): tesseract-ocr"
  apt_install tesseract-ocr tesseract-ocr-eng
fi

# ---------------------------------------------------------------------------------------------------------------------
install_node() {
  if command -v node > /dev/null 2>&1 && [ "$(node --version | sed -E 's/^v([0-9]+)\..*/\1/')" = "$NODE_MAJOR" ]; then
    log "Node.js $(node --version) already installed"
    return
  fi
  log "Node.js ${NODE_MAJOR}.x (official tarball)"
  local arch
  case "$(uname -m)" in
    x86_64) arch="x64" ;;
    aarch64 | arm64) arch="arm64" ;;
    *) die "unsupported CPU architecture $(uname -m)" ;;
  esac
  local base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  local tmp
  tmp="$(mktemp -d)"
  curl -fsSL --retry 5 --retry-delay 2 "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  local file
  file="$(grep -E " node-v[0-9]+\.[0-9]+\.[0-9]+-linux-${arch}\.tar\.xz\$" "$tmp/SHASUMS256.txt" | awk '{print $2}' | head -n1)"
  [ -n "$file" ] || die "no linux-${arch} tarball listed in $base/SHASUMS256.txt"
  local expected
  expected="$(grep -E " ${file}\$" "$tmp/SHASUMS256.txt" | awk '{print $1}' | head -n1)"
  curl -fsSL --retry 5 --retry-delay 2 "$base/$file" -o "$tmp/$file"
  echo "${expected}  ${tmp}/${file}" | sha256sum -c - > /dev/null || die "SHA-256 mismatch for $file"
  tar -xJf "$tmp/$file" -C /usr/local --strip-components=1 --no-same-owner \
    --exclude='*/CHANGELOG.md' --exclude='*/LICENSE' --exclude='*/README.md'
  rm -rf "$tmp"
  log "Installed Node.js $(node --version), npm $(npm --version)"
}
install_node

# ---------------------------------------------------------------------------------------------------------------------
log "Unprivileged user '${BOT_USER}', /workspace, data directories"
if ! id -u "$BOT_USER" > /dev/null 2>&1; then
  if getent passwd "$BOT_UID" > /dev/null 2>&1; then
    useradd --create-home --shell /bin/bash --user-group "$BOT_USER"
  else
    useradd --create-home --shell /bin/bash --uid "$BOT_UID" --user-group "$BOT_USER"
  fi
fi
install -d -o "$BOT_USER" -g "$BOT_USER" -m 0755 "$WORKSPACE_DIR" "$DATA_DIR" /var/log/botdesk
# X's socket directory. In WSL2 /tmp/.X11-unix is a read-only WSLg mount; wsl-setup puts a tmpfs over it at boot
# (wsl.conf [boot] command), so a failure to prepare it here is not fatal.
install -d -m 1777 /tmp/.X11-unix 2> /dev/null || warn "/tmp/.X11-unix is not writable here (WSLg mount?); the distro boot command replaces it with a tmpfs"
install -d -m 0755 "$INSTALL_ROOT" "$COMPUTER_DIR"

# ---------------------------------------------------------------------------------------------------------------------
log "Playwright ${PLAYWRIGHT_VERSION} + Chromium (with system dependencies) in ${COMPUTER_DIR}"
cd "$COMPUTER_DIR"
if [ ! -f package.json ]; then
  printf '{"name":"botdesk-computer-runtime","private":true,"type":"module"}\n' > package.json
fi
npm install --omit=dev --no-audit --no-fund --no-save "playwright@${PLAYWRIGHT_VERSION}"
export PLAYWRIGHT_BROWSERS_PATH="$BROWSERS_DIR"
node node_modules/playwright/cli.js install --with-deps chromium
chmod -R a+rX "$BROWSERS_DIR" "$COMPUTER_DIR"

CHROMIUM_PATH="$(node --input-type=module -e "import('playwright').then((m) => console.log(m.chromium.executablePath()))")"
[ -x "$CHROMIUM_PATH" ] || die "Chromium was not installed (expected ${CHROMIUM_PATH})"

cat > /etc/profile.d/botdesk.sh << EOF
export PLAYWRIGHT_BROWSERS_PATH=${BROWSERS_DIR}
export DISPLAY=\${DISPLAY:-:99}
EOF

# ---------------------------------------------------------------------------------------------------------------------
log "Install manifest"
cat > "${INSTALL_ROOT}/installed.json" << EOF
{
  "installedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "ubuntu": "${VERSION_ID:-unknown}",
  "node": "$(node --version)",
  "playwright": "${PLAYWRIGHT_VERSION}",
  "chromium": "${CHROMIUM_PATH}",
  "botUser": "${BOT_USER}",
  "workspace": "${WORKSPACE_DIR}",
  "libreoffice": $([ "$INSTALL_LIBREOFFICE" = "1" ] && echo true || echo false),
  "testTools": $([ "$INSTALL_TEST_TOOLS" = "1" ] && echo true || echo false)
}
EOF
chmod 0644 "${INSTALL_ROOT}/installed.json"

if [ "$CLEAN_APT" = "1" ]; then
  log "Cleaning apt caches"
  apt-get clean
  rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*
fi

log "Done. Node $(node --version); Chromium at ${CHROMIUM_PATH}; user ${BOT_USER}; workspace ${WORKSPACE_DIR}."

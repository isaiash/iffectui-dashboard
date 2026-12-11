#!/usr/bin/env bash
# iffectui-dashboard installer for Linux (any distribution) and macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/isaiash/iffectui-dashboard/main/install.sh | bash
#
# It never calls a package manager and never needs root. It checks for git,
# uses your Node.js if it is new enough, and otherwise downloads the official
# Node.js build into your home directory. Then it clones the repository with
# its iffectui submodule, installs the npm packages, writes an
# `iffectui-dashboard` launcher and starts the dashboard in the background.
#
# Settings (environment variables):
#   IFFECTUI_DASHBOARD_DIR   where to clone       (default: ~/iffectui-dashboard)
#   IFFECTUI_DASHBOARD_REPO  repository to clone  (default: https://github.com/isaiash/iffectui-dashboard.git)
#   IFFECTUI_DASHBOARD_REF   branch or tag        (default: main)
#   IFFECTUI_NODE_MAJOR      Node.js major to download when needed (default: 24)
#   IFFECTUI_PREFIX          user-local prefix for Node.js and the launcher (default: ~/.local)
#   IFFECTUI_HOST            address the UI listens on (default: 127.0.0.1; 0.0.0.0 for your network)
#   IFFECTUI_PORT            UI port (default: 4173)
#   IFFECTUI_API_PORT        API port (default: 4174)
#   IFFECTUI_NO_START=1      install only, do not start

# Everything runs inside main(), so a partly downloaded script does nothing.
main() {
  set -euo pipefail

  local dir="${IFFECTUI_DASHBOARD_DIR:-$HOME/iffectui-dashboard}"
  local repo="${IFFECTUI_DASHBOARD_REPO:-https://github.com/isaiash/iffectui-dashboard.git}"
  local ref="${IFFECTUI_DASHBOARD_REF:-main}"
  local node_major="${IFFECTUI_NODE_MAJOR:-24}"
  local prefix="${IFFECTUI_PREFIX:-$HOME/.local}"
  local min_node=22
  local node_home="$prefix/share/iffectui-dashboard/node"

  say()  { printf '\033[1m==>\033[0m %s\n' "$*"; }
  warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
  die()  { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
  have() { command -v "$1" >/dev/null 2>&1; }

  fetch() { # fetch URL FILE
    if have curl; then curl -fsSL --retry 3 -o "$2" "$1"
    elif have wget; then wget -q -O "$2" "$1"
    else die "Neither curl nor wget is installed."
    fi
  }

  sha256() {
    if have sha256sum; then sha256sum "$1" | cut -d' ' -f1
    elif have shasum; then shasum -a 256 "$1" | cut -d' ' -f1
    else echo ""
    fi
  }

  node_ok() { # true when the node on PATH is >= min_node and npm exists
    have node && have npm || return 1
    local major
    major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    [ "$major" -ge "$min_node" ] 2>/dev/null
  }

  install_node() {
    local os arch libc="" base="https://nodejs.org/dist"
    case "$(uname -s)" in
      Linux) os=linux ;;
      Darwin) os=darwin ;;
      *) die "Unsupported OS $(uname -s). Install Node.js $min_node or newer yourself and run this again." ;;
    esac
    case "$(uname -m)" in
      x86_64 | amd64) arch=x64 ;;
      aarch64 | arm64) arch=arm64 ;;
      armv7l) arch=armv7l ;;
      ppc64le) arch=ppc64le ;;
      s390x) arch=s390x ;;
      *) die "Unsupported CPU $(uname -m). Install Node.js $min_node or newer yourself and run this again." ;;
    esac
    # musl systems (Alpine, Void musl, ...) need the unofficial musl builds.
    if [ "$os" = linux ] && { ldd --version 2>&1 | grep -qi musl || ls /lib/ld-musl-* >/dev/null 2>&1; }; then
      libc="-musl"
      base="https://unofficial-builds.nodejs.org/download/release"
      [ "$arch" = x64 ] || die "No prebuilt Node.js for musl on $arch. Install Node.js $min_node or newer yourself and run this again."
    fi

    local tmp; tmp="$(mktemp -d)"
    say "Looking up the latest Node.js $node_major.x"
    fetch "$base/latest-v$node_major.x/SHASUMS256.txt" "$tmp/SHASUMS256.txt"
    local file
    file="$(grep -oE "node-v[0-9.]+-$os-$arch$libc\.tar\.gz" "$tmp/SHASUMS256.txt" | head -n1)"
    [ -n "$file" ] || die "No Node.js $node_major build found for $os-$arch$libc."

    say "Downloading $file into $node_home"
    fetch "$base/latest-v$node_major.x/$file" "$tmp/$file"
    local expected actual
    expected="$(grep " $file\$" "$tmp/SHASUMS256.txt" | cut -d' ' -f1)"
    actual="$(sha256 "$tmp/$file")"
    if [ -z "$actual" ]; then warn "No sha256sum or shasum found; skipping the checksum check."
    elif [ "$expected" != "$actual" ]; then die "Checksum mismatch for $file."
    fi

    rm -rf "$node_home"
    mkdir -p "$node_home"
    tar -xzf "$tmp/$file" -C "$node_home" --strip-components=1
    rm -rf "$tmp"
    export PATH="$node_home/bin:$PATH"
    NODE_INSTALLED=1
  }

  # 1. Tools ---------------------------------------------------------------
  have git || die "git is required. Install it with your distribution's package manager and run this again."
  have tar || die "tar is required."

  NODE_INSTALLED=0
  if [ -x "$node_home/bin/node" ]; then export PATH="$node_home/bin:$PATH"; fi
  if node_ok; then
    say "Using Node.js $(node -v) at $(command -v node)"
  else
    have node && warn "Node.js $(node -v) is older than $min_node; installing a user-local copy."
    install_node
    node_ok || die "Node.js installation failed."
    say "Installed Node.js $(node -v)"
  fi

  # 2. Repository ----------------------------------------------------------
  if [ -d "$dir/.git" ]; then
    say "Updating $dir"
    git -C "$dir" fetch --quiet origin "$ref"
    git -C "$dir" checkout --quiet "$ref"
    git -C "$dir" pull --quiet --ff-only origin "$ref" || warn "Could not fast-forward $dir; keeping your local changes."
    git -C "$dir" submodule update --init --recursive
  elif [ -e "$dir" ]; then
    die "$dir exists and is not a git repository. Set IFFECTUI_DASHBOARD_DIR to another folder."
  else
    say "Cloning $repo into $dir"
    git clone --quiet --recurse-submodules --branch "$ref" "$repo" "$dir"
  fi

  # 3. Packages ------------------------------------------------------------
  say "Installing npm packages (this takes a minute)"
  mkdir -p "$dir/.data"
  if ! (cd "$dir" && npm ci --no-fund --no-audit --loglevel=error) > "$dir/.data/install.log" 2>&1; then
    tail -n 20 "$dir/.data/install.log" >&2
    die "npm ci failed. The full log is in $dir/.data/install.log"
  fi

  # 4. Launcher ------------------------------------------------------------
  mkdir -p "$prefix/bin"
  local launcher="$prefix/bin/iffectui-dashboard"
  local node_path=""
  if [ -x "$node_home/bin/node" ]; then node_path="$node_home/bin"; fi
  cat > "$launcher" <<LAUNCHER
#!/usr/bin/env bash
# iffectui-dashboard launcher (written by install.sh).
#   iffectui-dashboard [start]   start in the background and print the URL
#   iffectui-dashboard stop      stop it
#   iffectui-dashboard status    is it running?
#   iffectui-dashboard logs      follow the log
#   iffectui-dashboard run       run in the foreground (Ctrl-C to stop)
set -euo pipefail
DIR="$dir"
${node_path:+export PATH="$node_path:\$PATH"}
HOST="\${IFFECTUI_HOST:-127.0.0.1}"
PORT="\${IFFECTUI_PORT:-4173}"
export PORT_API="\${IFFECTUI_API_PORT:-4174}"
PIDFILE="\$DIR/.data/dashboard.pid"
LOG="\$DIR/.data/dashboard.log"
URL="http://\$HOST:\$PORT/"
[ "\$HOST" = "0.0.0.0" ] && URL="http://\$(hostname):\$PORT/"
mkdir -p "\$DIR/.data"

running() { [ -f "\$PIDFILE" ] && kill -0 "\$(cat "\$PIDFILE")" 2>/dev/null; }
up() { if command -v curl >/dev/null 2>&1; then curl -fs -o /dev/null "http://127.0.0.1:\$PORT/api/providers"; else wget -q -O /dev/null "http://127.0.0.1:\$PORT/api/providers"; fi; }

case "\${1:-start}" in
  start)
    if running; then echo "iffectui-dashboard is already running at \$URL"; exit 0; fi
    cd "\$DIR"
    UI_HOST="\$HOST" UI_PORT="\$PORT" PORT="\$PORT_API" API_PORT="\$PORT_API" nohup node scripts/dashboard-dev.mjs > "\$LOG" 2>&1 < /dev/null &
    echo \$! > "\$PIDFILE"
    for _ in \$(seq 1 90); do
      if up; then echo "iffectui-dashboard is running at \$URL"; exit 0; fi
      if ! running; then echo "iffectui-dashboard did not start. Last lines of \$LOG:" >&2; tail -n 20 "\$LOG" >&2; rm -f "\$PIDFILE"; exit 1; fi
      sleep 1
    done
    echo "iffectui-dashboard is still starting; see \$LOG" >&2 ;;
  stop)
    if running; then kill "\$(cat "\$PIDFILE")"; rm -f "\$PIDFILE"; echo "Stopped."; else rm -f "\$PIDFILE"; echo "Not running."; fi ;;
  restart) "\$0" stop >/dev/null; exec "\$0" start ;;
  status) if running && up; then echo "Running at \$URL"; elif running; then echo "Starting (see \$LOG)"; else echo "Not running."; exit 1; fi ;;
  logs) exec tail -f "\$LOG" ;;
  run) cd "\$DIR"; UI_HOST="\$HOST" UI_PORT="\$PORT" PORT="\$PORT_API" API_PORT="\$PORT_API" exec node scripts/dashboard-dev.mjs ;;
  *) echo "Usage: iffectui-dashboard [start|stop|restart|status|logs|run]" >&2; exit 2 ;;
esac
LAUNCHER
  chmod +x "$launcher"

  # 5. Start ---------------------------------------------------------------
  local started=""
  if [ "${IFFECTUI_NO_START:-0}" != 1 ]; then
    say "Starting the dashboard"
    "$launcher" restart >/dev/null 2>&1 || true
    if "$launcher" status >/dev/null 2>&1; then started=1; fi
  fi

  local cmd="iffectui-dashboard"
  case ":$PATH:" in *":$prefix/bin:"*) ;; *) cmd="$launcher" ;; esac
  local url="http://${IFFECTUI_HOST:-127.0.0.1}:${IFFECTUI_PORT:-4173}/"

  echo
  if [ -n "$started" ]; then
    printf '\033[1;32m✔ iffectui-dashboard is running at %s\033[0m\n' "$url"
  elif [ "${IFFECTUI_NO_START:-0}" = 1 ]; then
    printf '\033[1m✔ iffectui-dashboard is installed.\033[0m Start it with: %s\n' "$cmd"
  else
    printf '\033[33m! Installed, but the dashboard did not start.\033[0m See %s/.data/dashboard.log\n' "$dir"
  fi
  cat <<DONE

  Stop:     $cmd stop
  Start:    $cmd start
  Status:   $cmd status
  Logs:     $cmd logs

  Agents use your own subscriptions; sign in once with
  \`claude auth login\` (Claude) or \`npx codex login\` (ChatGPT).
  Installed in $dir
DONE
}

main "$@"

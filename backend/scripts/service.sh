#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
VENV_UVICORN="${BACKEND_DIR}/.venv/bin/uvicorn"
LOGS_DIR="${BACKEND_DIR}/logs"
LABEL="com.jobcopilot.backend"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"
GUI_DOMAIN="gui/$(id -u)"

HOST="$(grep -E '^HOST=' "${BACKEND_DIR}/.env" 2>/dev/null | cut -d= -f2- || true)"
PORT="$(grep -E '^PORT=' "${BACKEND_DIR}/.env" 2>/dev/null | cut -d= -f2- || true)"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8000}"
HEALTH_URL="http://${HOST}:${PORT}/health"

write_plist() {
  mkdir -p "${HOME}/Library/LaunchAgents" "${LOGS_DIR}"
  cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>WorkingDirectory</key>
  <string>${BACKEND_DIR}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${VENV_UVICORN}</string>
    <string>app:app</string>
    <string>--host</string>
    <string>${HOST}</string>
    <string>--port</string>
    <string>${PORT}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>DYLD_FALLBACK_LIBRARY_PATH</key>
    <string>/opt/homebrew/lib</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOGS_DIR}/backend.log</string>
  <key>StandardErrorPath</key>
  <string>${LOGS_DIR}/backend.log</string>
</dict>
</plist>
EOF
}

wait_for_health() {
  local tries=0
  while [[ $tries -lt 25 ]]; do
    if curl -fsS --max-time 1.5 "${HEALTH_URL}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.4
    tries=$((tries + 1))
  done
  return 1
}

ACTION="${1:-status}"

case "${ACTION}" in
  install)
    if [[ ! -x "${VENV_UVICORN}" ]]; then
      echo "ERROR: ${VENV_UVICORN} not found. Run: bash backend/scripts/setup.sh" >&2
      exit 1
    fi
    write_plist
    launchctl bootout "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    launchctl bootstrap "${GUI_DOMAIN}" "${PLIST_PATH}"
    launchctl kickstart -k "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    if wait_for_health; then
      echo "Installed and running: ${HEALTH_URL}"
    else
      echo "WARNING: LaunchAgent installed, but ${HEALTH_URL} did not respond yet. Check ${LOGS_DIR}/backend.log"
    fi
    ;;
  start|restart)
    if [[ ! -f "${PLIST_PATH}" ]]; then
      write_plist
    fi
    if [[ "${ACTION}" == "restart" ]]; then
      launchctl bootout "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
      launchctl bootstrap "${GUI_DOMAIN}" "${PLIST_PATH}"
    else
      launchctl bootstrap "${GUI_DOMAIN}" "${PLIST_PATH}" >/dev/null 2>&1 || true
    fi
    launchctl kickstart -k "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    if wait_for_health; then
      echo "Backend running at ${HEALTH_URL} (Ollama auto-start triggered)."
    else
      echo "WARNING: Backend did not respond yet. Check ${LOGS_DIR}/backend.log"
      exit 1
    fi
    ;;
  stop)
    launchctl bootout "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    # Stop local ollama serve process so RAM is freed on M2 (8GB).
    pkill -x ollama >/dev/null 2>&1 || true
    echo "Stopped ${LABEL} and local Ollama."
    ;;
  uninstall)
    launchctl bootout "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    rm -f "${PLIST_PATH}"
    echo "Uninstalled ${LABEL}."
    ;;
  status)
    if launchctl print "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1; then
      echo "LaunchAgent: loaded (${LABEL})"
    else
      echo "LaunchAgent: not loaded (${LABEL})"
    fi
    if curl -fsS --max-time 2 "${HEALTH_URL}" 2>/dev/null; then
      echo ""
    else
      echo "Health: unreachable (${HEALTH_URL})"
    fi
    ;;
  *)
    echo "Usage: $0 {install|start|restart|stop|status|uninstall}" >&2
    exit 1
    ;;
esac

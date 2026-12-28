#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
VENV_DIR="${BACKEND_DIR}/.venv"

if [[ ! -d "${VENV_DIR}" ]]; then
  echo "ERROR: Virtual environment not found. Run: bash backend/scripts/setup.sh"
  exit 1
fi

export DYLD_FALLBACK_LIBRARY_PATH="/opt/homebrew/lib:${DYLD_FALLBACK_LIBRARY_PATH:-}"

HOST="$(grep -E '^HOST=' "${BACKEND_DIR}/.env" 2>/dev/null | cut -d= -f2- || true)"
PORT="$(grep -E '^PORT=' "${BACKEND_DIR}/.env" 2>/dev/null | cut -d= -f2- || true)"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8000}"

if curl -fsS --max-time 1.5 "http://${HOST}:${PORT}/health" >/dev/null 2>&1; then
  echo "Backend is already running at http://${HOST}:${PORT} (managed by LaunchAgent or another process)."
  echo "To restart cleanly: bash backend/scripts/service.sh restart"
  exit 0
fi

cd "${BACKEND_DIR}"
# shellcheck disable=SC1091
source "${VENV_DIR}/bin/activate"
exec uvicorn app:app --host "${HOST}" --port "${PORT}"

#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
VENV_DIR="${BACKEND_DIR}/.venv"

echo "==> Setting up Job Application Copilot backend in ${BACKEND_DIR}"

if [[ "$(uname -s)" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
  if brew list pango >/dev/null 2>&1; then
    echo "==> Homebrew pango already installed."
  else
    echo "==> Installing Homebrew pango (required by WeasyPrint on Apple Silicon)..."
    HOMEBREW_NO_AUTO_UPDATE=1 brew install pango <<< "y"
  fi
fi

PYTHON_BIN="${PYTHON_BIN:-python3}"
echo "==> Using Python: $(${PYTHON_BIN} --version)"

if [[ ! -d "${VENV_DIR}" ]]; then
  echo "==> Creating virtual environment at ${VENV_DIR}"
  "${PYTHON_BIN}" -m venv "${VENV_DIR}"
fi

# shellcheck disable=SC1091
source "${VENV_DIR}/bin/activate"
python -m pip install --upgrade pip
pip install -r "${BACKEND_DIR}/requirements.txt"

if [[ ! -f "${BACKEND_DIR}/.env" && -f "${BACKEND_DIR}/.env.example" ]]; then
  cp "${BACKEND_DIR}/.env.example" "${BACKEND_DIR}/.env"
  echo "==> Created backend/.env from .env.example"
fi

if [[ ! -f "${BACKEND_DIR}/data/master_resume.json" && -f "${BACKEND_DIR}/data/master_resume.example.json" ]]; then
  cp "${BACKEND_DIR}/data/master_resume.example.json" "${BACKEND_DIR}/data/master_resume.json"
  echo "==> Created backend/data/master_resume.json from master_resume.example.json"
fi

mkdir -p "${BACKEND_DIR}/output" "${BACKEND_DIR}/data/uploads" "${BACKEND_DIR}/logs"

export DYLD_FALLBACK_LIBRARY_PATH="/opt/homebrew/lib:${DYLD_FALLBACK_LIBRARY_PATH:-}"

echo "==> Verifying core Python imports (weasyprint, pypdf, docx, sentence_transformers)..."
python -c "import weasyprint, pypdf, docx, multipart, sentence_transformers, fastapi, jinja2; print('Imports OK:', weasyprint.__version__)"

ROOT_DIR="$(cd "${BACKEND_DIR}/.." && pwd)"
if [[ "$(uname -s)" == "Darwin" ]]; then
  if [[ -f "${ROOT_DIR}/scripts/build_macos_app.sh" ]]; then
    bash "${ROOT_DIR}/scripts/build_macos_app.sh"
  fi
  if [[ -f "${BACKEND_DIR}/scripts/service.sh" ]]; then
    echo "==> Installing & starting background service (auto-starts FastAPI + Ollama + local model)..."
    bash "${BACKEND_DIR}/scripts/service.sh" install
  fi
fi

echo "==> Setup complete!"
echo "    - Backend & Ollama auto-start in the background via LaunchAgent (no run.sh needed)."
echo "    - Double-click JobCopilot.app to monitor or stop/start the server from your macOS menu bar."
echo "    - Upload your original resume directly inside the Chrome Extension Side Panel."

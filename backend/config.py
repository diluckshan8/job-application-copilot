"""Application configuration loaded from environment and .env."""

from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

BACKEND_DIR: Path = Path(__file__).resolve().parent
load_dotenv(BACKEND_DIR / ".env")

DATA_DIR: Path = BACKEND_DIR / "data"
MASTER_RESUME_PATH: Path = DATA_DIR / "master_resume.json"
SQLITE_PATH: Path = DATA_DIR / "applications.sqlite"
TEMPLATES_DIR: Path = BACKEND_DIR / "templates"
OUTPUT_DIR: Path = BACKEND_DIR / "output"
UPLOADS_DIR: Path = DATA_DIR / "uploads"
LOGS_DIR: Path = BACKEND_DIR / "logs"

HOST: str = os.getenv("HOST", "127.0.0.1")
PORT: int = int(os.getenv("PORT", "8000"))

OLLAMA_BASE_URL: str = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434").rstrip("/")
OLLAMA_MODEL: str = os.getenv("OLLAMA_MODEL", "qwen2.5-coder:1.5b")
OLLAMA_TIMEOUT_SECONDS: float = float(os.getenv("OLLAMA_TIMEOUT_SECONDS", "120"))


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() not in {"0", "false", "no", "off"}


AUTO_START_OLLAMA: bool = _env_bool("AUTO_START_OLLAMA", True)
AUTO_PULL_MODEL: bool = _env_bool("AUTO_PULL_MODEL", True)

EMBEDDING_MODEL: str = os.getenv("EMBEDDING_MODEL", "all-MiniLM-L6-v2")
# Default to CPU on Apple Silicon 8GB unified memory to avoid reserving large MPS buffers alongside Ollama.
EMBEDDING_DEVICE: str = os.getenv("EMBEDDING_DEVICE", "cpu")


def _resolve_backend_path(raw_path: str) -> Path:
    candidate = Path(raw_path).expanduser()
    if candidate.is_absolute():
        return candidate
    return (BACKEND_DIR / candidate).resolve()


GMAIL_CREDENTIALS_PATH: Path = _resolve_backend_path(
    os.getenv("GMAIL_CREDENTIALS_PATH", "credentials.json")
)
GMAIL_TOKEN_PATH: Path = _resolve_backend_path(
    os.getenv("GMAIL_TOKEN_PATH", "token.json")
)

CHROME_EXTENSION_ID: str = os.getenv("CHROME_EXTENSION_ID", "").strip()
PUBLIC_BASE_URL: str = f"http://{HOST}:{PORT}"

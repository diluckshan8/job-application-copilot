"""Automatic local Ollama daemon launcher and background model puller."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
from typing import Any

import httpx

from config import (
    AUTO_PULL_MODEL,
    AUTO_START_OLLAMA,
    LOGS_DIR,
    OLLAMA_BASE_URL,
    OLLAMA_MODEL,
)

_LOCK = threading.Lock()
_STATE: dict[str, Any] = {
    "pull_in_progress": False,
    "pull_status": "",
    "pull_percent": None,
    "last_error": None,
    "auto_started_server": False,
}
_PULL_THREAD: threading.Thread | None = None
_BOOTSTRAP_THREAD: threading.Thread | None = None


def _find_ollama_binary() -> str | None:
    """Locate the ollama CLI binary across standard macOS install paths."""
    found = shutil.which("ollama")
    if found:
        return found
    for candidate in ("/opt/homebrew/bin/ollama", "/usr/local/bin/ollama"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def _probe_tags(timeout: float = 1.5) -> tuple[bool, list[str]]:
    """Query Ollama /api/tags and return (reachable, installed_model_names)."""
    try:
        with httpx.Client(timeout=timeout) as client:
            resp = client.get(f"{OLLAMA_BASE_URL}/api/tags")
            if resp.status_code != 200:
                return False, []
            data = resp.json()
            models = [str(m.get("name", "")) for m in data.get("models", []) if m.get("name")]
            return True, models
    except Exception:
        return False, []


def _is_model_present(available_models: list[str], target_model: str = OLLAMA_MODEL) -> bool:
    if not target_model:
        return False
    base = target_model.split(":")[0]
    for name in available_models:
        if name == target_model:
            return True
        if ":" not in target_model and name == f"{base}:latest":
            return True
        if name.startswith(f"{target_model}:"):
            return True
    return False


def _set_state(**updates: Any) -> None:
    with _LOCK:
        _STATE.update(updates)


def ensure_server_running(timeout_seconds: float = 8.0, force: bool = False) -> bool:
    """Ensure local `ollama serve` is reachable, launching it if allowed."""
    reachable, _ = _probe_tags(timeout=1.5)
    if reachable:
        return True

    if not force and (not AUTO_START_OLLAMA or os.getenv("PYTEST_CURRENT_TEST")):
        return False

    ollama_bin = _find_ollama_binary()
    if not ollama_bin:
        _set_state(last_error="Ollama binary not found. Install Ollama via Homebrew or ollama.com.")
        return False

    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    log_path = LOGS_DIR / "ollama.log"
    # Rotate ollama.log if it exceeds 256 KB so logs never grow indefinitely.
    mode = "wb" if (log_path.exists() and log_path.stat().st_size > 256 * 1024) else "ab"
    env = {**os.environ, "OLLAMA_KEEP_ALIVE": "5m"}

    try:
        with open(log_path, mode) as log_file:
            subprocess.Popen(
                [ollama_bin, "serve"],
                stdin=subprocess.DEVNULL,
                stdout=log_file,
                stderr=log_file,
                start_new_session=True,
                env=env,
            )
        _set_state(auto_started_server=True, last_error=None)
    except Exception as exc:
        _set_state(last_error=f"Failed to start ollama serve: {exc}")
        return False

    deadline = time.monotonic() + max(1.0, timeout_seconds)
    while time.monotonic() < deadline:
        reachable, _ = _probe_tags(timeout=1.0)
        if reachable:
            return True
        time.sleep(0.4)

    _set_state(last_error=f"Started ollama serve, but {OLLAMA_BASE_URL} did not respond in time.")
    return False


def _pull_model_worker(model_name: str) -> None:
    """Stream POST /api/pull in a background thread and track download percentage."""
    try:
        _set_state(
            pull_in_progress=True,
            pull_status=f"Starting download for {model_name}...",
            pull_percent=0.0,
            last_error=None,
        )
        with httpx.Client(timeout=None) as client:
            with client.stream(
                "POST",
                f"{OLLAMA_BASE_URL}/api/pull",
                json={"name": model_name, "stream": True},
            ) as response:
                if response.status_code != 200:
                    body = response.read().decode("utf-8", errors="replace")[:300]
                    _set_state(
                        pull_in_progress=False,
                        pull_status="",
                        pull_percent=None,
                        last_error=f"Ollama pull failed (HTTP {response.status_code}): {body}",
                    )
                    return

                for raw_line in response.iter_lines():
                    if not raw_line:
                        continue
                    try:
                        event = json.loads(raw_line)
                    except json.JSONDecodeError:
                        continue

                    if event.get("error"):
                        _set_state(
                            pull_in_progress=False,
                            pull_status="",
                            pull_percent=None,
                            last_error=str(event["error"]),
                        )
                        return

                    status_text = str(event.get("status", "")).strip()
                    completed = event.get("completed")
                    total = event.get("total")
                    percent: float | None = None
                    if isinstance(completed, (int, float)) and isinstance(total, (int, float)) and total > 0:
                        percent = round(min(100.0, max(0.0, (completed / total) * 100.0)), 1)

                    updates: dict[str, Any] = {"pull_status": status_text}
                    if percent is not None:
                        updates["pull_percent"] = percent
                    _set_state(**updates)

        _set_state(
            pull_in_progress=False,
            pull_status="ready",
            pull_percent=100.0,
            last_error=None,
        )
    except Exception as exc:
        _set_state(
            pull_in_progress=False,
            pull_status="",
            pull_percent=None,
            last_error=f"Model download error: {exc}",
        )


def ensure_model_pulled_async(force: bool = False) -> None:
    """Kick off a single background pull if the configured model is not yet installed."""
    global _PULL_THREAD
    if not force and (not AUTO_PULL_MODEL or os.getenv("PYTEST_CURRENT_TEST")):
        return

    reachable, models = _probe_tags(timeout=1.5)
    if not reachable:
        return
    if _is_model_present(models, OLLAMA_MODEL):
        _set_state(pull_in_progress=False, pull_status="ready", last_error=None)
        return

    with _LOCK:
        if _PULL_THREAD is not None and _PULL_THREAD.is_alive():
            return
        _STATE["pull_in_progress"] = True
        _STATE["pull_status"] = f"Queued download for {OLLAMA_MODEL}..."
        _STATE["pull_percent"] = 0.0
        _STATE["last_error"] = None
        _PULL_THREAD = threading.Thread(
            target=_pull_model_worker,
            args=(OLLAMA_MODEL,),
            daemon=True,
            name="ollama-model-pull",
        )
        _PULL_THREAD.start()


def startup() -> None:
    """Non-blocking startup hook that launches Ollama and pulls the model in the background."""
    global _BOOTSTRAP_THREAD
    if os.getenv("PYTEST_CURRENT_TEST"):
        return

    def _bootstrap() -> None:
        if ensure_server_running(timeout_seconds=10.0):
            ensure_model_pulled_async()

    with _LOCK:
        if _BOOTSTRAP_THREAD is not None and _BOOTSTRAP_THREAD.is_alive():
            return
        _BOOTSTRAP_THREAD = threading.Thread(
            target=_bootstrap,
            daemon=True,
            name="ollama-bootstrap",
        )
        _BOOTSTRAP_THREAD.start()


def get_status() -> dict[str, Any]:
    """Return live Ollama reachability, installed models, and background pull progress."""
    reachable, models = _probe_tags(timeout=2.0)
    installed = _is_model_present(models, OLLAMA_MODEL) if reachable else False
    with _LOCK:
        snapshot = dict(_STATE)
    return {
        "ollama_reachable": reachable,
        "ollama_base_url": OLLAMA_BASE_URL,
        "configured_model": OLLAMA_MODEL,
        "model_installed": installed,
        "available_models": models,
        "pull_in_progress": bool(snapshot["pull_in_progress"]),
        "pull_status": str(snapshot["pull_status"]),
        "pull_percent": snapshot["pull_percent"],
        "last_error": snapshot["last_error"],
        "auto_started_server": bool(snapshot["auto_started_server"]),
    }

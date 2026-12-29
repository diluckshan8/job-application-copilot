"""Local SQLite storage for tracking tailored job applications."""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from config import OUTPUT_DIR, SQLITE_PATH

MAX_STORED_APPLICATIONS: int = 5


def _connect(db_path: Path = SQLITE_PATH) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    return conn


def init_db(db_path: Path = SQLITE_PATH) -> None:
    """Create the applications table if it does not already exist."""
    with _connect(db_path) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS applications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                company TEXT NOT NULL,
                role TEXT NOT NULL,
                url TEXT NOT NULL DEFAULT '',
                recruiter_email TEXT NOT NULL DEFAULT '',
                apply_type TEXT NOT NULL DEFAULT 'Unknown',
                created_at TEXT NOT NULL,
                ats_before REAL NOT NULL,
                ats_after REAL NOT NULL,
                status TEXT NOT NULL DEFAULT 'tailored',
                resume_pdf_path TEXT NOT NULL,
                cover_letter_pdf_path TEXT NOT NULL
            )
            """
        )
        conn.commit()


def prune_old_applications(
    *,
    keep: int = MAX_STORED_APPLICATIONS,
    db_path: Path = SQLITE_PATH,
    output_dir: Path | None = None,
) -> None:
    """Keep only the most recent `keep` applications in SQLite and remove orphaned output PDFs."""
    keep_n = max(1, int(keep))
    with _connect(db_path) as conn:
        conn.execute(
            """
            DELETE FROM applications
            WHERE id NOT IN (
                SELECT id FROM applications ORDER BY id DESC LIMIT ?
            )
            """,
            (keep_n,),
        )
        kept_rows = conn.execute(
            "SELECT resume_pdf_path, cover_letter_pdf_path FROM applications ORDER BY id DESC LIMIT ?",
            (keep_n,),
        ).fetchall()
        conn.commit()

    if output_dir is not None and output_dir.is_dir():
        kept_names: set[str] = set()
        for row in kept_rows:
            for col in ("resume_pdf_path", "cover_letter_pdf_path"):
                val = row[col]
                if val:
                    kept_names.add(Path(str(val)).name)
        for pdf_file in output_dir.glob("*.pdf"):
            if pdf_file.name not in kept_names:
                try:
                    pdf_file.unlink()
                except OSError:
                    pass


def log_application(
    *,
    company: str,
    role: str,
    url: str,
    recruiter_email: str,
    apply_type: str,
    ats_before: float,
    ats_after: float,
    status: str,
    resume_pdf_path: str,
    cover_letter_pdf_path: str,
    db_path: Path = SQLITE_PATH,
    output_dir: Path | None = None,
) -> int:
    """Insert a new tailored application row, prune older rows/PDFs beyond last 5, and return ID."""
    init_db(db_path)
    created_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with _connect(db_path) as conn:
        cursor = conn.execute(
            """
            INSERT INTO applications (
                company, role, url, recruiter_email, apply_type,
                created_at, ats_before, ats_after, status,
                resume_pdf_path, cover_letter_pdf_path
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                company,
                role,
                url,
                recruiter_email,
                apply_type,
                created_at,
                round(float(ats_before), 1),
                round(float(ats_after), 1),
                status,
                resume_pdf_path,
                cover_letter_pdf_path,
            ),
        )
        conn.commit()
        app_id = int(cursor.lastrowid)

    effective_output = output_dir if output_dir is not None else (OUTPUT_DIR if db_path == SQLITE_PATH else None)
    prune_old_applications(keep=MAX_STORED_APPLICATIONS, db_path=db_path, output_dir=effective_output)
    return app_id


def update_application_status(
    app_id: int,
    status: str,
    recruiter_email: str | None = None,
    db_path: Path = SQLITE_PATH,
) -> None:
    """Update status (and optionally recruiter email) for a tracked application."""
    init_db(db_path)
    with _connect(db_path) as conn:
        if recruiter_email is not None:
            conn.execute(
                "UPDATE applications SET status = ?, recruiter_email = ? WHERE id = ?",
                (status, recruiter_email, app_id),
            )
        else:
            conn.execute(
                "UPDATE applications SET status = ? WHERE id = ?",
                (status, app_id),
            )
        conn.commit()


def list_applications(limit: int = MAX_STORED_APPLICATIONS, db_path: Path = SQLITE_PATH) -> list[dict[str, Any]]:
    """Return the most recently logged applications (capped to MAX_STORED_APPLICATIONS)."""
    init_db(db_path)
    safe_limit = max(1, min(int(limit), MAX_STORED_APPLICATIONS))
    with _connect(db_path) as conn:
        rows = conn.execute(
            """
            SELECT id, company, role, url, recruiter_email, apply_type,
                   created_at, ats_before, ats_after, status,
                   resume_pdf_path, cover_letter_pdf_path
            FROM applications
            ORDER BY id DESC
            LIMIT ?
            """,
            (safe_limit,),
        ).fetchall()
    return [dict(row) for row in rows]

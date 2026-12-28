"""Local SQLite storage for tracking tailored job applications."""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from config import SQLITE_PATH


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
) -> int:
    """Insert a new tailored application row and return its ID."""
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
        return int(cursor.lastrowid)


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


def list_applications(limit: int = 50, db_path: Path = SQLITE_PATH) -> list[dict[str, Any]]:
    """Return the most recently logged applications."""
    init_db(db_path)
    safe_limit = max(1, min(int(limit), 200))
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

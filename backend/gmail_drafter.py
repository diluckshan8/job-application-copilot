"""Google Gmail API OAuth2 draft creator (never auto-sends)."""

from __future__ import annotations

import base64
import os
from email.message import EmailMessage
from pathlib import Path
from typing import Any

from config import GMAIL_CREDENTIALS_PATH, GMAIL_TOKEN_PATH, OUTPUT_DIR

# Least-privilege scope needed solely to create drafts (never deletes or reads inbox).
SCOPES: list[str] = ["https://www.googleapis.com/auth/gmail.compose"]
DRAFTS_URL: str = "https://mail.google.com/mail/u/0/#drafts"


class GmailConfigError(RuntimeError):
    """Raised when Gmail OAuth2 credentials or output attachments are missing/invalid."""


def _resolve_output_pdf(filename: str, output_dir: Path = OUTPUT_DIR) -> Path:
    """Resolve a PDF filename strictly inside OUTPUT_DIR to prevent path traversal."""
    if Path(filename).name != filename or not filename.lower().endswith(".pdf"):
        raise GmailConfigError(f"Invalid attachment filename: '{filename}'.")
    resolved_dir = output_dir.resolve()
    resolved_file = (resolved_dir / filename).resolve()
    if resolved_file.parent != resolved_dir or not resolved_file.is_file():
        raise GmailConfigError(f"Attachment PDF not found: '{filename}'.")
    return resolved_file


def _build_gmail_service(
    credentials_path: Path = GMAIL_CREDENTIALS_PATH,
    token_path: Path = GMAIL_TOKEN_PATH,
) -> Any:
    """Load/refresh OAuth2 token or run desktop InstalledAppFlow, saving token with 0600 perms."""
    from google.auth.transport.requests import Request
    from google.oauth2.credentials import Credentials
    from google_auth_oauthlib.flow import InstalledAppFlow
    from googleapiclient.discovery import build

    creds: Credentials | None = None
    if token_path.exists():
        creds = Credentials.from_authorized_user_file(str(token_path), SCOPES)

    if not creds or not creds.valid:
        if creds and creds.expired and creds.refresh_token:
            creds.refresh(Request())
        else:
            if not credentials_path.exists():
                raise GmailConfigError(
                    f"Missing Gmail OAuth2 credentials at '{credentials_path}'. "
                    "Follow the Google Cloud OAuth setup steps in README.md to download credentials.json."
                )
            flow = InstalledAppFlow.from_client_secrets_file(str(credentials_path), SCOPES)
            creds = flow.run_local_server(port=0)

        token_path.parent.mkdir(parents=True, exist_ok=True)
        token_path.write_text(creds.to_json(), encoding="utf-8")
        try:
            os.chmod(token_path, 0o600)
        except OSError:
            pass

    return build("gmail", "v1", credentials=creds, cache_discovery=False)


def create_gmail_draft(
    *,
    recipient_email: str,
    subject: str,
    cover_letter_body: str,
    resume_pdf_filename: str,
    cover_letter_pdf_filename: str,
    output_dir: Path = OUTPUT_DIR,
    credentials_path: Path = GMAIL_CREDENTIALS_PATH,
    token_path: Path = GMAIL_TOKEN_PATH,
    service: Any | None = None,
) -> dict[str, str]:
    """Create a Gmail Draft with both PDFs attached. Never calls send()."""
    resume_path = _resolve_output_pdf(resume_pdf_filename, output_dir=output_dir)
    cover_letter_path = _resolve_output_pdf(cover_letter_pdf_filename, output_dir=output_dir)

    gmail_service = service or _build_gmail_service(
        credentials_path=credentials_path,
        token_path=token_path,
    )

    message = EmailMessage()
    if recipient_email.strip():
        message["To"] = recipient_email.strip()
    message["Subject"] = subject.strip()
    message.set_content(cover_letter_body.strip())

    for pdf_path in (resume_path, cover_letter_path):
        message.add_attachment(
            pdf_path.read_bytes(),
            maintype="application",
            subtype="pdf",
            filename=pdf_path.name,
        )

    raw_b64 = base64.urlsafe_b64encode(message.as_bytes()).decode("ascii")
    draft = (
        gmail_service.users()
        .drafts()
        .create(userId="me", body={"message": {"raw": raw_b64}})
        .execute()
    )
    draft_id = str(draft.get("id", ""))
    return {
        "draft_id": draft_id,
        "draft_url": DRAFTS_URL,
        "recipient_email": recipient_email.strip(),
        "subject": subject.strip(),
    }

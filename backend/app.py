"""Local FastAPI server for Job Application Copilot."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator
from urllib.parse import quote

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

import ollama_manager
from ats_engine import tailor_and_score
from config import (
    CHROME_EXTENSION_ID,
    HOST,
    LOGS_DIR,
    MASTER_RESUME_PATH,
    OUTPUT_DIR,
    PORT,
    PUBLIC_BASE_URL,
    UPLOADS_DIR,
)
from db import (
    MAX_STORED_APPLICATIONS,
    init_db,
    list_applications,
    log_application,
    prune_old_applications,
    update_application_status,
)
from gmail_drafter import GmailConfigError, create_gmail_draft
from models import (
    ApplicationRecord,
    GmailDraftRequest,
    GmailDraftResponse,
    MasterResumeInfo,
    ResumeUploadResponse,
    TailorRequest,
    TailorResponse,
)
from pdf_builder import build_cover_letter_pdf, build_resume_pdf
from resume_parser import (
    ResumeParseError,
    parse_and_save_master_resume,
    summarize_master_resume,
)


def _trim_log_files(logs_dir: Path, max_bytes: int = 256 * 1024) -> None:
    """Keep backend/ollama log files bounded so disk usage never grows indefinitely."""
    if not logs_dir.is_dir():
        return
    for log_file in logs_dir.glob("*.log"):
        try:
            size = log_file.stat().st_size
            if size > max_bytes:
                tail = log_file.read_bytes()[-(max_bytes // 2) :]
                log_file.write_bytes(tail)
        except OSError:
            pass


def _prune_old_uploads(uploads_dir: Path, keep: int = 1) -> None:
    """Keep only the latest `keep` uploaded source resume file(s)."""
    if not uploads_dir.is_dir():
        return
    files = sorted(
        (p for p in uploads_dir.iterdir() if p.is_file()),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for stale in files[keep:]:
        try:
            stale.unlink()
        except OSError:
            pass


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Initialize SQLite DB, prune old records/files/logs, and start local Ollama in background."""
    init_db()
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    prune_old_applications(keep=MAX_STORED_APPLICATIONS, output_dir=OUTPUT_DIR)
    _prune_old_uploads(UPLOADS_DIR, keep=1)
    _trim_log_files(LOGS_DIR)
    ollama_manager.startup()
    yield


app = FastAPI(
    title="Job Application Copilot Backend",
    version="1.0.0",
    description="Local-first ATS scoring, resume/cover letter PDF generation, and Gmail drafting.",
    lifespan=lifespan,
)

# Strictly restrict CORS to Chrome extension origin(s) and localhost.
if CHROME_EXTENSION_ID:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            f"chrome-extension://{CHROME_EXTENSION_ID}",
            "http://127.0.0.1:8000",
            "http://localhost:8000",
        ],
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type"],
    )
else:
    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=r"^(chrome-extension://[a-z]{32}|http://127\.0\.0\.1(:\d+)?|http://localhost(:\d+)?)$",
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type"],
    )


def _load_master_resume() -> dict[str, Any]:
    path = MASTER_RESUME_PATH
    if not path.is_file():
        example_path = path.parent / "master_resume.example.json"
        if example_path.is_file():
            path = example_path
        else:
            raise HTTPException(
                status_code=500,
                detail=f"Master resume not found at '{MASTER_RESUME_PATH}'.",
            )
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise HTTPException(
            status_code=500,
            detail=f"Invalid JSON in master_resume.json: {exc}",
        ) from exc
    if not isinstance(data, dict):
        raise HTTPException(status_code=500, detail="master_resume.json must be a JSON object.")
    return data


@app.get("/health")
async def health() -> dict[str, Any]:
    """Check FastAPI health, Ollama reachability, and background model download status."""
    status = ollama_manager.get_status()
    return {"status": "ok", **status}


@app.post("/ollama/ensure")
def ensure_ollama() -> dict[str, Any]:
    """Launch local Ollama server if stopped and start pulling configured model if missing."""
    started = ollama_manager.ensure_server_running(timeout_seconds=8.0, force=True)
    if started:
        ollama_manager.ensure_model_pulled_async(force=True)
    return {"status": "ok", **ollama_manager.get_status()}


@app.get("/master-resume", response_model=MasterResumeInfo)
def get_master_resume_info() -> MasterResumeInfo:
    """Return summary metadata for the active master_resume.json profile."""
    resume = _load_master_resume()
    return MasterResumeInfo(**summarize_master_resume(resume))


@app.post("/upload-resume", response_model=ResumeUploadResponse)
async def upload_resume(file: UploadFile = File(...)) -> ResumeUploadResponse:
    """Parse an uploaded resume (PDF, DOCX, TXT, MD, or JSON) into master_resume.json."""
    raw_bytes = await file.read()
    filename = file.filename or "resume.pdf"
    try:
        structured, parser_mode, warnings = parse_and_save_master_resume(filename, raw_bytes)
    except ResumeParseError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to parse resume: {exc}") from exc

    return ResumeUploadResponse(
        parser_mode=parser_mode,
        warnings=warnings,
        profile=MasterResumeInfo(**summarize_master_resume(structured)),
    )


@app.post("/analyze-and-tailor", response_model=TailorResponse)
def analyze_and_tailor(payload: TailorRequest) -> TailorResponse:
    """Analyze JD, tailor master resume & cover letter, render verified PDFs, and log to SQLite."""
    master_resume = _load_master_resume()

    result = tailor_and_score(
        master_resume=master_resume,
        jd_text=payload.jd_text.strip(),
        title=payload.title.strip(),
        company=payload.company.strip(),
        url=payload.url.strip(),
    )

    tailored_resume: dict[str, Any] = result["tailored_resume"]
    cover_letter_text: str = result["cover_letter_text"]
    warnings: list[str] = list(result["warnings"])

    resume_path, resume_verification = build_resume_pdf(
        resume=tailored_resume,
        company=payload.company.strip(),
        title=payload.title.strip(),
        output_dir=OUTPUT_DIR,
        max_pages=2,
    )
    cover_letter_path, cover_letter_verification = build_cover_letter_pdf(
        resume=tailored_resume,
        company=payload.company.strip(),
        title=payload.title.strip(),
        cover_letter_text=cover_letter_text,
        output_dir=OUTPUT_DIR,
        max_pages=1,
    )

    if not resume_verification.within_page_limit:
        warnings.append(
            f"Resume exceeded 2 pages ({resume_verification.page_count} pages). Trim master_resume.json entries."
        )
    if not resume_verification.all_links_preserved:
        warnings.append("One or more resume hyperlinks could not be verified in the final PDF.")
    if not cover_letter_verification.within_page_limit:
        warnings.append(
            f"Cover letter exceeded 1 page ({cover_letter_verification.page_count} pages)."
        )

    app_id = log_application(
        company=payload.company.strip(),
        role=payload.title.strip(),
        url=payload.url.strip(),
        recruiter_email=payload.recruiter_email.strip(),
        apply_type=payload.apply_type.strip() or "Unknown",
        ats_before=result["ats_before"].total,
        ats_after=result["ats_after"].total,
        status="tailored",
        resume_pdf_path=str(resume_path),
        cover_letter_pdf_path=str(cover_letter_path),
    )

    resume_filename = resume_path.name
    cl_filename = cover_letter_path.name
    resume_url = f"{PUBLIC_BASE_URL}/files/{quote(resume_filename)}"
    cl_url = f"{PUBLIC_BASE_URL}/files/{quote(cl_filename)}"

    return TailorResponse(
        application_id=app_id,
        company=payload.company.strip(),
        title=payload.title.strip(),
        tailoring_mode=result["tailoring_mode"],
        warnings=warnings,
        ats_before=result["ats_before"],
        ats_after=result["ats_after"],
        matched_keywords=result["matched_keywords"],
        missing_keywords=result["missing_keywords"],
        newly_matched_keywords=result["newly_matched_keywords"],
        tailored_summary=str(tailored_resume.get("summary", "")),
        cover_letter_text=cover_letter_text,
        resume_pdf_url=resume_url,
        cover_letter_pdf_url=cl_url,
        resume_pdf_filename=resume_filename,
        cover_letter_pdf_filename=cl_filename,
        resume_verification=resume_verification,
        cover_letter_verification=cover_letter_verification,
    )


@app.get("/files/{filename}")
def get_generated_file(
    filename: str,
    download: bool = Query(default=False, description="Set true to force file download."),
) -> FileResponse:
    """Serve a generated PDF from backend/output/ with strict path-traversal checks."""
    if Path(filename).name != filename or not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Invalid PDF filename.")

    output_root = OUTPUT_DIR.resolve()
    target = (output_root / filename).resolve()
    if target.parent != output_root or not target.is_file():
        raise HTTPException(status_code=404, detail="PDF file not found.")

    disposition = "attachment" if download else "inline"
    return FileResponse(
        path=str(target),
        media_type="application/pdf",
        filename=filename,
        content_disposition_type=disposition,
    )


@app.post("/create-gmail-draft", response_model=GmailDraftResponse)
def create_draft_endpoint(payload: GmailDraftRequest) -> GmailDraftResponse:
    """Create a Gmail Draft (never sends) with both generated PDFs attached."""
    try:
        draft = create_gmail_draft(
            recipient_email=payload.recipient_email,
            subject=payload.subject,
            cover_letter_body=payload.cover_letter_body,
            resume_pdf_filename=payload.resume_pdf_filename,
            cover_letter_pdf_filename=payload.cover_letter_pdf_filename,
        )
    except GmailConfigError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to create Gmail draft: {exc}") from exc

    if payload.application_id is not None:
        update_application_status(
            payload.application_id,
            status="gmail_draft_created",
            recruiter_email=payload.recipient_email.strip() or None,
        )

    return GmailDraftResponse(**draft)


@app.get("/applications", response_model=list[ApplicationRecord])
def get_applications(
    limit: int = Query(default=MAX_STORED_APPLICATIONS, ge=1, le=MAX_STORED_APPLICATIONS),
) -> list[ApplicationRecord]:
    """Return tracked job applications stored in local SQLite (last 5 max)."""
    rows = list_applications(limit=limit)
    return [ApplicationRecord(**row) for row in rows]


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host=HOST, port=PORT)

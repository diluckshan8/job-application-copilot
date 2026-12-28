"""Parse uploaded original resumes (PDF, DOCX, TXT, MD, JSON) into master_resume.json."""

from __future__ import annotations

import io
import json
import os
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
from pypdf import PdfReader

import ollama_manager
from ats_engine import extract_keywords
from config import (
    DATA_DIR,
    MASTER_RESUME_PATH,
    OLLAMA_BASE_URL,
    OLLAMA_MODEL,
    OLLAMA_TIMEOUT_SECONDS,
    UPLOADS_DIR,
)

MAX_UPLOAD_BYTES: int = 10 * 1024 * 1024
ALLOWED_EXTENSIONS: set[str] = {".pdf", ".docx", ".txt", ".md", ".json"}

_URL_RE = re.compile(r"(?:https?://|mailto:)[^\s)>\]\"',;]+", re.IGNORECASE)
_EMAIL_RE = re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}")
_PHONE_RE = re.compile(
    r"(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3,4}[\s.-]?\d{4}"
)
_BULLET_PREFIX_RE = re.compile(r"^\s*(?:[-*•●◦▪▸–]|\d+\.)\s+")
_DATE_RANGE_RE = re.compile(
    r"\b(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+)?\d{4}"
    r"\s*(?:[-–—]|to)\s*"
    r"(?:Present|Current|Now|(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+)?\d{4})\b",
    re.IGNORECASE,
)
_SINGLE_YEAR_RE = re.compile(r"\b(19|20)\d{2}\b")

_SECTION_ALIASES: dict[str, set[str]] = {
    "summary": {"summary", "professional summary", "profile", "about", "about me", "objective", "career summary"},
    "skills": {"skills", "technical skills", "technologies", "core competencies", "tech stack", "skills & tools"},
    "experience": {
        "experience",
        "work experience",
        "professional experience",
        "employment history",
        "employment",
        "career history",
    },
    "projects": {"projects", "selected projects", "personal projects", "key projects", "open source"},
    "education": {"education", "academic background", "academics", "academic"},
    "certifications": {"certifications", "licenses", "certificates", "licenses & certifications", "courses"},
}


class ResumeParseError(ValueError):
    """Raised when an uploaded resume file is unsupported, oversized, or unreadable."""


def _clean_url(url: str) -> str:
    return url.strip().rstrip(".,;:)>]")


def _dedupe_urls(urls: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for raw in urls:
        cleaned = _clean_url(raw)
        if not cleaned:
            continue
        key = cleaned.lower().rstrip("/")
        if key in seen:
            continue
        seen.add(key)
        out.append(cleaned)
    return out


def extract_text_and_links(filename: str, raw_bytes: bytes) -> tuple[str, list[str]]:
    """Extract visible text and embedded clickable hyperlinks from PDF, DOCX, TXT, MD, or JSON."""
    if not raw_bytes:
        raise ResumeParseError("Uploaded file is empty.")
    if len(raw_bytes) > MAX_UPLOAD_BYTES:
        raise ResumeParseError("Uploaded file exceeds the 10 MB limit.")

    ext = Path(filename or "").suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise ResumeParseError(
            f"Unsupported file type '{ext or 'unknown'}'. Upload a PDF, DOCX, TXT, MD, or JSON file."
        )

    urls: list[str] = []
    text = ""

    if ext == ".pdf":
        try:
            reader = PdfReader(io.BytesIO(raw_bytes))
        except Exception as exc:
            raise ResumeParseError(f"Could not read PDF file: {exc}") from exc

        pages_text: list[str] = []
        for page in reader.pages:
            try:
                page_text = page.extract_text() or ""
            except Exception:
                page_text = ""
            if page_text.strip():
                pages_text.append(page_text)

            annots = page.get("/Annots")
            if not annots:
                continue
            for annot_ref in annots:
                try:
                    annot = annot_ref.get_object() if hasattr(annot_ref, "get_object") else annot_ref
                    if not isinstance(annot, dict) or annot.get("/Subtype") != "/Link":
                        continue
                    action = annot.get("/A")
                    if action is None:
                        continue
                    action_obj = action.get_object() if hasattr(action, "get_object") else action
                    if isinstance(action_obj, dict) and action_obj.get("/URI"):
                        urls.append(str(action_obj["/URI"]))
                except Exception:
                    continue
        text = "\n".join(pages_text)

    elif ext == ".docx":
        try:
            from docx import Document

            doc = Document(io.BytesIO(raw_bytes))
        except Exception as exc:
            raise ResumeParseError(f"Could not read DOCX file: {exc}") from exc

        lines: list[str] = []
        for p in doc.paragraphs:
            if p.text and p.text.strip():
                lines.append(p.text.strip())

        seen_cells: set[str] = set()
        for table in doc.tables:
            for row in table.rows:
                row_cells: list[str] = []
                for cell in row.cells:
                    cell_text = cell.text.strip()
                    if cell_text and cell_text not in seen_cells:
                        seen_cells.add(cell_text)
                        row_cells.append(cell_text)
                if row_cells:
                    lines.append(" | ".join(row_cells))

        for rel in doc.part.rels.values():
            try:
                if "hyperlink" in str(rel.reltype).lower() and getattr(rel, "target_ref", None):
                    urls.append(str(rel.target_ref))
            except Exception:
                continue

        text = "\n".join(lines)

    else:
        text = raw_bytes.decode("utf-8", errors="replace")

    urls.extend(_URL_RE.findall(text))
    text = text.replace("\u00a0", " ").replace("\r\n", "\n").strip()
    if len(text) < 20:
        raise ResumeParseError(
            "Extracted text was too short to parse. Ensure the file contains selectable text (not a scanned image)."
        )
    return text, _dedupe_urls(urls)


def _classify_link(url: str) -> tuple[str, str]:
    """Return (category, display_label) where category is profile|project|cert|email."""
    lower = url.lower()
    if lower.startswith("mailto:"):
        return "email", "Email"
    if "linkedin.com" in lower:
        return "profile", "LinkedIn"
    if "github.com" in lower:
        # Root profile URL has <= 1 path segment (github.com/username)
        path = re.sub(r"^https?://(?:www\.)?github\.com/?", "", lower).strip("/")
        segments = [s for s in path.split("/") if s]
        if len(segments) <= 1:
            return "profile", "GitHub"
        return "project", segments[-1]
    if "medium.com" in lower:
        return "profile", "Medium"
    if "dev.to" in lower or "substack.com" in lower:
        return "profile", "Blog"
    if any(tok in lower for tok in ("credly.com", "coursera.org", "certification", "certificate", "udemy.com")):
        return "cert", "Certification"
    return "profile", "Portfolio"


def _detect_section(line: str) -> str | None:
    stripped = re.sub(r"[:|\-–—_]+$", "", line.strip()).strip().lower()
    if not stripped or len(stripped) > 40:
        return None
    for section, aliases in _SECTION_ALIASES.items():
        if stripped in aliases:
            return section
    return None


def _split_experience_header(header_line: str) -> tuple[str, str]:
    for sep in (" | ", " — ", " – ", " - ", " at "):
        if sep in header_line:
            left, right = header_line.split(sep, 1)
            return left.strip(), right.strip()
    return header_line.strip(), ""


def _parse_experience_section(lines: list[str], project_urls: list[str]) -> list[dict[str, Any]]:
    roles: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    pending_header: list[str] = []

    def _flush() -> None:
        nonlocal current
        if current and (current.get("title") or current.get("company") or current.get("bullets")):
            roles.append(current)
        current = None

    for raw in lines:
        line = raw.strip()
        if not line:
            continue

        if _BULLET_PREFIX_RE.match(line):
            bullet = _BULLET_PREFIX_RE.sub("", line).strip()
            if not bullet:
                continue
            if current is None:
                title, company = ("", "")
                if pending_header:
                    title, company = _split_experience_header(pending_header[0])
                    pending_header = []
                current = {
                    "company": company or "Company",
                    "title": title or "Software Engineer",
                    "location": "",
                    "dates": "",
                    "url": "",
                    "bullets": [],
                }
            current["bullets"].append(bullet)
            continue

        date_match = _DATE_RANGE_RE.search(line)
        if date_match:
            dates = date_match.group(0).strip()
            remainder = (line[: date_match.start()] + line[date_match.end() :]).strip(" |,-–—")
            if current is not None and current.get("bullets"):
                _flush()

            if current is None:
                if pending_header:
                    title, company = _split_experience_header(pending_header[0])
                    location = pending_header[1] if len(pending_header) > 1 else remainder
                    pending_header = []
                else:
                    title, company = _split_experience_header(remainder)
                    location = ""
                current = {
                    "company": company or title or "Company",
                    "title": title if company else "Engineer",
                    "location": location,
                    "dates": dates,
                    "url": "",
                    "bullets": [],
                }
            else:
                if not current.get("dates"):
                    current["dates"] = dates
                if remainder and not current.get("location"):
                    current["location"] = remainder
            continue

        # Non-bullet, non-date line: either starts a new role header or adds company/location metadata.
        if current is not None and current.get("bullets"):
            _flush()
        pending_header.append(line)
        if len(pending_header) >= 2 and ("|" in pending_header[0] or "—" in pending_header[0]):
            title, company = _split_experience_header(pending_header[0])
            current = {
                "company": company or pending_header[1],
                "title": title,
                "location": pending_header[1] if company else "",
                "dates": "",
                "url": "",
                "bullets": [],
            }
            pending_header = []

    if pending_header and current is None:
        title, company = _split_experience_header(pending_header[0])
        current = {
            "company": company or "Company",
            "title": title,
            "location": "",
            "dates": "",
            "url": "",
            "bullets": [],
        }
    _flush()

    if roles and project_urls:
        for role in roles:
            role_slug = re.sub(r"[^a-z0-9]", "", role.get("company", "").lower())
            if not role_slug:
                continue
            for purl in project_urls:
                if role_slug[:6] in re.sub(r"[^a-z0-9]", "", purl.lower()):
                    role["url"] = purl
                    break
    return roles


def _parse_projects_section(lines: list[str], project_urls: list[str]) -> list[dict[str, Any]]:
    projects: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None

    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        if _BULLET_PREFIX_RE.match(line):
            bullet = _BULLET_PREFIX_RE.sub("", line).strip()
            if current is None:
                current = {"name": "Project", "tech": "", "dates": "", "url": "", "bullets": []}
            if bullet:
                current["bullets"].append(bullet)
        else:
            if current is not None and (current.get("bullets") or current.get("name")):
                if _SINGLE_YEAR_RE.fullmatch(line) and not current.get("dates"):
                    current["dates"] = line
                    continue
                projects.append(current)
            name, tech = _split_experience_header(line)
            date_m = _DATE_RANGE_RE.search(line) or _SINGLE_YEAR_RE.search(line)
            dates = date_m.group(0) if date_m else ""
            if date_m and tech:
                tech = tech.replace(dates, "").strip(" |,-–—")
            current = {
                "name": name.replace(dates, "").strip(" |,-–—") or line,
                "tech": tech,
                "dates": dates,
                "url": "",
                "bullets": [],
            }
    if current:
        projects.append(current)

    used_urls: set[str] = set()
    for proj in projects:
        proj_slug = re.sub(r"[^a-z0-9]", "", proj.get("name", "").lower())
        for purl in project_urls:
            if purl in used_urls:
                continue
            url_slug = re.sub(r"[^a-z0-9]", "", purl.lower())
            if proj_slug and proj_slug[:5] in url_slug:
                proj["url"] = purl
                used_urls.add(purl)
                break
    return projects


def _parse_skills_section(lines: list[str], full_text: str) -> list[dict[str, Any]]:
    groups: list[dict[str, Any]] = []
    for raw in lines:
        line = _BULLET_PREFIX_RE.sub("", raw.strip())
        if not line:
            continue
        if ":" in line:
            cat, rest = line.split(":", 1)
            items = [i.strip() for i in re.split(r"[,|/•]", rest) if i.strip()]
            if items:
                groups.append({"category": cat.strip(), "items": items})
        else:
            items = [i.strip() for i in re.split(r"[,|/•]", line) if i.strip()]
            if items:
                groups.append({"category": "Core Skills", "items": items})

    if not groups:
        extracted = extract_keywords(full_text, include_capitalized_freq=False)
        if extracted:
            groups.append({"category": "Technical Skills", "items": extracted[:30]})
    return groups


def _parse_education_section(lines: list[str]) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    cleaned = [l.strip() for l in lines if l.strip()]
    if not cleaned:
        return entries

    buffer: list[str] = []
    for line in cleaned:
        buffer.append(line)
        if len(buffer) == 3 or _DATE_RANGE_RE.search(line) or (len(buffer) == 2 and _SINGLE_YEAR_RE.search(line)):
            degree = buffer[0]
            rest = " | ".join(buffer[1:])
            date_m = _DATE_RANGE_RE.search(rest) or _SINGLE_YEAR_RE.search(rest)
            dates = date_m.group(0) if date_m else ""
            institution = rest.replace(dates, "").strip(" |,-–—")
            entries.append(
                {
                    "degree": degree,
                    "institution": institution or degree,
                    "location": "",
                    "dates": dates,
                    "details": "",
                }
            )
            buffer = []
    if buffer:
        entries.append(
            {
                "degree": buffer[0],
                "institution": buffer[1] if len(buffer) > 1 else "",
                "location": "",
                "dates": "",
                "details": " ".join(buffer[2:]) if len(buffer) > 2 else "",
            }
        )
    return entries


def _parse_certifications_section(lines: list[str], cert_urls: list[str]) -> list[dict[str, Any]]:
    certs: list[dict[str, Any]] = []
    idx = 0
    for raw in lines:
        line = _BULLET_PREFIX_RE.sub("", raw.strip())
        if not line:
            continue
        year_m = _SINGLE_YEAR_RE.search(line)
        year = year_m.group(0) if year_m else ""
        name = line.replace(year, "").strip(" |(),-–—")
        issuer = ""
        if " - " in name:
            name, issuer = [p.strip() for p in name.split(" - ", 1)]
        elif "," in name:
            name, issuer = [p.strip() for p in name.split(",", 1)]
        url = cert_urls[idx] if idx < len(cert_urls) else ""
        idx += 1
        certs.append({"name": name or line, "issuer": issuer, "year": year, "url": url})
    return certs


def _heuristic_parse_resume(text: str, urls: list[str]) -> dict[str, Any]:
    """Deterministically extract ground-truth contact anchors, links, and resume sections."""
    lines = [l.rstrip() for l in text.splitlines()]

    profile_links: list[dict[str, str]] = []
    project_urls: list[str] = []
    cert_urls: list[str] = []
    email = ""

    for u in urls:
        cat, label = _classify_link(u)
        if cat == "email":
            if not email:
                email = re.sub(r"^mailto:", "", u, flags=re.IGNORECASE).split("?")[0].strip()
        elif cat == "profile":
            # Avoid duplicate profile labels unless URL is distinct portfolio
            if not any(pl["url"].lower().rstrip("/") == u.lower().rstrip("/") for pl in profile_links):
                profile_links.append({"label": label, "url": u})
        elif cat == "project":
            project_urls.append(u)
        elif cat == "cert":
            cert_urls.append(u)

    if not email:
        email_match = _EMAIL_RE.search(text)
        if email_match:
            email = email_match.group(0)

    phone_match = _PHONE_RE.search(text[:800])
    phone = phone_match.group(0).strip() if phone_match else ""

    sections: dict[str, list[str]] = {k: [] for k in _SECTION_ALIASES}
    header_lines: list[str] = []
    active_section: str | None = None

    for raw in lines:
        stripped = raw.strip()
        if not stripped:
            continue
        detected = _detect_section(stripped)
        if detected:
            active_section = detected
            continue
        if active_section is None:
            header_lines.append(stripped)
        else:
            sections[active_section].append(stripped)

    name = header_lines[0] if header_lines else "Candidate"
    name = re.sub(r"\s*\|.*$", "", name).strip()[:80]
    headline = ""
    location = ""
    for line in header_lines[1:4]:
        if "@" in line or "http" in line.lower():
            # Try to grab location segment before contact pipe
            parts = [p.strip() for p in line.split("|") if p.strip()]
            for p in parts:
                if "@" not in p and "http" not in p.lower() and not _PHONE_RE.search(p) and len(p) <= 45:
                    location = location or p
            continue
        if not headline and not _PHONE_RE.search(line) and len(line) <= 100:
            headline = line
        elif not location and len(line) <= 50:
            location = line

    summary = " ".join(sections["summary"]).strip()
    if not summary and len(header_lines) > 4:
        summary = " ".join(header_lines[4:]).strip()

    skills = _parse_skills_section(sections["skills"], text)
    experience = _parse_experience_section(sections["experience"], project_urls)
    projects = _parse_projects_section(sections["projects"], project_urls)
    education = _parse_education_section(sections["education"])
    certifications = _parse_certifications_section(sections["certifications"], cert_urls)

    return {
        "contact": {
            "name": name or "Candidate",
            "headline": headline,
            "email": email,
            "phone": phone,
            "location": location,
        },
        "links": profile_links,
        "summary": summary,
        "skills": skills,
        "experience": experience,
        "projects": projects,
        "education": education,
        "certifications": certifications,
    }


def _extract_json_object(raw: str) -> dict[str, Any]:
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        data = json.loads(text)
        return data if isinstance(data, dict) else {}
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", text, re.DOTALL)
        if not match:
            return {}
        try:
            data = json.loads(match.group(0))
            return data if isinstance(data, dict) else {}
        except json.JSONDecodeError:
            return {}


def _call_ollama_parse(text: str, urls: list[str]) -> dict[str, Any]:
    """Ask local Ollama to structure raw resume text into master_resume.json format verbatim."""
    system_prompt = (
        "You convert a candidate's real resume text into structured JSON verbatim.\n"
        "STRICT RULES:\n"
        "1. NEVER invent companies, degrees, dates, metrics, emails, URLs, or skills.\n"
        "2. Preserve every exact number, percentage, company, title, and bullet.\n"
        "3. Output ONLY valid JSON matching this schema:\n"
        '{"contact":{"name":"","headline":"","email":"","phone":"","location":""},'
        '"links":[{"label":"","url":""}],'
        '"summary":"",'
        '"skills":[{"category":"","items":[""]}],'
        '"experience":[{"company":"","title":"","location":"","dates":"","url":"","bullets":[""]}],'
        '"projects":[{"name":"","tech":"","dates":"","url":"","bullets":[""]}],'
        '"education":[{"degree":"","institution":"","location":"","dates":"","details":""}],'
        '"certifications":[{"name":"","issuer":"","year":"","url":""}]}'
    )
    user_prompt = (
        f"Discovered Hyperlinks:\n{json.dumps(urls, ensure_ascii=False)}\n\n"
        f"Raw Resume Text:\n{text[:10000]}"
    )

    payload = {
        "model": OLLAMA_MODEL,
        "stream": False,
        "format": "json",
        "keep_alive": "5m",
        "options": {"temperature": 0.1, "num_ctx": 6144},
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
    }

    with httpx.Client(timeout=OLLAMA_TIMEOUT_SECONDS) as client:
        response = client.post(f"{OLLAMA_BASE_URL}/api/chat", json=payload)
        response.raise_for_status()
        data = response.json()

    content = data.get("message", {}).get("content", "")
    parsed = _extract_json_object(content)
    if not parsed:
        raise ValueError("Ollama returned empty or invalid JSON.")
    return parsed


def _normalize_str(value: Any) -> str:
    return value.strip() if isinstance(value, str) else (str(value).strip() if value is not None else "")


def _normalize_resume_schema(data: dict[str, Any]) -> dict[str, Any]:
    raw_contact = data.get("contact") if isinstance(data.get("contact"), dict) else {}
    contact = {
        "name": _normalize_str(raw_contact.get("name")) or "Candidate",
        "headline": _normalize_str(raw_contact.get("headline")),
        "email": _normalize_str(raw_contact.get("email")),
        "phone": _normalize_str(raw_contact.get("phone")),
        "location": _normalize_str(raw_contact.get("location")),
    }

    links: list[dict[str, str]] = []
    for item in data.get("links", []) if isinstance(data.get("links"), list) else []:
        if isinstance(item, dict) and item.get("url"):
            url = _clean_url(_normalize_str(item["url"]))
            label = _normalize_str(item.get("label")) or _classify_link(url)[1]
            links.append({"label": label, "url": url})

    skills: list[dict[str, Any]] = []
    for grp in data.get("skills", []) if isinstance(data.get("skills"), list) else []:
        if isinstance(grp, dict) and isinstance(grp.get("items"), list):
            items = [_normalize_str(i) for i in grp["items"] if _normalize_str(i)]
            if items:
                skills.append({"category": _normalize_str(grp.get("category")) or "Skills", "items": items})

    experience: list[dict[str, Any]] = []
    for role in data.get("experience", []) if isinstance(data.get("experience"), list) else []:
        if not isinstance(role, dict):
            continue
        bullets = [_normalize_str(b) for b in (role.get("bullets") or []) if _normalize_str(b)]
        if role.get("company") or role.get("title") or bullets:
            experience.append(
                {
                    "company": _normalize_str(role.get("company")),
                    "title": _normalize_str(role.get("title")),
                    "location": _normalize_str(role.get("location")),
                    "dates": _normalize_str(role.get("dates")),
                    "url": _clean_url(_normalize_str(role.get("url"))) if role.get("url") else "",
                    "bullets": bullets,
                }
            )

    projects: list[dict[str, Any]] = []
    for proj in data.get("projects", []) if isinstance(data.get("projects"), list) else []:
        if not isinstance(proj, dict):
            continue
        bullets = [_normalize_str(b) for b in (proj.get("bullets") or []) if _normalize_str(b)]
        if proj.get("name") or bullets:
            projects.append(
                {
                    "name": _normalize_str(proj.get("name")),
                    "tech": _normalize_str(proj.get("tech")),
                    "dates": _normalize_str(proj.get("dates")),
                    "url": _clean_url(_normalize_str(proj.get("url"))) if proj.get("url") else "",
                    "bullets": bullets,
                }
            )

    education: list[dict[str, str]] = []
    for edu in data.get("education", []) if isinstance(data.get("education"), list) else []:
        if isinstance(edu, dict) and (edu.get("degree") or edu.get("institution")):
            education.append(
                {
                    "degree": _normalize_str(edu.get("degree")),
                    "institution": _normalize_str(edu.get("institution")),
                    "location": _normalize_str(edu.get("location")),
                    "dates": _normalize_str(edu.get("dates")),
                    "details": _normalize_str(edu.get("details")),
                }
            )

    certifications: list[dict[str, str]] = []
    for cert in data.get("certifications", []) if isinstance(data.get("certifications"), list) else []:
        if isinstance(cert, dict) and cert.get("name"):
            certifications.append(
                {
                    "name": _normalize_str(cert.get("name")),
                    "issuer": _normalize_str(cert.get("issuer")),
                    "year": _normalize_str(cert.get("year")),
                    "url": _clean_url(_normalize_str(cert.get("url"))) if cert.get("url") else "",
                }
            )

    return {
        "contact": contact,
        "links": links,
        "summary": _normalize_str(data.get("summary")),
        "skills": skills,
        "experience": experience,
        "projects": projects,
        "education": education,
        "certifications": certifications,
    }


def _merge_and_validate_resume(
    llm_data: dict[str, Any],
    heuristic_data: dict[str, Any],
) -> dict[str, Any]:
    """Merge LLM output with ground-truth anchors so emails, phones, and links are never dropped."""
    merged = _normalize_resume_schema(llm_data)
    heur = _normalize_resume_schema(heuristic_data)

    # Restore contact anchors if missing or hallucinated.
    if heur["contact"]["email"] and (
        not merged["contact"]["email"] or "example.com" in merged["contact"]["email"].lower()
    ):
        merged["contact"]["email"] = heur["contact"]["email"]
    if heur["contact"]["phone"] and not merged["contact"]["phone"]:
        merged["contact"]["phone"] = heur["contact"]["phone"]
    if heur["contact"]["name"] != "Candidate" and (
        not merged["contact"]["name"] or merged["contact"]["name"] == "Candidate"
    ):
        merged["contact"]["name"] = heur["contact"]["name"]
    if heur["contact"]["headline"] and not merged["contact"]["headline"]:
        merged["contact"]["headline"] = heur["contact"]["headline"]
    if heur["contact"]["location"] and not merged["contact"]["location"]:
        merged["contact"]["location"] = heur["contact"]["location"]

    # Always preserve every profile link found deterministically in PDF/DOCX annotations.
    existing_urls = {l["url"].lower().rstrip("/") for l in merged["links"]}
    for h_link in heur["links"]:
        norm = h_link["url"].lower().rstrip("/")
        if norm not in existing_urls:
            merged["links"].append(h_link)
            existing_urls.add(norm)

    if not merged["summary"] and heur["summary"]:
        merged["summary"] = heur["summary"]
    if not merged["skills"] and heur["skills"]:
        merged["skills"] = heur["skills"]
    if not merged["experience"] and heur["experience"]:
        merged["experience"] = heur["experience"]
    if not merged["projects"] and heur["projects"]:
        merged["projects"] = heur["projects"]
    if not merged["education"] and heur["education"]:
        merged["education"] = heur["education"]
    if not merged["certifications"] and heur["certifications"]:
        merged["certifications"] = heur["certifications"]

    return merged


def summarize_master_resume(resume: dict[str, Any]) -> dict[str, Any]:
    """Build lightweight profile metadata for the Chrome Extension Side Panel."""
    contact = resume.get("contact", {}) if isinstance(resume.get("contact"), dict) else {}
    links = [
        {"label": str(l.get("label", "Link")), "url": str(l.get("url", ""))}
        for l in resume.get("links", [])
        if isinstance(l, dict) and l.get("url")
    ]
    skills_count = sum(
        len(g.get("items", []))
        for g in resume.get("skills", [])
        if isinstance(g, dict) and isinstance(g.get("items"), list)
    )
    email = str(contact.get("email", ""))
    return {
        "name": str(contact.get("name", "Candidate")),
        "headline": str(contact.get("headline", "")),
        "email": email,
        "phone": str(contact.get("phone", "")),
        "location": str(contact.get("location", "")),
        "links": links,
        "skills_count": skills_count,
        "experience_count": len(resume.get("experience", [])),
        "projects_count": len(resume.get("projects", [])),
        "education_count": len(resume.get("education", [])),
        "is_starter_template": email.strip().lower() == "alex.chen@example.com",
    }


def save_master_resume_atomic(
    resume: dict[str, Any],
    *,
    target_path: Path = MASTER_RESUME_PATH,
    backup_dir: Path = DATA_DIR,
) -> None:
    """Back up the existing master_resume.json and write the new one atomically."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    if target_path.is_file():
        backup_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(str(target_path), str(backup_dir / "master_resume.backup.json"))

    tmp_path = target_path.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(resume, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(str(tmp_path), str(target_path))


def parse_and_save_master_resume(
    filename: str,
    raw_bytes: bytes,
    *,
    target_path: Path = MASTER_RESUME_PATH,
    uploads_dir: Path = UPLOADS_DIR,
) -> tuple[dict[str, Any], str, list[str]]:
    """Parse an uploaded resume file into master_resume.json and archive the raw upload."""
    ext = Path(filename or "").suffix.lower()
    warnings: list[str] = []

    if ext == ".json":
        try:
            loaded = json.loads(raw_bytes.decode("utf-8"))
        except Exception as exc:
            raise ResumeParseError(f"Invalid JSON file: {exc}") from exc
        if not isinstance(loaded, dict):
            raise ResumeParseError("Uploaded JSON must be an object matching master_resume.json.")
        structured = _normalize_resume_schema(loaded)
        parser_mode = "json_import"
    else:
        text, urls = extract_text_and_links(filename, raw_bytes)
        heuristic = _heuristic_parse_resume(text, urls)
        parser_mode = "deterministic_parser"

        status = ollama_manager.get_status()
        if not status["ollama_reachable"] and not os.getenv("PYTEST_CURRENT_TEST"):
            if ollama_manager.ensure_server_running(timeout_seconds=4.0):
                status = ollama_manager.get_status()

        if status["ollama_reachable"] and status["model_installed"]:
            try:
                llm_raw = _call_ollama_parse(text, urls)
                structured = _merge_and_validate_resume(llm_raw, heuristic)
                parser_mode = "ollama"
            except Exception as exc:
                structured = _normalize_resume_schema(heuristic)
                warnings.append(
                    f"Ollama structuring failed ({type(exc).__name__}); used deterministic section parser."
                )
        else:
            structured = _normalize_resume_schema(heuristic)
            warnings.append(
                "Local Ollama model is not ready yet; used deterministic resume parser. "
                "Re-upload once Ollama finishes loading for LLM-assisted structuring."
            )

    # Archive original upload safely (gitignored).
    uploads_dir.mkdir(parents=True, exist_ok=True)
    safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "_", Path(filename).name).strip("_") or "resume"
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    (uploads_dir / f"{timestamp}_{safe_name}").write_bytes(raw_bytes)

    save_master_resume_atomic(structured, target_path=target_path, backup_dir=target_path.parent)
    return structured, parser_mode, warnings

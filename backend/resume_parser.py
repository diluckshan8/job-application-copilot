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


_SERIF_FONT_RE = re.compile(
    r"garamond|times|georgia|cambria|palatino|baskerville|serif|minion|caslon|charter|roman",
    re.IGNORECASE,
)


def _clean_url(url: str) -> str:
    return url.strip().rstrip(".,;:)>]")


def _norm_alnum(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (text or "").lower())


def _split_top_level_items(raw: str) -> list[str]:
    items: list[str] = []
    depth = 0
    buf: list[str] = []
    for ch in raw:
        if ch in "([":
            depth += 1
        elif ch in ")]" and depth > 0:
            depth -= 1
        if depth == 0 and ch in ",|•":
            item = "".join(buf).strip()
            if item:
                items.append(item)
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        items.append(tail)
    return items


def _mult_matrix(m: list[float], n: list[float]) -> list[float]:
    return [
        m[0] * n[0] + m[1] * n[2],
        m[0] * n[1] + m[1] * n[3],
        m[2] * n[0] + m[3] * n[2],
        m[2] * n[1] + m[3] * n[3],
        m[4] * n[0] + m[5] * n[2] + n[4],
        m[4] * n[1] + m[5] * n[3] + n[5],
    ]


def _extract_pdf_details(raw_bytes: bytes) -> tuple[str, list[str], list[dict[str, str]], dict[str, Any]]:
    """Extract coordinate-aware text, link-to-anchor bindings, and visual format_profile from PDF."""
    try:
        reader = PdfReader(io.BytesIO(raw_bytes))
    except Exception as exc:
        raise ResumeParseError(f"Could not read PDF file: {exc}") from exc

    page_w = 595.28
    page_h = 841.89
    serif_chars = 0
    sans_chars = 0
    garamond_chars = 0
    all_left_xs: list[float] = []
    first_line_x: float | None = None
    urls: list[str] = []
    raw_anchors: list[dict[str, str]] = []
    pages_text: list[str] = []
    has_two_col = False

    for p_idx, page in enumerate(reader.pages):
        mb = page.mediabox
        if p_idx == 0:
            page_w = float(mb.width)
            page_h = float(mb.height)

        spans: list[dict[str, Any]] = []

        def visitor(text: str, cm: list[float], tm: list[float], font_dict: Any, font_size: float) -> None:
            nonlocal serif_chars, sans_chars, garamond_chars
            if not text or not text.strip():
                return
            m = _mult_matrix(tm, cm)
            x, y = float(m[4]), float(m[5])
            eff_sz = abs(float(font_size) * (float(m[3]) or float(m[0]) or 1.0)) or 10.0
            base_font = str(font_dict.get("/BaseFont", "")) if isinstance(font_dict, dict) else ""
            cleaned = text.strip()
            if "garamond" in base_font.lower():
                garamond_chars += len(cleaned)
            if _SERIF_FONT_RE.search(base_font):
                serif_chars += len(cleaned)
            elif base_font:
                sans_chars += len(cleaned)
            # Approximate span width using character count * 0.48 * font size for gap detection.
            est_w = max(4.0, len(cleaned) * eff_sz * 0.46)
            spans.append({"x": x, "y": y, "w": est_w, "sz": eff_sz, "font": base_font, "text": cleaned})

        try:
            page.extract_text(visitor_text=visitor)
        except Exception:
            spans = []

        # Group spans into horizontal lines and detect large left-to-right column gaps.
        rows: list[dict[str, Any]] = []
        for sp in spans:
            hit = next((r for r in rows if abs(r["y"] - sp["y"]) <= 3.5), None)
            if hit is not None:
                hit["items"].append(sp)
            else:
                rows.append({"y": sp["y"], "items": [sp]})
        rows.sort(key=lambda r: -r["y"])

        page_lines: list[str] = []
        for r_idx, row in enumerate(rows):
            row["items"].sort(key=lambda s: s["x"])
            if p_idx == 0 and r_idx == 0 and row["items"]:
                first_line_x = row["items"][0]["x"]
            if row["items"]:
                all_left_xs.append(row["items"][0]["x"])
            parts: list[str] = []
            prev_end: float | None = None
            prev_text = ""
            is_centered_row = bool(row["items"]) and row["items"][0]["x"] > page_w * 0.18
            for sp in row["items"]:
                if prev_end is not None:
                    gap = sp["x"] - prev_end
                    if not is_centered_row and gap > 28.0 and sp["x"] > page_w * 0.42:
                        parts.append("\t")
                        has_two_col = True
                    elif (prev_text.endswith(("-", "/")) and len(prev_text) > 1) or sp["text"].startswith((",", ".", ";", ":", ")", "/")):
                        pass
                    else:
                        parts.append(" ")
                parts.append(sp["text"])
                prev_end = sp["x"] + sp["w"]
                prev_text = sp["text"]
            line_str = "".join(parts).strip()
            if line_str:
                page_lines.append(line_str)

        if page_lines:
            pages_text.append("\n".join(page_lines))
        else:
            fallback_txt = (page.extract_text() or "").strip()
            if fallback_txt:
                pages_text.append(fallback_txt)

        # Match /Link annotations to overlapping visible text spans.
        annots = page.get("/Annots") or []
        for annot_ref in annots:
            try:
                annot = annot_ref.get_object() if hasattr(annot_ref, "get_object") else annot_ref
                if not isinstance(annot, dict) or annot.get("/Subtype") != "/Link":
                    continue
                action = annot.get("/A")
                if action is None:
                    continue
                action_obj = action.get_object() if hasattr(action, "get_object") else action
                if not isinstance(action_obj, dict) or not action_obj.get("/URI"):
                    continue
                uri = _clean_url(str(action_obj["/URI"]))
                if not uri:
                    continue
                urls.append(uri)
                rect = annot.get("/Rect")
                if rect and len(rect) == 4 and spans:
                    x1, y1, x2, y2 = [float(v) for v in rect]
                    matched = [
                        s["text"]
                        for s in sorted(spans, key=lambda s: (-round(s["y"], 1), s["x"]))
                        if (y1 - 1.5) <= (s["y"] + s["sz"] * 0.3) <= (y2 + 1.5)
                        and (x1 - 3.5) <= s["x"] <= (x2 - 0.5)
                    ]
                    anchor = " ".join(matched)
                    anchor = re.sub(r"/\s+", "/", anchor)
                    anchor = re.sub(r"\s+([,.;:])", r"\1", anchor).strip(" ,;:")
                    if anchor:
                        if raw_anchors and raw_anchors[-1]["url"].lower().rstrip("/") == uri.lower().rstrip("/"):
                            raw_anchors[-1]["text"] = f"{raw_anchors[-1]['text']} {anchor}".strip()
                        else:
                            raw_anchors.append({"text": anchor, "url": uri})
            except Exception:
                continue

    margin_l_pt = min((x for x in all_left_xs if 12.0 <= x <= 90.0), default=36.0)
    is_letter = abs(page_w - 612.0) < 10.0 and abs(page_h - 792.0) < 10.0
    header_centered = first_line_x is not None and first_line_x > margin_l_pt + 28.0
    total_font_chars = max(1, serif_chars + sans_chars)
    format_profile: dict[str, Any] = {
        "page_size": "letter" if is_letter else "a4",
        "margin_h_mm": round(max(9.0, min(18.0, margin_l_pt * 25.4 / 72.0)), 1),
        "font_family": "serif" if serif_chars >= sans_chars and serif_chars > 0 else "sans",
        "font_name": "garamond" if garamond_chars / total_font_chars >= 0.25 else "",
        "header_align": "center" if header_centered else "left",
        "header_divider": not header_centered,
        "link_underline": False,
        "two_column_headers": has_two_col,
    }
    return "\n".join(pages_text), urls, raw_anchors, format_profile


def extract_document_details(
    filename: str,
    raw_bytes: bytes,
) -> tuple[str, list[str], list[dict[str, str]], dict[str, Any]]:
    """Extract text, URLs, anchor-to-URL bindings, and format_profile from PDF, DOCX, TXT, MD, or JSON."""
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
    link_anchors: list[dict[str, str]] = []
    format_profile: dict[str, Any] = {}
    text = ""

    if ext == ".pdf":
        text, urls, link_anchors, format_profile = _extract_pdf_details(raw_bytes)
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

        rel_map: dict[str, str] = {}
        for r_id, rel in doc.part.rels.items():
            try:
                if "hyperlink" in str(rel.reltype).lower() and getattr(rel, "target_ref", None):
                    target = str(rel.target_ref)
                    urls.append(target)
                    rel_map[r_id] = target
            except Exception:
                continue

        # Capture DOCX hyperlink anchor text via XML.
        try:
            ns_r = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
            ns_w = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
            for hlink in doc.element.iter(f"{ns_w}hyperlink"):
                rid = hlink.get(ns_r)
                if rid and rid in rel_map:
                    anchor = "".join(t.text or "" for t in hlink.iter(f"{ns_w}t")).strip()
                    if anchor:
                        link_anchors.append({"text": anchor, "url": rel_map[rid]})
        except Exception:
            pass

        text = "\n".join(lines)
    else:
        text = raw_bytes.decode("utf-8", errors="replace")

    urls.extend(_URL_RE.findall(text))
    text = text.replace("\u00a0", " ").replace("\r\n", "\n").strip()
    if len(text) < 20:
        raise ResumeParseError(
            "Extracted text was too short to parse. Ensure the file contains selectable text (not a scanned image)."
        )
    return text, _dedupe_urls(urls), link_anchors, format_profile


def extract_text_and_links(filename: str, raw_bytes: bytes) -> tuple[str, list[str]]:
    """Extract visible text and embedded clickable hyperlinks from PDF, DOCX, TXT, MD, or JSON."""
    text, urls, _, _ = extract_document_details(filename, raw_bytes)
    return text, urls


def _classify_link(url: str, anchor_text: str = "") -> tuple[str, str]:
    """Return (category, display_label) where category is phone|email|profile|project|cert|other."""
    lower = url.lower()
    if lower.startswith("mailto:"):
        return "email", "Email"
    if lower.startswith("tel:") or "wa.me/" in lower or "api.whatsapp.com/" in lower:
        return "phone", anchor_text or "Phone"
    if "linkedin.com" in lower:
        return "profile", anchor_text or "LinkedIn"
    if "github.com" in lower:
        path = re.sub(r"^https?://(?:www\.)?github\.com/?", "", lower).strip("/")
        segments = [s for s in path.split("/") if s]
        if len(segments) <= 1:
            return "profile", anchor_text or "GitHub"
        return "project", anchor_text or segments[-1]
    if "medium.com" in lower:
        return "profile", anchor_text or "Medium"
    if "dev.to" in lower or "substack.com" in lower:
        return "profile", anchor_text or "Blog"
    if any(
        tok in lower
        for tok in ("credly.com", "coursera.org", "certification", "certificate", "udemy.com", "udemy-certificate")
    ):
        return "cert", anchor_text or "Certification"
    return "other", anchor_text or "Portfolio"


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


def _parse_experience_section(
    lines: list[str],
    anchor_links: list[dict[str, str]],
    fallback_urls: list[str],
) -> list[dict[str, Any]]:
    roles: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    pending_header: list[str] = []

    def _flush() -> None:
        nonlocal current
        if current and (current.get("title") or current.get("company") or current.get("bullets")):
            roles.append(current)
        current = None

    for idx, raw in enumerate(lines):
        line = raw.strip()
        if not line:
            continue

        if _BULLET_PREFIX_RE.match(line):
            bullet = _BULLET_PREFIX_RE.sub("", line).strip()
            if not bullet:
                continue
            if current is None:
                title, company, location = ("", "", "")
                if pending_header:
                    first = pending_header[0]
                    if "\t" in first:
                        company, location = [p.strip() for p in first.split("\t", 1)]
                        title = pending_header[1] if len(pending_header) > 1 else "Software Engineer"
                    else:
                        title, company = _split_experience_header(first)
                    pending_header = []
                current = {
                    "company": company or "Company",
                    "title": title or "Software Engineer",
                    "location": location,
                    "dates": "",
                    "url": "",
                    "bullets": [],
                }
            current["bullets"].append(bullet)
            continue

        if "\t" in line:
            left, right = [p.strip() for p in line.split("\t", 1)]
            is_date = bool(_DATE_RANGE_RE.search(right) or _SINGLE_YEAR_RE.search(right))
            if is_date and current is not None and not current.get("dates") and not current.get("bullets"):
                current["title"] = left or current.get("title", "")
                current["dates"] = right
                continue
            if is_date and pending_header:
                first = pending_header[0]
                comp, loc = (
                    [p.strip() for p in first.split("\t", 1)] if "\t" in first else (first, "")
                )
                pending_header = []
                if current is not None:
                    _flush()
                current = {
                    "company": comp or "Company",
                    "title": left or "Software Engineer",
                    "location": loc,
                    "dates": right,
                    "url": "",
                    "bullets": [],
                }
                continue
            if current is not None and current.get("bullets"):
                _flush()
            if is_date:
                title, company = _split_experience_header(left)
                current = {
                    "company": company or left or "Company",
                    "title": title if company else "Software Engineer",
                    "location": "",
                    "dates": right,
                    "url": "",
                    "bullets": [],
                }
            else:
                current = {
                    "company": left,
                    "title": "",
                    "location": right,
                    "dates": "",
                    "url": "",
                    "bullets": [],
                }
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
                if remainder and not current.get("title"):
                    current["title"] = remainder
                elif remainder and not current.get("location"):
                    current["location"] = remainder
            continue

        # Wrapped continuation line of the active bullet (lowercase start or trailing sentence period is never a role header).
        next_line = lines[idx + 1].strip() if idx + 1 < len(lines) else ""
        is_obvious_continuation = bool(line) and (line[0].islower() or line.endswith("."))
        looks_like_header = (
            not is_obvious_continuation
            and (
                "\t" in next_line
                or bool(_DATE_RANGE_RE.search(next_line))
                or (len(line) <= 75 and line == line.upper() and bool(re.search(r"[A-Z]{3}", line)))
            )
        )
        if current is not None and current.get("bullets") and not looks_like_header:
            current["bullets"][-1] = f"{current['bullets'][-1]} {line}".strip()
            continue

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

    for role in roles:
        role_slug = _norm_alnum(role.get("company", ""))
        if not role_slug:
            continue
        matched_anchor = next(
            (
                a
                for a in anchor_links
                if _norm_alnum(a.get("text", ""))
                and (
                    _norm_alnum(a.get("text", "")) == role_slug
                    or (
                        len(_norm_alnum(a.get("text", ""))) >= 5
                        and (
                            role_slug in _norm_alnum(a.get("text", ""))
                            or _norm_alnum(a.get("text", "")) in role_slug
                        )
                    )
                )
            ),
            None,
        )
        if matched_anchor:
            role["url"] = matched_anchor["url"]
            continue
        for purl in fallback_urls:
            if role_slug[:6] in _norm_alnum(purl):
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
    merged: list[str] = []
    for raw in lines:
        line = _BULLET_PREFIX_RE.sub("", raw.strip())
        if not line:
            continue
        colon_idx = line.find(":")
        prefix = line[:colon_idx].strip() if colon_idx > 0 else ""
        is_new_cat = (
            colon_idx > 0
            and 2 <= len(prefix) <= 38
            and "," not in prefix
            and len(prefix.split()) <= 5
        )
        if is_new_cat or not merged:
            merged.append(line)
        else:
            merged[-1] = f"{merged[-1]} {line}".strip()

    groups: list[dict[str, Any]] = []
    for line in merged:
        colon_idx = line.find(":")
        prefix = line[:colon_idx].strip() if colon_idx > 0 else ""
        has_cat = (
            colon_idx > 0
            and 2 <= len(prefix) <= 38
            and "," not in prefix
            and len(prefix.split()) <= 5
        )
        if has_cat:
            items = _split_top_level_items(line[colon_idx + 1 :])
            if items:
                groups.append({"category": prefix, "items": items})
        else:
            items = _split_top_level_items(line)
            if items:
                groups.append({"category": "Core Skills", "items": items})

    if not groups:
        extracted = extract_keywords(full_text, include_capitalized_freq=False)
        if extracted:
            groups.append({"category": "Technical Skills", "items": extracted[:30]})
    return groups


def _parse_education_section(lines: list[str]) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    current: dict[str, str] | None = None

    def _flush() -> None:
        nonlocal current
        if current and (current.get("degree") or current.get("institution")):
            entries.append(current)
        current = None

    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        if "\t" in line:
            left, right = [p.strip() for p in line.split("\t", 1)]
            is_date = bool(_DATE_RANGE_RE.search(right) or _SINGLE_YEAR_RE.search(right))
            if is_date and current is not None and not current.get("degree"):
                current["degree"] = left
                current["dates"] = right
            else:
                _flush()
                if is_date:
                    current = {"degree": left, "institution": "", "location": "", "dates": right, "details": ""}
                else:
                    current = {"degree": "", "institution": left, "location": right, "dates": "", "details": ""}
            continue

        if current is not None and current.get("degree"):
            current["details"] = f"{current['details']} {line}".strip() if current["details"] else line
            continue
        if current is not None and not current.get("degree"):
            date_m = _DATE_RANGE_RE.search(line) or _SINGLE_YEAR_RE.search(line)
            if date_m:
                current["dates"] = date_m.group(0)
                current["degree"] = line.replace(date_m.group(0), "").strip(" |,-–—")
            else:
                current["degree"] = line
            continue

        date_m = _DATE_RANGE_RE.search(line) or _SINGLE_YEAR_RE.search(line)
        current = {
            "degree": line.replace(date_m.group(0), "").strip(" |,-–—") if date_m else line,
            "institution": "",
            "location": "",
            "dates": date_m.group(0) if date_m else "",
            "details": "",
        }
    _flush()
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


def _heuristic_parse_resume(
    text: str,
    urls: list[str],
    link_anchors: list[dict[str, str]] | None = None,
    format_profile: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Deterministically extract ground-truth contact anchors, links, sections, and format_profile."""
    lines = [l.rstrip() for l in text.splitlines()]
    anchors = link_anchors or []
    anchor_map: dict[str, str] = {}
    for a in anchors:
        u = _clean_url(a.get("url", ""))
        if u:
            anchor_map.setdefault(u.lower().rstrip("/"), a.get("text", "").strip())

    phone_match = _PHONE_RE.search(text[:800])
    phone = phone_match.group(0).strip() if phone_match else ""
    phone_digits = re.sub(r"\D", "", phone)
    phone_prefix = "P: " if re.search(r"P:\s*\+?\d", text[:500]) else ""

    profile_links: list[dict[str, str]] = []
    other_urls: list[str] = []
    project_urls: list[str] = []
    cert_urls: list[str] = []
    email = ""
    phone_url = ""

    for u in urls:
        key = u.lower().rstrip("/")
        anchor_text = anchor_map.get(key, "")
        cat, label = _classify_link(u, anchor_text)
        anchor_digits = re.sub(r"\D", "", anchor_text)
        if cat == "phone" or (len(phone_digits) >= 7 and anchor_digits == phone_digits):
            if not phone_url:
                phone_url = u
            continue
        if cat == "email":
            if not email:
                email = re.sub(r"^mailto:", "", u, flags=re.IGNORECASE).split("?")[0].strip()
        elif cat == "profile":
            if not any(pl["url"].lower().rstrip("/") == key for pl in profile_links):
                profile_links.append({"label": label, "url": u})
        elif cat == "project":
            project_urls.append(u)
        elif cat == "cert":
            cert_urls.append(u)
        else:
            other_urls.append(u)

    if not email:
        email_match = _EMAIL_RE.search(text)
        if email_match:
            email = email_match.group(0)

    sections: dict[str, list[str]] = {k: [] for k in _SECTION_ALIASES}
    section_headings: dict[str, str] = {}
    header_lines: list[str] = []
    active_section: str | None = None

    for raw in lines:
        stripped = raw.strip()
        if not stripped:
            continue
        detected = _detect_section(stripped)
        if detected:
            active_section = detected
            section_headings.setdefault(detected, stripped.rstrip(":|-–—_ ").strip())
            continue
        if active_section is None:
            header_lines.append(stripped)
        else:
            sections[active_section].append(stripped)

    name = header_lines[0] if header_lines else "Candidate"
    name = re.sub(r"\s*\|.*$", "", name)
    name = re.sub(r"\s+", " ", name).strip()[:80]
    headline = ""
    location = ""
    summary_fallback: list[str] = []
    for line in header_lines[1:]:
        if "@" in line or re.search(r"https?:|linkedin\.com|medium\.com|github\.com", line, re.IGNORECASE):
            parts = [p.strip() for p in line.split("|") if p.strip()]
            for p in parts:
                if (
                    "@" not in p
                    and not re.search(r"https?:|linkedin\.|medium\.|github\.", p, re.IGNORECASE)
                    and not _PHONE_RE.search(p)
                    and len(p) <= 45
                ):
                    location = location or p
            continue
        if summary_fallback or len(line) > 90 or line.endswith("."):
            summary_fallback.append(line)
            continue
        if not headline and not _PHONE_RE.search(line) and len(line) <= 100:
            headline = line
        elif not location and len(line) <= 50:
            location = line
        else:
            summary_fallback.append(line)

    has_summary_heading = "summary" in section_headings
    summary = " ".join(sections["summary"]).strip()
    if not summary and summary_fallback:
        summary = " ".join(summary_fallback).strip()

    skills = _parse_skills_section(sections["skills"], text)
    experience = _parse_experience_section(sections["experience"], anchors, other_urls + project_urls)
    projects = _parse_projects_section(sections["projects"], project_urls + other_urls)
    education = _parse_education_section(sections["education"])
    certifications = _parse_certifications_section(sections["certifications"], cert_urls)

    assigned = {
        *(l["url"].lower().rstrip("/") for l in profile_links),
        *(r["url"].lower().rstrip("/") for r in experience if r.get("url")),
        *(p["url"].lower().rstrip("/") for p in projects if p.get("url")),
        *([phone_url.lower().rstrip("/")] if phone_url else []),
    }
    header_blob = " ".join(header_lines[:4]).lower()
    for u in other_urls:
        key = u.lower().rstrip("/")
        if key in assigned:
            continue
        anchor_text = anchor_map.get(key, "")
        if not anchor_text or anchor_text.lower() in header_blob or u.lower() in header_blob:
            profile_links.append({"label": anchor_text or "Portfolio", "url": u})
            assigned.add(key)

    fmt = dict(format_profile or {})
    fmt.setdefault("show_summary_heading", has_summary_heading)
    if section_headings:
        fmt["section_headings"] = section_headings
        present = list(section_headings.keys())
        if summary and "summary" not in present:
            present.insert(0, "summary")
        fmt["present_sections"] = present
    if any(" : " in s for s in sections["skills"]):
        fmt["skill_colon_style"] = " : "

    return {
        "contact": {
            "name": name or "Candidate",
            "headline": headline,
            "email": email,
            "phone": phone,
            "phone_url": phone_url,
            "phone_prefix": phone_prefix,
            "location": location,
        },
        "links": profile_links,
        "inline_links": anchors,
        "format_profile": fmt,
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
        "phone_url": _clean_url(_normalize_str(raw_contact.get("phone_url"))) if raw_contact.get("phone_url") else "",
        "phone_prefix": _normalize_str(raw_contact.get("phone_prefix")),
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

    inline_links: list[dict[str, str]] = []
    for item in data.get("inline_links", []) if isinstance(data.get("inline_links"), list) else []:
        if isinstance(item, dict) and item.get("url") and item.get("text"):
            inline_links.append(
                {"text": _normalize_str(item["text"]), "url": _clean_url(_normalize_str(item["url"]))}
            )

    out: dict[str, Any] = {
        "contact": contact,
        "links": links,
        "inline_links": inline_links,
        "summary": _normalize_str(data.get("summary")),
        "skills": skills,
        "experience": experience,
        "projects": projects,
        "education": education,
        "certifications": certifications,
    }
    if isinstance(data.get("format_profile"), dict) and data["format_profile"]:
        out["format_profile"] = data["format_profile"]
    return out


def _merge_and_validate_resume(
    llm_data: dict[str, Any],
    heuristic_data: dict[str, Any],
) -> dict[str, Any]:
    """Merge LLM output with ground-truth anchors so emails, phones, format, and links are never dropped."""
    merged = _normalize_resume_schema(llm_data)
    heur = _normalize_resume_schema(heuristic_data)

    if heur["contact"]["email"] and (
        not merged["contact"]["email"] or "example.com" in merged["contact"]["email"].lower()
    ):
        merged["contact"]["email"] = heur["contact"]["email"]
    if heur["contact"]["phone"] and not merged["contact"]["phone"]:
        merged["contact"]["phone"] = heur["contact"]["phone"]
    if heur["contact"].get("phone_url"):
        merged["contact"]["phone_url"] = heur["contact"]["phone_url"]
    if heur["contact"].get("phone_prefix"):
        merged["contact"]["phone_prefix"] = heur["contact"]["phone_prefix"]
    if heur["contact"]["name"] != "Candidate" and (
        not merged["contact"]["name"] or merged["contact"]["name"] == "Candidate"
    ):
        merged["contact"]["name"] = heur["contact"]["name"]
    if heur["contact"]["headline"] and not merged["contact"]["headline"]:
        merged["contact"]["headline"] = heur["contact"]["headline"]
    if heur["contact"]["location"] and not merged["contact"]["location"]:
        merged["contact"]["location"] = heur["contact"]["location"]

    # Prefer exact deterministic profile links & preserve original display labels.
    if heur["links"]:
        merged["links"] = heur["links"]
    if heur.get("inline_links"):
        merged["inline_links"] = heur["inline_links"]
    if heur.get("format_profile"):
        merged["format_profile"] = heur["format_profile"]

    if not merged["summary"] and heur["summary"]:
        merged["summary"] = heur["summary"]
    if not merged["skills"] and heur["skills"]:
        merged["skills"] = heur["skills"]
    if not merged["experience"] and heur["experience"]:
        merged["experience"] = heur["experience"]
    else:
        # Ensure company URLs discovered via PDF coordinates survive onto matching experience roles.
        for role in merged["experience"]:
            if role.get("url"):
                continue
            r_slug = _norm_alnum(role.get("company", ""))
            for h_role in heur["experience"]:
                if h_role.get("url") and _norm_alnum(h_role.get("company", "")) == r_slug:
                    role["url"] = h_role["url"]
                    break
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
        text, urls, link_anchors, format_profile = extract_document_details(filename, raw_bytes)
        heuristic = _heuristic_parse_resume(text, urls, link_anchors, format_profile)
        parser_mode = "deterministic_parser"

        # When the coordinate-aware deterministic parser already extracted structured sections,
        # keep it verbatim so a small local LLM never drops bullets/skills or invents new sections.
        has_structured_sections = len(heuristic.get("experience", [])) >= 1 and (
            len(heuristic.get("skills", [])) >= 1 or len(heuristic.get("education", [])) >= 1
        )
        if has_structured_sections:
            structured = _normalize_resume_schema(heuristic)
        else:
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

    # Keep only the latest uploaded original resume archive (never accumulates old copies).
    uploads_dir.mkdir(parents=True, exist_ok=True)
    for existing in uploads_dir.iterdir():
        if existing.is_file():
            try:
                existing.unlink()
            except OSError:
                pass
    safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "_", Path(filename).name).strip("_") or "resume"
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    (uploads_dir / f"{timestamp}_{safe_name}").write_bytes(raw_bytes)

    save_master_resume_atomic(structured, target_path=target_path, backup_dir=target_path.parent)
    return structured, parser_mode, warnings

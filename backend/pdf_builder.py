"""WeasyPrint HTML-to-PDF renderer with strict pypdf page-count and hyperlink verification."""

from __future__ import annotations

import copy
import re
from datetime import date
from pathlib import Path
from typing import Any

from html import escape as html_escape
from jinja2 import Environment, FileSystemLoader, select_autoescape
from markupsafe import Markup
from pypdf import PdfReader

from config import OUTPUT_DIR, TEMPLATES_DIR
from models import PDFVerification


def _linkify_inline(text: str, inline_links: list[dict[str, str]] | None) -> Markup:
    """Wrap exact anchor phrases from original CV inline_links in safe HTML <a> tags."""
    raw = str(text or "")
    if not raw or not inline_links:
        return Markup(html_escape(raw))

    candidates = sorted(
        (
            a
            for a in inline_links
            if isinstance(a, dict)
            and a.get("text")
            and a.get("url")
            and not str(a["url"]).lower().startswith("mailto:")
        ),
        key=lambda a: len(str(a["text"])),
        reverse=True,
    )
    if not candidates:
        return Markup(html_escape(raw))

    # Replace matched spans non-overlappingly while HTML-escaping everything safely.
    lower_raw = raw.lower()
    matches: list[tuple[int, int, str]] = []
    used: list[tuple[int, int]] = []
    for item in candidates:
        needle = str(item["text"]).strip()
        if len(needle) < 3:
            continue
        start = lower_raw.find(needle.lower())
        if start < 0:
            continue
        end = start + len(needle)
        if any(not (end <= u0 or start >= u1) for u0, u1 in used):
            continue
        used.append((start, end))
        matches.append((start, end, str(item["url"]).strip()))

    if not matches:
        return Markup(html_escape(raw))

    matches.sort(key=lambda m: m[0])
    out: list[str] = []
    cursor = 0
    for start, end, url in matches:
        if start > cursor:
            out.append(html_escape(raw[cursor:start]))
        out.append(f'<a href="{html_escape(url, quote=True)}">{html_escape(raw[start:end])}</a>')
        cursor = end
    if cursor < len(raw):
        out.append(html_escape(raw[cursor:]))
    return Markup("".join(out))


_JINJA_ENV = Environment(
    loader=FileSystemLoader(str(TEMPLATES_DIR)),
    autoescape=select_autoescape(["html", "xml"]),
)
_JINJA_ENV.filters["linkify_inline"] = _linkify_inline


def _resolve_format_profile(resume: dict[str, Any]) -> dict[str, Any]:
    raw = resume.get("format_profile") if isinstance(resume.get("format_profile"), dict) else {}
    headings = raw.get("section_headings") if isinstance(raw.get("section_headings"), dict) else {}
    present = raw.get("present_sections") if isinstance(raw.get("present_sections"), list) else None
    return {
        "page_size": "letter" if raw.get("page_size") == "letter" else "A4",
        "margin_h_mm": float(raw["margin_h_mm"]) if raw.get("margin_h_mm") else None,
        "font_family": "serif" if raw.get("font_family") == "serif" else "sans",
        "font_name": str(raw.get("font_name") or "").lower(),
        "header_align": "center" if raw.get("header_align") == "center" else "left",
        "header_divider": bool(raw.get("header_divider", True)),
        "link_underline": bool(raw.get("link_underline", True)),
        "show_summary_heading": bool(raw.get("show_summary_heading", True)),
        "two_column_headers": bool(raw.get("two_column_headers", False)),
        "skill_colon_style": str(raw.get("skill_colon_style") or ": "),
        "present_sections": set(present) if present else None,
        "section_headings": {
            "summary": headings.get("summary") or "Summary",
            "skills": headings.get("skills") or "Technical Skills",
            "experience": headings.get("experience") or "Experience",
            "projects": headings.get("projects") or "Selected Projects",
            "education": headings.get("education") or "Education",
            "certifications": headings.get("certifications") or "Certifications",
        },
    }


SERIF_RESUME_STYLE_PRESETS: list[dict[str, float]] = [
    {
        "margin_v_mm": 12.0,
        "margin_h_mm": 12.7,
        "base_pt": 11.0,
        "small_pt": 11.0,
        "heading_pt": 11.5,
        "name_pt": 17.0,
        "line_height": 1.24,
        "section_gap_pt": 11.0,
        "item_gap_pt": 9.5,
        "bullet_gap_pt": 2.0,
    },
    {
        "margin_v_mm": 11.0,
        "margin_h_mm": 12.0,
        "base_pt": 10.5,
        "small_pt": 10.4,
        "heading_pt": 11.0,
        "name_pt": 16.5,
        "line_height": 1.21,
        "section_gap_pt": 9.5,
        "item_gap_pt": 8.0,
        "bullet_gap_pt": 1.8,
    },
    {
        "margin_v_mm": 10.0,
        "margin_h_mm": 11.2,
        "base_pt": 10.0,
        "small_pt": 9.8,
        "heading_pt": 10.5,
        "name_pt": 16.0,
        "line_height": 1.18,
        "section_gap_pt": 8.5,
        "item_gap_pt": 6.5,
        "bullet_gap_pt": 1.5,
    },
    {
        "margin_v_mm": 9.0,
        "margin_h_mm": 10.5,
        "base_pt": 9.4,
        "small_pt": 9.2,
        "heading_pt": 10.0,
        "name_pt": 15.0,
        "line_height": 1.15,
        "section_gap_pt": 7.5,
        "item_gap_pt": 5.5,
        "bullet_gap_pt": 1.2,
    },
]

SERIF_COVER_LETTER_STYLE_PRESETS: list[dict[str, float]] = [
    {"margin_v_mm": 12.0, "margin_h_mm": 12.7, "name_pt": 17.0, "base_pt": 11.0, "small_pt": 11.0, "line_height": 1.34},
    {"margin_v_mm": 11.0, "margin_h_mm": 12.0, "name_pt": 16.5, "base_pt": 10.4, "small_pt": 10.4, "line_height": 1.28},
    {"margin_v_mm": 10.0, "margin_h_mm": 11.2, "name_pt": 16.0, "base_pt": 9.8, "small_pt": 9.8, "line_height": 1.22},
]

RESUME_STYLE_PRESETS: list[dict[str, float]] = [
    {
        "margin_v_mm": 13.5,
        "margin_h_mm": 14.5,
        "base_pt": 10.0,
        "small_pt": 9.0,
        "heading_pt": 10.5,
        "name_pt": 18.0,
        "line_height": 1.36,
        "section_gap_pt": 13.0,
        "item_gap_pt": 10.0,
        "bullet_gap_pt": 3.5,
    },
    {
        "margin_v_mm": 11.5,
        "margin_h_mm": 13.0,
        "base_pt": 9.5,
        "small_pt": 8.6,
        "heading_pt": 10.0,
        "name_pt": 17.0,
        "line_height": 1.30,
        "section_gap_pt": 10.5,
        "item_gap_pt": 8.0,
        "bullet_gap_pt": 2.5,
    },
    {
        "margin_v_mm": 10.0,
        "margin_h_mm": 11.5,
        "base_pt": 9.1,
        "small_pt": 8.3,
        "heading_pt": 9.6,
        "name_pt": 16.0,
        "line_height": 1.24,
        "section_gap_pt": 9.0,
        "item_gap_pt": 6.5,
        "bullet_gap_pt": 2.0,
    },
    {
        "margin_v_mm": 9.0,
        "margin_h_mm": 10.5,
        "base_pt": 8.7,
        "small_pt": 8.0,
        "heading_pt": 9.2,
        "name_pt": 15.0,
        "line_height": 1.20,
        "section_gap_pt": 7.5,
        "item_gap_pt": 5.5,
        "bullet_gap_pt": 1.6,
    },
]

COVER_LETTER_STYLE_PRESETS: list[dict[str, float]] = [
    {"margin_v_mm": 14.0, "margin_h_mm": 14.5, "name_pt": 17.5, "base_pt": 10.2, "small_pt": 9.2, "line_height": 1.44},
    {"margin_v_mm": 12.0, "margin_h_mm": 13.0, "name_pt": 16.5, "base_pt": 9.6, "small_pt": 8.8, "line_height": 1.35},
    {"margin_v_mm": 10.5, "margin_h_mm": 12.0, "name_pt": 15.5, "base_pt": 9.0, "small_pt": 8.4, "line_height": 1.26},
]


def sanitize_slug(text: str, max_len: int = 40) -> str:
    """Turn name, company, or role strings into safe lowercase filename slugs."""
    slug = re.sub(r"[^a-zA-Z0-9]+", "_", text.strip().lower()).strip("_")
    return (slug[:max_len].strip("_")) or "document"


def build_document_filename(resume: dict[str, Any], company: str, title: str, kind: str) -> str:
    """Build <first_name>_<position>_<kind>.pdf (e.g. diluckshan_ai_engineer_resume.pdf)."""
    raw_name = str(resume.get("contact", {}).get("name", "") or "").strip()
    first_token = raw_name.split()[0] if raw_name else ""
    first_slug = sanitize_slug(first_token, max_len=24) if first_token else ""
    if not first_slug or first_slug in ("candidate", "document"):
        first_slug = sanitize_slug(company, max_len=24)
    role_slug = sanitize_slug(title, max_len=48)
    return f"{first_slug}_{role_slug}_{kind}.pdf"


def collect_expected_resume_links(resume: dict[str, Any]) -> list[str]:
    """Gather all clickable hyperlinks expected to survive into the rendered resume PDF."""
    urls: list[str] = []
    contact = resume.get("contact", {}) if isinstance(resume.get("contact"), dict) else {}
    if contact.get("phone_url"):
        urls.append(str(contact["phone_url"]).strip())
    email = str(contact.get("email", "")).strip()
    if email:
        urls.append(f"mailto:{email}")
    for link in resume.get("links", []):
        if link.get("url"):
            urls.append(str(link["url"]).strip())
    for role in resume.get("experience", []):
        if role.get("url"):
            urls.append(str(role["url"]).strip())
    for project in resume.get("projects", []):
        if project.get("url"):
            urls.append(str(project["url"]).strip())
    for cert in resume.get("certifications", []):
        if cert.get("url"):
            urls.append(str(cert["url"]).strip())

    skills_blob = " ".join(
        ", ".join(str(i) for i in g.get("items", []))
        for g in resume.get("skills", [])
        if isinstance(g, dict)
    ).lower()
    for inline in resume.get("inline_links", []) or []:
        if isinstance(inline, dict) and inline.get("url") and inline.get("text"):
            if str(inline["text"]).strip().lower() in skills_blob:
                urls.append(str(inline["url"]).strip())

    return list(dict.fromkeys(urls))


def collect_expected_cover_letter_links(resume: dict[str, Any]) -> list[str]:
    urls: list[str] = []
    contact = resume.get("contact", {}) if isinstance(resume.get("contact"), dict) else {}
    if contact.get("phone_url"):
        urls.append(str(contact["phone_url"]).strip())
    email = str(contact.get("email", "")).strip()
    if email:
        urls.append(f"mailto:{email}")
    for link in resume.get("links", []):
        if link.get("url"):
            urls.append(str(link["url"]).strip())
    return list(dict.fromkeys(urls))


def _normalize_uri(uri: str) -> str:
    return uri.strip().rstrip("/")


def verify_pdf(
    pdf_path: Path,
    expected_links: list[str],
    max_pages: int,
    css_preset_used: int = 0,
) -> PDFVerification:
    """Inspect a generated PDF with pypdf for page limit and intact /Link annotations."""
    reader = PdfReader(str(pdf_path))
    page_count = len(reader.pages)

    found_uris: list[str] = []
    for page in reader.pages:
        annots = page.get("/Annots")
        if not annots:
            continue
        for annot_ref in annots:
            annot = annot_ref.get_object() if hasattr(annot_ref, "get_object") else annot_ref
            if not isinstance(annot, dict) or annot.get("/Subtype") != "/Link":
                continue
            action = annot.get("/A")
            if action is None:
                continue
            action_obj = action.get_object() if hasattr(action, "get_object") else action
            if isinstance(action_obj, dict) and action_obj.get("/URI"):
                found_uris.append(str(action_obj["/URI"]).strip())

    normalized_found = {_normalize_uri(u) for u in found_uris}
    verified_links = [
        url for url in expected_links if _normalize_uri(url) in normalized_found
    ]

    return PDFVerification(
        page_count=page_count,
        max_pages=max_pages,
        within_page_limit=page_count <= max_pages,
        expected_links=expected_links,
        verified_links=verified_links,
        all_links_preserved=len(verified_links) == len(expected_links),
        css_preset_used=css_preset_used,
    )


def _render_html_to_pdf(html: str, output_path: Path) -> None:
    from weasyprint import HTML

    output_path.parent.mkdir(parents=True, exist_ok=True)
    HTML(string=html, base_url=str(TEMPLATES_DIR)).write_pdf(str(output_path))


def _trim_one_trailing_bullet(resume: dict[str, Any]) -> bool:
    """Remove one trailing bullet from the oldest role or project while keeping >= 2 bullets per role."""
    for section_key, min_keep in (("experience", 2), ("projects", 1)):
        items = resume.get(section_key, [])
        for entry in reversed(items):
            bullets = entry.get("bullets", [])
            if len(bullets) > min_keep:
                bullets.pop()
                return True
    return False


def build_resume_pdf(
    resume: dict[str, Any],
    company: str,
    title: str,
    output_dir: Path = OUTPUT_DIR,
    max_pages: int = 2,
) -> tuple[Path, PDFVerification]:
    """Render resume strictly within max_pages (default 2) with all hyperlinks verified."""
    template = _JINJA_ENV.get_template("resume.html")
    filename = build_document_filename(resume, company, title, "resume")
    pdf_path = output_dir / filename
    expected_links = collect_expected_resume_links(resume)

    working_resume = copy.deepcopy(resume)
    fmt = _resolve_format_profile(working_resume)
    presets = SERIF_RESUME_STYLE_PRESETS if fmt["font_family"] == "serif" else RESUME_STYLE_PRESETS
    verification: PDFVerification | None = None

    for preset_idx, base_style in enumerate(presets):
        style = dict(base_style)
        if fmt["margin_h_mm"] is not None and preset_idx == 0:
            style["margin_h_mm"] = fmt["margin_h_mm"]
        html = template.render(resume=working_resume, style=style, fmt=fmt)
        _render_html_to_pdf(html, pdf_path)
        verification = verify_pdf(pdf_path, expected_links, max_pages=max_pages, css_preset_used=preset_idx)
        if verification.within_page_limit:
            return pdf_path, verification

    # Extreme overflow fallback: trim oldest trailing bullets while preserving all links.
    tightest_style = presets[-1]
    while verification is not None and not verification.within_page_limit:
        if not _trim_one_trailing_bullet(working_resume):
            break
        html = template.render(resume=working_resume, style=tightest_style, fmt=fmt)
        _render_html_to_pdf(html, pdf_path)
        verification = verify_pdf(
            pdf_path,
            expected_links,
            max_pages=max_pages,
            css_preset_used=len(presets) - 1,
        )

    assert verification is not None
    return pdf_path, verification


def build_cover_letter_pdf(
    resume: dict[str, Any],
    company: str,
    title: str,
    cover_letter_text: str,
    output_dir: Path = OUTPUT_DIR,
    max_pages: int = 1,
) -> tuple[Path, PDFVerification]:
    """Render a concise 1-page cover letter PDF with intact contact hyperlinks."""
    template = _JINJA_ENV.get_template("cover_letter.html")
    filename = build_document_filename(resume, company, title, "cover_letter")
    pdf_path = output_dir / filename
    expected_links = collect_expected_cover_letter_links(resume)

    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", cover_letter_text.strip()) if p.strip()]
    # Strip duplicate leading salutation (template already renders "Dear Hiring Team,").
    while paragraphs and re.match(r"^dear\s+[^,\n]{1,60}[,:]?$", paragraphs[0], re.IGNORECASE):
        paragraphs.pop(0)
    if paragraphs and re.match(r"^dear\s+[^,\n]{1,60}[,:]\s+", paragraphs[0], re.IGNORECASE):
        paragraphs[0] = re.sub(r"^dear\s+[^,\n]{1,60}[,:]\s+", "", paragraphs[0], flags=re.IGNORECASE).strip()
    if not paragraphs:
        paragraphs = [f"Thank you for considering my application for the {title} role at {company}."]

    date_str = date.today().strftime("%B %d, %Y")
    fmt = _resolve_format_profile(resume)
    presets = SERIF_COVER_LETTER_STYLE_PRESETS if fmt["font_family"] == "serif" else COVER_LETTER_STYLE_PRESETS
    verification: PDFVerification | None = None

    for preset_idx, base_style in enumerate(presets):
        style = dict(base_style)
        if fmt["margin_h_mm"] is not None and preset_idx == 0:
            style["margin_h_mm"] = fmt["margin_h_mm"]
        html = template.render(
            resume=resume,
            company=company,
            title=title,
            date_str=date_str,
            paragraphs=paragraphs,
            style=style,
            fmt=fmt,
        )
        _render_html_to_pdf(html, pdf_path)
        verification = verify_pdf(pdf_path, expected_links, max_pages=max_pages, css_preset_used=preset_idx)
        if verification.within_page_limit:
            return pdf_path, verification

    assert verification is not None
    return pdf_path, verification

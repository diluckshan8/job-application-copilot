"""WeasyPrint HTML-to-PDF renderer with strict pypdf page-count and hyperlink verification."""

from __future__ import annotations

import copy
import re
from datetime import date
from pathlib import Path
from typing import Any

from jinja2 import Environment, FileSystemLoader, select_autoescape
from pypdf import PdfReader

from config import OUTPUT_DIR, TEMPLATES_DIR
from models import PDFVerification

_JINJA_ENV = Environment(
    loader=FileSystemLoader(str(TEMPLATES_DIR)),
    autoescape=select_autoescape(["html", "xml"]),
)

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
    {"margin_v_mm": 18.0, "margin_h_mm": 18.0, "base_pt": 10.5, "small_pt": 9.2, "line_height": 1.48},
    {"margin_v_mm": 14.0, "margin_h_mm": 15.0, "base_pt": 9.8, "small_pt": 8.8, "line_height": 1.38},
    {"margin_v_mm": 11.0, "margin_h_mm": 13.0, "base_pt": 9.2, "small_pt": 8.4, "line_height": 1.28},
]


def sanitize_slug(text: str, max_len: int = 40) -> str:
    """Turn company or role strings into safe lowercase filename slugs."""
    slug = re.sub(r"[^a-zA-Z0-9]+", "_", text.strip().lower()).strip("_")
    return (slug[:max_len].strip("_")) or "document"


def collect_expected_resume_links(resume: dict[str, Any]) -> list[str]:
    """Gather all clickable hyperlinks expected to survive into the rendered resume PDF."""
    urls: list[str] = []
    email = str(resume.get("contact", {}).get("email", "")).strip()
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

    # Deduplicate preserving order
    return list(dict.fromkeys(urls))


def collect_expected_cover_letter_links(resume: dict[str, Any]) -> list[str]:
    urls: list[str] = []
    email = str(resume.get("contact", {}).get("email", "")).strip()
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
    HTML(string=html).write_pdf(str(output_path))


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
    filename = f"{sanitize_slug(company)}_{sanitize_slug(title)}_resume.pdf"
    pdf_path = output_dir / filename
    expected_links = collect_expected_resume_links(resume)

    working_resume = copy.deepcopy(resume)
    verification: PDFVerification | None = None

    for preset_idx, style in enumerate(RESUME_STYLE_PRESETS):
        html = template.render(resume=working_resume, style=style)
        _render_html_to_pdf(html, pdf_path)
        verification = verify_pdf(pdf_path, expected_links, max_pages=max_pages, css_preset_used=preset_idx)
        if verification.within_page_limit:
            return pdf_path, verification

    # Extreme overflow fallback: trim oldest trailing bullets while preserving all links.
    tightest_style = RESUME_STYLE_PRESETS[-1]
    while verification is not None and not verification.within_page_limit:
        if not _trim_one_trailing_bullet(working_resume):
            break
        html = template.render(resume=working_resume, style=tightest_style)
        _render_html_to_pdf(html, pdf_path)
        verification = verify_pdf(
            pdf_path,
            expected_links,
            max_pages=max_pages,
            css_preset_used=len(RESUME_STYLE_PRESETS) - 1,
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
    filename = f"{sanitize_slug(company)}_{sanitize_slug(title)}_cover_letter.pdf"
    pdf_path = output_dir / filename
    expected_links = collect_expected_cover_letter_links(resume)

    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", cover_letter_text.strip()) if p.strip()]
    if not paragraphs:
        paragraphs = [f"Thank you for considering my application for the {title} role at {company}."]

    date_str = date.today().strftime("%B %d, %Y")
    verification: PDFVerification | None = None

    for preset_idx, style in enumerate(COVER_LETTER_STYLE_PRESETS):
        html = template.render(
            resume=resume,
            company=company,
            title=title,
            date_str=date_str,
            paragraphs=paragraphs,
            style=style,
        )
        _render_html_to_pdf(html, pdf_path)
        verification = verify_pdf(pdf_path, expected_links, max_pages=max_pages, css_preset_used=preset_idx)
        if verification.within_page_limit:
            return pdf_path, verification

    assert verification is not None
    return pdf_path, verification

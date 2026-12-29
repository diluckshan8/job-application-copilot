"""Comprehensive verification suite for Job Application Copilot backend."""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from pypdf import PdfReader

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import app as backend_app  # noqa: E402
import ats_engine  # noqa: E402
import db  # noqa: E402
import gmail_drafter  # noqa: E402
import pdf_builder  # noqa: E402

SAMPLE_JD = """
Senior Backend & AI Engineer - Acme Cloud Labs (Singapore)
About the Role:
We are building production Python microservices with FastAPI, PostgreSQL, Redis, and Kafka.
You will design RAG pipelines using Sentence Transformers, embeddings, and a vector database
to power enterprise search. Deploy workloads with Docker, Kubernetes, Terraform, and GitHub Actions
on AWS. Experience with Pytest, OAuth2, REST API design, and TypeScript is required.
Contact hiring@acmecloud.sg if you have questions.
"""


def _load_master() -> dict:
    return json.loads((BACKEND_DIR / "data" / "master_resume.example.json").read_text(encoding="utf-8"))


def test_keyword_extraction_and_scoring_real_minilm() -> None:
    master = _load_master()
    text = ats_engine.resume_to_plain_text(master)
    score, matched, missing = ats_engine.score_resume_against_jd(text, SAMPLE_JD)

    assert 0.0 <= score.total <= 100.0
    assert 0.0 <= score.semantic <= 100.0
    assert 0.0 <= score.keyword_coverage <= 100.0
    assert "Python" in matched
    assert "FastAPI" in matched
    assert "PostgreSQL" in matched
    assert "Kubernetes" in matched
    assert len(missing) >= 0


def test_ollama_anti_fabrication_guardrails() -> None:
    master = _load_master()
    fake_llm_payload = {
        "summary": "Backend engineer experienced with Python, FastAPI, PostgreSQL, and 99% uptime across AWS.",
        "experience_bullets": [
            [
                "Improved FastAPI latency by 99% using Redis and PostgreSQL.",  # invented 99%
                "Built a RAG pipeline with embeddings and a vector database — seamlessly cutting lookup time by 42%.",
                "Implemented Kafka ingestion workers with idempotent retries, cutting dropped events from 1.8% to 0.02%.",
                "Standardized CI/CD pipelines in GitHub Actions with Pytest and Kubernetes, trimming deploy lead time by 55%.",
                "Instrumented p95 API latency and SQL query plans across AWS EKS clusters to eliminate three bottlenecks.",
            ],
            master["experience"][1]["bullets"],
            master["experience"][2]["bullets"],
        ],
        "cover_letter": (
            "I am thrilled to apply for Senior Backend Engineer at Acme Cloud Labs. "
            "I bring Python, FastAPI, PostgreSQL, Kafka, and Kubernetes experience with zero fluff. "
            "I spearheaded a 42% lookup speedup using RAG and embeddings, and I look forward to speaking with you."
        ),
    }

    with patch.object(ats_engine, "_call_ollama", return_value=fake_llm_payload):
        result = ats_engine.tailor_and_score(
            master_resume=master,
            jd_text=SAMPLE_JD,
            title="Senior Backend & AI Engineer",
            company="Acme Cloud Labs",
        )

    assert result["tailoring_mode"] == "ollama"
    assert any("99" in w for w in result["warnings"])
    tailored = result["tailored_resume"]
    # Links, education, companies, dates must remain untouched.
    assert tailored["links"] == master["links"]
    assert tailored["education"] == master["education"]
    assert tailored["contact"] == master["contact"]
    assert [r["company"] for r in tailored["experience"]] == [r["company"] for r in master["experience"]]
    # Em-dashes and clichés stripped.
    joined_bullets = " ".join(tailored["experience"][0]["bullets"])
    assert "—" not in joined_bullets
    assert "seamlessly" not in joined_bullets.lower()
    assert "thrilled" not in result["cover_letter_text"].lower()
    assert "spearheaded" not in result["cover_letter_text"].lower()
    # Invented 99% bullet rejected.
    assert "99%" not in joined_bullets
    assert "99%" not in tailored["summary"]


def test_offline_ollama_deterministic_fallback() -> None:
    master = _load_master()
    with patch.object(ats_engine, "_call_ollama", side_effect=ConnectionError("offline")):
        result = ats_engine.tailor_and_score(
            master_resume=master,
            jd_text=SAMPLE_JD,
            title="Senior Backend & AI Engineer",
            company="Acme Cloud Labs",
        )

    assert result["tailoring_mode"] == "deterministic_fallback"
    assert result["warnings"]
    assert result["ats_after"].total >= result["ats_before"].total
    assert "—" not in result["cover_letter_text"]
    assert "Acme Cloud Labs" in result["cover_letter_text"]


def test_pdf_strict_2_pages_and_hyperlinks_preserved(tmp_path: Path) -> None:
    master = _load_master()
    resume_path, resume_ver = pdf_builder.build_resume_pdf(
        resume=master,
        company="Acme Cloud Labs",
        title="Senior Backend Engineer",
        output_dir=tmp_path,
        max_pages=2,
    )
    assert resume_path.is_file()
    assert resume_ver.page_count == 2
    assert resume_ver.within_page_limit is True
    assert resume_ver.all_links_preserved is True
    for expected in (
        "https://www.linkedin.com/in/alex-chen-dev",
        "https://github.com/alexchen-dev",
        "https://medium.com/@alexchen.dev",
        "https://alexchen.dev",
        "mailto:alex.chen@example.com",
    ):
        assert expected in resume_ver.verified_links

    cl_path, cl_ver = pdf_builder.build_cover_letter_pdf(
        resume=master,
        company="Acme Cloud Labs",
        title="Senior Backend Engineer",
        cover_letter_text=ats_engine._build_deterministic_cover_letter(
            master, "Acme Cloud Labs", "Senior Backend Engineer", ["Python", "FastAPI", "PostgreSQL"]
        ),
        output_dir=tmp_path,
        max_pages=1,
    )
    assert cl_path.is_file()
    assert cl_ver.page_count == 1
    assert cl_ver.within_page_limit is True
    assert cl_ver.all_links_preserved is True

    # Double-check with pypdf directly.
    assert len(PdfReader(str(resume_path)).pages) == 2
    assert len(PdfReader(str(cl_path)).pages) == 1


def test_bloated_resume_auto_tightens_to_max_2_pages(tmp_path: Path) -> None:
    bloated = copy.deepcopy(_load_master())
    extra_bullets = [
        f"Engineered automated distributed service check #{i} improving system observability and reducing incident recovery time across AWS clusters."
        for i in range(1, 14)
    ]
    bloated["experience"][0]["bullets"].extend(extra_bullets)
    bloated["experience"][1]["bullets"].extend(extra_bullets[:8])

    resume_path, verification = pdf_builder.build_resume_pdf(
        resume=bloated,
        company="Overflow Corp",
        title="Principal Engineer",
        output_dir=tmp_path,
        max_pages=2,
    )
    assert resume_path.is_file()
    assert verification.page_count <= 2
    assert verification.within_page_limit is True
    assert verification.all_links_preserved is True


def test_fastapi_endpoints_cors_and_gmail_draft(tmp_path: Path) -> None:
    test_db = tmp_path / "applications.sqlite"
    test_output = tmp_path / "output"
    test_output.mkdir()

    with (
        patch.object(db, "SQLITE_PATH", test_db),
        patch.object(backend_app, "OUTPUT_DIR", test_output),
        patch.object(backend_app, "log_application", side_effect=lambda **kw: db.log_application(**kw, db_path=test_db)),
        patch.object(backend_app, "list_applications", side_effect=lambda limit=50: db.list_applications(limit=limit, db_path=test_db)),
        patch.object(backend_app, "update_application_status", side_effect=lambda app_id, status, recruiter_email=None: db.update_application_status(app_id, status, recruiter_email=recruiter_email, db_path=test_db)),
        patch.object(ats_engine, "_call_ollama", side_effect=ConnectionError("offline")),
    ):
        client = TestClient(backend_app.app)

        # CORS allows chrome-extension origin, denies arbitrary site
        allowed = client.options(
            "/health",
            headers={
                "Origin": "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "Access-Control-Request-Method": "GET",
            },
        )
        assert allowed.headers.get("access-control-allow-origin") == "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

        denied = client.options(
            "/health",
            headers={
                "Origin": "https://attacker.example.com",
                "Access-Control-Request-Method": "GET",
            },
        )
        assert denied.headers.get("access-control-allow-origin") is None

        # Health endpoint
        h = client.get("/health")
        assert h.status_code == 200
        assert h.json()["status"] == "ok"

        # Analyze and tailor
        t = client.post(
            "/analyze-and-tailor",
            json={
                "jd_text": SAMPLE_JD,
                "title": "Senior Backend & AI Engineer",
                "company": "Acme Cloud Labs",
                "url": "https://www.linkedin.com/jobs/view/123456/",
                "apply_type": "Easy Apply",
                "recruiter_email": "hiring@acmecloud.sg",
            },
        )
        assert t.status_code == 200, t.text
        data = t.json()
        assert data["ats_after"]["total"] >= data["ats_before"]["total"]
        assert data["resume_verification"]["page_count"] == 2
        assert data["resume_verification"]["all_links_preserved"] is True
        assert data["cover_letter_verification"]["page_count"] == 1

        # Serve PDF and reject traversal
        pdf_resp = client.get(f"/files/{data['resume_pdf_filename']}")
        assert pdf_resp.status_code == 200
        assert pdf_resp.content.startswith(b"%PDF-")

        bad_resp = client.get("/files/..%2Fapp.py")
        assert bad_resp.status_code in (400, 404)

        # SQLite tracking
        apps = client.get("/applications")
        assert apps.status_code == 200
        rows = apps.json()
        assert len(rows) == 1
        assert rows[0]["company"] == "Acme Cloud Labs"

        # Missing credentials.json returns clean 400
        missing_creds = tmp_path / "does_not_exist_creds.json"
        missing_token = tmp_path / "does_not_exist_token.json"
        with (
            patch.object(gmail_drafter, "OUTPUT_DIR", test_output),
            patch.object(gmail_drafter, "GMAIL_CREDENTIALS_PATH", missing_creds),
            patch.object(gmail_drafter, "GMAIL_TOKEN_PATH", missing_token),
            patch.object(
                backend_app,
                "create_gmail_draft",
                side_effect=lambda **kw: gmail_drafter.create_gmail_draft(
                    **kw,
                    output_dir=test_output,
                    credentials_path=missing_creds,
                    token_path=missing_token,
                ),
            ),
        ):
            fail_draft = client.post(
                "/create-gmail-draft",
                json={
                    "recipient_email": "hiring@acmecloud.sg",
                    "subject": "Application: Senior Backend Engineer",
                    "cover_letter_body": data["cover_letter_text"],
                    "resume_pdf_filename": data["resume_pdf_filename"],
                    "cover_letter_pdf_filename": data["cover_letter_pdf_filename"],
                    "application_id": data["application_id"],
                },
            )
            assert fail_draft.status_code == 400
            assert "credentials.json" in fail_draft.json()["detail"]

        # Mocked Gmail API draft creation succeeds without calling send()
        mock_service = MagicMock()
        mock_service.users().drafts().create().execute.return_value = {"id": "draft_123"}
        with patch.object(
            backend_app,
            "create_gmail_draft",
            side_effect=lambda **kw: gmail_drafter.create_gmail_draft(
                **kw,
                output_dir=test_output,
                service=mock_service,
            ),
        ):
            ok_draft = client.post(
                "/create-gmail-draft",
                json={
                    "recipient_email": "hiring@acmecloud.sg",
                    "subject": "Application: Senior Backend Engineer",
                    "cover_letter_body": data["cover_letter_text"],
                    "resume_pdf_filename": data["resume_pdf_filename"],
                    "cover_letter_pdf_filename": data["cover_letter_pdf_filename"],
                    "application_id": data["application_id"],
                },
            )
            assert ok_draft.status_code == 200
            assert ok_draft.json()["draft_id"] == "draft_123"
            assert ok_draft.json()["draft_url"] == "https://mail.google.com/mail/u/0/#drafts"
            mock_service.users().messages().send.assert_not_called()

        rows_after = client.get("/applications").json()
        assert rows_after[0]["status"] == "gmail_draft_created"


def test_upload_pdf_resume_preserves_hyperlinks_and_tailors(tmp_path: Path) -> None:
    import resume_parser

    priya_resume = {
        "contact": {
            "name": "Priya Nair",
            "headline": "Staff Backend Engineer",
            "email": "priya.nair@techmail.sg",
            "phone": "+65 9876 5432",
            "location": "Singapore",
        },
        "links": [
            {"label": "LinkedIn", "url": "https://www.linkedin.com/in/priya-nair-eng"},
            {"label": "GitHub", "url": "https://github.com/priyanair-dev"},
            {"label": "Medium", "url": "https://medium.com/@priyanair"},
        ],
        "summary": "Backend engineer with 7 years building Python, FastAPI, PostgreSQL, and Kafka platforms.",
        "skills": [
            {"category": "Languages", "items": ["Python", "Go", "SQL", "TypeScript"]},
            {"category": "Backend", "items": ["FastAPI", "PostgreSQL", "Redis", "Kafka", "Docker", "Kubernetes"]},
        ],
        "experience": [
            {
                "company": "LedgerPulse SG",
                "title": "Staff Backend Engineer",
                "location": "Singapore",
                "dates": "2022 - Present",
                "url": "",
                "bullets": [
                    "Built FastAPI settlement services handling 24,000 requests per minute on PostgreSQL and Redis.",
                    "Reduced Kafka consumer lag by 61% through batched idempotent processing on Kubernetes.",
                ],
            }
        ],
        "projects": [],
        "education": [
            {
                "degree": "BSc Computer Science",
                "institution": "National University of Singapore",
                "location": "Singapore",
                "dates": "2014 - 2018",
                "details": "",
            }
        ],
        "certifications": [],
    }
    pdf_path, _ = pdf_builder.build_resume_pdf(
        resume=priya_resume,
        company="Source",
        title="Resume",
        output_dir=tmp_path,
        max_pages=2,
    )
    uploaded_bytes = pdf_path.read_bytes()

    target_json = tmp_path / "master_resume.json"
    uploads_dir = tmp_path / "uploads"

    with (
        patch.object(backend_app, "MASTER_RESUME_PATH", target_json),
        patch.object(
            backend_app,
            "parse_and_save_master_resume",
            side_effect=lambda fn, raw: resume_parser.parse_and_save_master_resume(
                fn,
                raw,
                target_path=target_json,
                uploads_dir=uploads_dir,
            ),
        ),
    ):
        client = TestClient(backend_app.app)
        resp = client.post(
            "/upload-resume",
            files={"file": ("priya_resume.pdf", uploaded_bytes, "application/pdf")},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["profile"]["is_starter_template"] is False
        assert body["profile"]["email"] == "priya.nair@techmail.sg"
        saved_urls = {l["url"].rstrip("/") for l in body["profile"]["links"]}
        assert "https://www.linkedin.com/in/priya-nair-eng" in saved_urls
        assert "https://github.com/priyanair-dev" in saved_urls
        assert "https://medium.com/@priyanair" in saved_urls

        info_resp = client.get("/master-resume")
        assert info_resp.status_code == 200
        assert info_resp.json()["email"] == "priya.nair@techmail.sg"

    # Re-render saved master_resume.json and verify all links survive into tailored output PDF.
    saved_resume = json.loads(target_json.read_text(encoding="utf-8"))
    out_pdf, out_ver = pdf_builder.build_resume_pdf(
        resume=saved_resume,
        company="Acme",
        title="Backend Engineer",
        output_dir=tmp_path / "tailored",
        max_pages=2,
    )
    assert out_pdf.is_file()
    assert out_ver.all_links_preserved is True
    assert "mailto:priya.nair@techmail.sg" in out_ver.verified_links
    assert "https://www.linkedin.com/in/priya-nair-eng" in out_ver.verified_links


def test_upload_docx_and_txt_resume(tmp_path: Path) -> None:
    import io
    from docx import Document
    import resume_parser

    doc = Document()
    doc.add_paragraph("Marcus Tan")
    doc.add_paragraph("Platform Software Engineer | Singapore")
    doc.add_paragraph("marcus.tan@example.sg | +65 8111 2222 | https://github.com/marcustan")
    doc.add_paragraph("Summary")
    doc.add_paragraph("Engineer building reliable Python and Docker services on AWS.")
    doc.add_paragraph("Skills")
    doc.add_paragraph("Backend: Python, FastAPI, PostgreSQL, Docker, Kubernetes")
    doc.add_paragraph("Experience")
    doc.add_paragraph("Senior Engineer | CloudBridge SG | 2021 - Present")
    doc.add_paragraph("- Built Python microservices handling 9,000 RPM with PostgreSQL.")
    doc.add_paragraph("Education")
    doc.add_paragraph("BEng Software Engineering, NTU, 2016 - 2020")

    buf = io.BytesIO()
    doc.save(buf)
    docx_bytes = buf.getvalue()

    target_json = tmp_path / "master_resume.json"
    uploads_dir = tmp_path / "uploads"

    structured, mode, _warnings = resume_parser.parse_and_save_master_resume(
        "marcus_tan.docx",
        docx_bytes,
        target_path=target_json,
        uploads_dir=uploads_dir,
    )
    assert mode == "deterministic_parser"
    assert structured["contact"]["email"] == "marcus.tan@example.sg"
    assert any(l["url"] == "https://github.com/marcustan" for l in structured["links"])
    assert len(structured["experience"]) >= 1
    assert len(structured["skills"]) >= 1

    # Reject unsupported file extensions cleanly.
    with pytest.raises(resume_parser.ResumeParseError):
        resume_parser.parse_and_save_master_resume(
            "bad.exe", b"binary", target_path=target_json, uploads_dir=uploads_dir
        )


def test_ollama_manager_autostart_and_pull_progress(tmp_path: Path) -> None:
    import ollama_manager

    probe_calls = iter([(False, []), (True, []), (True, [])])
    mock_stream_resp = MagicMock()
    mock_stream_resp.status_code = 200
    mock_stream_resp.iter_lines.return_value = [
        json.dumps({"status": "pulling manifest"}),
        json.dumps({"status": "pulling abc", "completed": 50, "total": 100}),
        json.dumps({"status": "success"}),
    ]
    mock_stream_ctx = MagicMock()
    mock_stream_ctx.__enter__.return_value = mock_stream_resp
    mock_stream_ctx.__exit__.return_value = False
    mock_client = MagicMock()
    mock_client.stream.return_value = mock_stream_ctx
    mock_client_ctx = MagicMock()
    mock_client_ctx.__enter__.return_value = mock_client
    mock_client_ctx.__exit__.return_value = False

    with (
        patch.object(ollama_manager, "LOGS_DIR", tmp_path),
        patch.object(ollama_manager, "_find_ollama_binary", return_value="/opt/homebrew/bin/ollama"),
        patch.object(ollama_manager, "_probe_tags", side_effect=lambda **_kw: next(probe_calls)),
        patch.object(ollama_manager.subprocess, "Popen") as mock_popen,
        patch.object(ollama_manager.httpx, "Client", return_value=mock_client_ctx),
    ):
        ok = ollama_manager.ensure_server_running(timeout_seconds=2.0, force=True)
        assert ok is True
        mock_popen.assert_called_once()
        cmd = mock_popen.call_args.args[0]
        assert cmd == ["/opt/homebrew/bin/ollama", "serve"]

        ollama_manager._pull_model_worker("qwen2.5-coder:1.5b")
        status = ollama_manager.get_status()
        assert status["pull_in_progress"] is False
        assert status["pull_status"] == "ready"
        assert status["pull_percent"] == 100.0


def test_format_profile_and_all_links_preserved_in_cv_and_cover_letter(tmp_path: Path) -> None:
    import pdf_builder
    import resume_parser

    synthetic = {
        "contact": {
            "name": "Jordan Lim",
            "headline": "",
            "email": "jordan.lim@example.sg",
            "phone": "+65 9000 1111",
            "phone_url": "https://wa.me/6590001111",
            "phone_prefix": "P: ",
            "location": "Singapore",
        },
        "links": [
            {"label": "linkedin.com/jordanlim", "url": "https://www.linkedin.com/in/jordan-lim-dev"},
            {"label": "medium.com/jordanlim", "url": "https://medium.com/@jordanlim"},
        ],
        "inline_links": [
            {"text": "AWS EKS Badge", "url": "https://www.credly.com/badges/demo-eks"},
        ],
        "format_profile": {
            "page_size": "letter",
            "margin_h_mm": 12.7,
            "font_family": "serif",
            "header_align": "center",
            "header_divider": False,
            "link_underline": False,
            "show_summary_heading": False,
            "two_column_headers": True,
            "skill_colon_style": " : ",
            "section_headings": {
                "skills": "SKILLS",
                "experience": "WORK EXPERIENCE",
                "education": "EDUCATION",
            },
        },
        "summary": "Senior engineer with 7 years building Java, Spring Boot, Kafka, and AWS systems.",
        "skills": [
            {"category": "Technical Skills", "items": ["Java (17, 21)", "Spring Boot", "Kafka", "AWS"]},
            {"category": "Certifications", "items": ["AWS EKS Badge"]},
        ],
        "experience": [
            {
                "company": "MERIDIAN SYSTEMS",
                "title": "Senior Software Engineer",
                "location": "Singapore",
                "dates": "Jan 2023 - Present",
                "url": "https://meridian.example.com",
                "bullets": [
                    "Designed event-driven Java Spring Boot services on AWS EKS.",
                    "Automated JUnit and Testcontainers CI/CD workflows.",
                ],
            }
        ],
        "projects": [],
        "education": [
            {
                "institution": "NATIONAL TECH UNIVERSITY",
                "degree": "BSc in Computer Science",
                "location": "Singapore",
                "dates": "2015 - 2019",
                "details": "Honours project on distributed databases.",
            }
        ],
        "certifications": [],
    }

    resume_pdf, r_ver = pdf_builder.build_resume_pdf(
        synthetic, "Acme Corp", "Senior Java Engineer", output_dir=tmp_path
    )
    assert resume_pdf.name == "jordan_senior_java_engineer_resume.pdf"
    assert r_ver.within_page_limit is True
    assert r_ver.all_links_preserved is True
    for expected in (
        "https://wa.me/6590001111",
        "mailto:jordan.lim@example.sg",
        "https://www.linkedin.com/in/jordan-lim-dev",
        "https://medium.com/@jordanlim",
        "https://meridian.example.com",
        "https://www.credly.com/badges/demo-eks",
    ):
        assert expected in r_ver.verified_links

    cl_pdf, c_ver = pdf_builder.build_cover_letter_pdf(
        synthetic,
        "Acme Corp",
        "Senior Java Engineer",
        "Dear Hiring Manager,\n\nI am applying for the Senior Java Engineer role at Acme Corp.\n\nThank you for your time.",
        output_dir=tmp_path,
    )
    assert cl_pdf.name == "jordan_senior_java_engineer_cover_letter.pdf"
    assert c_ver.within_page_limit is True
    assert c_ver.all_links_preserved is True
    # Ensure duplicate "Dear Hiring Manager," salutation was stripped.
    from pypdf import PdfReader as _PdfReader
    cl_text = "\n".join(p.extract_text() or "" for p in _PdfReader(str(cl_pdf)).pages)
    assert cl_text.lower().count("dear ") == 1

    # Verify visa sponsorship detection for international vs domestic jobs.
    import ats_engine
    sl_res = {"contact": {"location": "Colombo, Sri Lanka"}}
    assert ats_engine.detect_candidate_country(sl_res) == "Sri Lanka"
    assert ats_engine.detect_target_country("Backend role in Singapore", "Engineer", "Acme", "https://foundit.sg/j") == "Singapore"
    assert ats_engine.detect_target_country("Fullstack AI role at Eka Hospital, Jakarta", "AI Engineer", "Eka Hospital", "") == "Indonesia"
    intl_cl = ats_engine.ensure_visa_sponsorship_note("Body.\n\nSincerely,\nJordan", "Sri Lanka", "Singapore")
    assert "currently based in Sri Lanka" in intl_cl and "visa sponsorship" in intl_cl and "Singapore" in intl_cl
    local_cl = ats_engine.ensure_visa_sponsorship_note("Body.\n\nSincerely,\nJordan", "Sri Lanka", "Sri Lanka")
    assert "sponsorship" not in local_cl
    for expected in (
        "https://wa.me/6590001111",
        "mailto:jordan.lim@example.sg",
        "https://www.linkedin.com/in/jordan-lim-dev",
        "https://medium.com/@jordanlim",
    ):
        assert expected in c_ver.verified_links

    # Verify coordinate-aware re-parse preserves format_profile & links without dumping company URLs into header.
    parsed, _, _ = resume_parser.parse_and_save_master_resume(
        "jordan.pdf",
        resume_pdf.read_bytes(),
        target_path=tmp_path / "master.json",
        uploads_dir=tmp_path / "uploads",
    )
    assert parsed["contact"]["phone_url"] == "https://wa.me/6590001111"
    assert parsed["format_profile"]["page_size"] == "letter"
    assert parsed["format_profile"]["header_align"] == "center"
    assert any(r["url"] == "https://meridian.example.com" for r in parsed["experience"])
    assert not any(l["url"] == "https://meridian.example.com" for l in parsed["links"])


def test_history_and_output_pdfs_capped_to_last_5(tmp_path: Path) -> None:
    import db

    test_db = tmp_path / "apps.sqlite"
    test_out = tmp_path / "output"
    test_out.mkdir(parents=True, exist_ok=True)
    db.init_db(test_db)

    for i in range(8):
        r_pdf = test_out / f"user_role_{i}_resume.pdf"
        c_pdf = test_out / f"user_role_{i}_cover_letter.pdf"
        r_pdf.write_bytes(b"%PDF-1.4\n")
        c_pdf.write_bytes(b"%PDF-1.4\n")
        db.log_application(
            company=f"Company {i}",
            role=f"Role {i}",
            url="",
            recruiter_email="",
            apply_type="Easy Apply",
            ats_before=50.0,
            ats_after=60.0,
            status="tailored",
            resume_pdf_path=str(r_pdf),
            cover_letter_pdf_path=str(c_pdf),
            db_path=test_db,
            output_dir=test_out,
        )

    rows = db.list_applications(limit=20, db_path=test_db)
    assert len(rows) == 5
    assert [r["company"] for r in rows] == [f"Company {i}" for i in range(7, 2, -1)]
    remaining_pdfs = sorted(p.name for p in test_out.glob("*.pdf"))
    assert len(remaining_pdfs) == 10
    assert "user_role_0_resume.pdf" not in remaining_pdfs
    assert "user_role_7_resume.pdf" in remaining_pdfs



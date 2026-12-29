"""ATS scoring (all-MiniLM-L6-v2 + keyword coverage) and grounded Ollama tailoring."""

from __future__ import annotations

import copy
import json
import re
from collections import Counter
from typing import Any

import httpx
import numpy as np

import ollama_manager
from config import (
    EMBEDDING_DEVICE,
    EMBEDDING_MODEL,
    OLLAMA_BASE_URL,
    OLLAMA_MODEL,
    OLLAMA_TIMEOUT_SECONDS,
)
from models import ATSScoreBreakdown

# Canonical hard-skill lexicon -> alias list (lowercased for matching).
SKILL_LEXICON: dict[str, list[str]] = {
    "Python": ["python", "python3"],
    "TypeScript": ["typescript", "ts"],
    "JavaScript": ["javascript", "js", "ecmascript"],
    "SQL": ["sql"],
    "Go": ["golang", "go language"],
    "Rust": ["rust"],
    "Java": ["java"],
    "Kotlin": ["kotlin"],
    "C++": ["c++", "cpp"],
    "C#": ["c#", "csharp"],
    "Ruby": ["ruby"],
    "PHP": ["php"],
    "Swift": ["swift"],
    "Scala": ["scala"],
    "R": ["r programming"],
    "Bash": ["bash", "shell scripting"],
    "FastAPI": ["fastapi"],
    "Django": ["django"],
    "Flask": ["flask"],
    "Node.js": ["node.js", "nodejs", "node js"],
    "Express": ["express.js", "expressjs"],
    "NestJS": ["nestjs"],
    "Spring Boot": ["spring boot", "springboot"],
    ".NET": [".net", "dotnet", "asp.net"],
    "Ruby on Rails": ["ruby on rails", "rails"],
    "React": ["react", "react.js", "reactjs"],
    "Next.js": ["next.js", "nextjs"],
    "Vue.js": ["vue.js", "vuejs", "vue"],
    "Angular": ["angular"],
    "Svelte": ["svelte"],
    "HTML": ["html", "html5"],
    "CSS": ["css", "css3"],
    "Tailwind CSS": ["tailwind", "tailwind css"],
    "GraphQL": ["graphql"],
    "REST API": ["rest api", "rest apis", "restful api", "restful apis", "restful"],
    "gRPC": ["grpc"],
    "OpenAPI": ["openapi", "swagger"],
    "WebSockets": ["websocket", "websockets"],
    "Chrome Extensions": ["chrome extension", "chrome extensions", "manifest v3"],
    "PostgreSQL": ["postgresql", "postgres"],
    "MySQL": ["mysql"],
    "SQLite": ["sqlite"],
    "Oracle": ["oracle db"],
    "MongoDB": ["mongodb", "mongo"],
    "Redis": ["redis"],
    "Elasticsearch": ["elasticsearch", "opensearch"],
    "DynamoDB": ["dynamodb"],
    "Cassandra": ["cassandra"],
    "BigQuery": ["bigquery"],
    "Snowflake": ["snowflake"],
    "Redshift": ["redshift"],
    "Databricks": ["databricks"],
    "Kafka": ["kafka", "apache kafka"],
    "RabbitMQ": ["rabbitmq"],
    "SQS": ["sqs", "aws sqs"],
    "Celery": ["celery"],
    "Microservices": ["microservice", "microservices"],
    "Distributed Systems": ["distributed system", "distributed systems"],
    "System Design": ["system design"],
    "Event-Driven Architecture": ["event-driven", "event driven"],
    "ETL": ["etl", "elt"],
    "Airflow": ["airflow", "apache airflow"],
    "dbt": ["dbt"],
    "Spark": ["apache spark", "pyspark", "spark"],
    "Flink": ["apache flink", "flink"],
    "Pandas": ["pandas"],
    "NumPy": ["numpy"],
    "PyTorch": ["pytorch"],
    "TensorFlow": ["tensorflow"],
    "Keras": ["keras"],
    "Scikit-learn": ["scikit-learn", "sklearn"],
    "XGBoost": ["xgboost"],
    "Machine Learning": ["machine learning", "ml engineering"],
    "Deep Learning": ["deep learning"],
    "NLP": ["nlp", "natural language processing"],
    "Computer Vision": ["computer vision"],
    "LLM": ["llm", "llms", "large language model", "large language models"],
    "RAG": ["rag", "retrieval augmented generation", "retrieval-augmented generation"],
    "Embeddings": ["embedding", "embeddings", "semantic search"],
    "Sentence Transformers": ["sentence transformers", "sentence-transformers"],
    "Vector Database": ["vector database", "vector db", "pgvector", "pinecone", "qdrant", "weaviate", "chroma", "faiss"],
    "Transformers": ["hugging face", "huggingface", "transformers"],
    "LangChain": ["langchain"],
    "LlamaIndex": ["llamaindex"],
    "Ollama": ["ollama"],
    "OpenAI API": ["openai api", "openai"],
    "MLOps": ["mlops"],
    "MLflow": ["mlflow"],
    "Docker": ["docker", "containerization", "containers"],
    "Kubernetes": ["kubernetes", "k8s", "eks", "gke", "aks"],
    "Helm": ["helm"],
    "Terraform": ["terraform", "iac", "infrastructure as code"],
    "Ansible": ["ansible"],
    "AWS": ["aws", "amazon web services"],
    "AWS RDS": ["rds", "aws rds"],
    "AWS S3": ["aws s3", "s3"],
    "AWS Lambda": ["aws lambda"],
    "AWS ECS": ["ecs", "aws ecs"],
    "GCP": ["gcp", "google cloud", "google cloud platform"],
    "Azure": ["azure", "microsoft azure"],
    "CI/CD": ["ci/cd", "cicd", "continuous integration", "continuous delivery"],
    "GitHub Actions": ["github actions"],
    "GitLab CI": ["gitlab ci"],
    "Jenkins": ["jenkins"],
    "Linux": ["linux", "unix"],
    "Git": ["git"],
    "Nginx": ["nginx"],
    "Prometheus": ["prometheus"],
    "Grafana": ["grafana"],
    "Datadog": ["datadog"],
    "OpenTelemetry": ["opentelemetry", "otel"],
    "Sentry": ["sentry"],
    "Pytest": ["pytest"],
    "Unit Testing": ["unit test", "unit tests", "unit testing"],
    "Integration Testing": ["integration test", "integration tests", "integration testing"],
    "Playwright": ["playwright"],
    "Cypress": ["cypress"],
    "Jest": ["jest"],
    "OAuth2": ["oauth", "oauth2", "oauth 2.0", "oidc"],
    "JWT": ["jwt", "json web token"],
    "RBAC": ["rbac", "role-based access"],
    "TLS": ["tls", "ssl"],
    "Security": ["owasp", "appsec"],
    "Agile": ["agile", "scrum", "kanban"],
    "Jira": ["jira"],
    "WeasyPrint": ["weasyprint"],
    "API Design": ["api design"],
    "Observability": ["observability"],
    "Caching": ["caching", "read-through cache"],
    "Partitioning": ["partitioning"],
    "Indexing": ["indexing"],
    "Asyncio": ["asyncio", "asynchronous"],
    "Multithreading": ["concurrency", "multithreading"],
    "Code Review": ["code review", "code reviews"],
    "Mentoring": ["mentor", "mentored", "mentoring"],
    "Postmortems": ["postmortem", "postmortems"],
    "On-Call": ["on-call", "incident response"],
    "Data Pipelines": ["data pipeline", "data pipelines"],
    "Data Engineering": ["data engineering"],
    "Model Evaluation": ["model evaluation", "evals"],
    "Prompt Engineering": ["prompt engineering"],
    "Fine-Tuning": ["fine-tuning", "fine tuning", "lora"],
    "A/B Testing": ["a/b testing", "experimentation"],
    "Feature Engineering": ["feature engineering"],
    "Multi-Tenant": ["multi-tenant", "multitenant"],
    "SaaS": ["saas"],
    "FinTech": ["fintech", "payments", "settlement"],
    "Stripe": ["stripe"],
    "Serverless": ["serverless"],
    "CloudFormation": ["cloudformation"],
    "Pulumi": ["pulumi"],
    "Kafka Connect": ["kafka connect"],
    "Debezium": ["debezium"],
    "Airbyte": ["airbyte"],
    "Temporal": ["temporal"],
    "NATS": ["nats"],
    "WebAssembly": ["webassembly", "wasm"],
    "IndexedDB": ["indexeddb"],
    "Local-First": ["local-first"],
    "Accessibility": ["accessibility", "a11y", "wcag"],
    "Performance Optimization": ["latency", "performance optimization", "throughput"],
    "Test Automation": ["test automation", "contract tests"],
    "Database Migrations": ["database migrations", "alembic", "flyway"],
    "Design Docs": ["design docs", "rfc", "architecture"],
    "Stakeholder Communication": ["cross-functional", "stakeholder"],
    "Technical Writing": ["technical writing", "documentation"],
    "Problem Solving": ["troubleshooting", "root cause"],
    "Product Engineering": ["product engineering"],
    "Backend Engineering": ["backend engineer", "backend engineering"],
    "Full-Stack": ["full-stack", "fullstack", "full stack"],
    "Frontend": ["frontend"],
    "Mobile": ["ios", "android", "react native", "flutter"],
    "SwiftUI": ["swiftui"],
    "Node": ["node.js"],
    "Bun": ["bun"],
    "Deno": ["deno"],
    "Vite": ["vite"],
    "Webpack": ["webpack"],
    "Prisma": ["prisma"],
    "SQLAlchemy": ["sqlalchemy"],
    "Pydantic": ["pydantic"],
    "Uvicorn": ["uvicorn"],
    "Gunicorn": ["gunicorn"],
    "Polars": ["polars"],
    "DuckDB": ["duckdb"],
    "ClickHouse": ["clickhouse"],
    "Supabase": ["supabase"],
    "Firebase": ["firebase"],
    "Cloudflare": ["cloudflare"],
    "Vercel": ["vercel"],
    "Streamlit": ["streamlit"],
    "Gradio": ["gradio"],
    "Jupyter": ["jupyter"],
    "ONNX": ["onnx"],
    "vLLM": ["vllm"],
    "GGUF": ["gguf"],
    "CUDA": ["cuda"],
    "MPS": ["metal", "apple silicon"],
    "SSO": ["sso", "saml"],
    "SOC2": ["soc2", "soc 2"],
    "GDPR": ["gdpr", "pdpa"],
    "PCI-DSS": ["pci-dss", "pci dss"],
    "Zero-Trust": ["zero-trust", "zero trust"],
    "Blue-Green Deployment": ["blue-green", "canary"],
    "Load Balancing": ["load balancing", "load balancer"],
    "Rate Limiting": ["rate limiting"],
    "Idempotency": ["idempotent", "idempotency"],
    "Dead-Letter Queues": ["dead-letter", "dlq"],
    "Schema Design": ["schema design"],
    "Data Modeling": ["data modeling"],
    "Graph Databases": ["neo4j", "graph database"],
    "Time-Series DB": ["timescaledb", "influxdb"],
    "WebRTC": ["webrtc"],
    "MQTT": ["mqtt"],
    "Terraform Modules": ["terraform modules"],
    "GitOps": ["gitops", "argocd", "argo cd"],
    "Flux": ["fluxcd"],
    "Bazel": ["bazel"],
    "Poetry": ["poetry", "uv"],
    "Ruff": ["ruff", "flake8", "mypy"],
    "ESLint": ["eslint", "prettier"],
    "Storybook": ["storybook"],
    "Design Systems": ["design system", "design systems"],
    "Internationalization": ["i18n", "localization"],
    "SEO": ["seo"],
    "Analytics": ["amplitude", "mixpanel", "ga4"],
    "Segment": ["segment"],
    "Looker": ["looker"],
    "Tableau": ["tableau"],
    "Power BI": ["power bi"],
    "Excel": ["excel"],
    "JSON": ["json"],
    "XML": ["xml"],
    "YAML": ["yaml"],
    "Protobuf": ["protobuf", "protocol buffers"],
    "Message Queues": ["message queue", "message broker"],
    "Concurrency": ["async", "asyncio", "concurrency"],
    "Memory Optimization": ["memory optimization", "profiling"],
    "Cost Optimization": ["cost optimization", "finops"],
    "Disaster Recovery": ["disaster recovery", "backup"],
    "High Availability": ["high availability", "sla", "slo"],
    "Site Reliability": ["sre", "site reliability"],
    "DevSecOps": ["devsecops"],
    "API Gateway": ["api gateway", "kong", "envoy"],
    "Service Mesh": ["istio", "service mesh"],
    "Reverse Proxy": ["reverse proxy", "traefik"],
    "CDN": ["cdn", "cloudfront"],
    "Email APIs": ["sendgrid", "ses", "gmail api"],
    "PDF Generation": ["pdf generation", "weasyprint"],
    "Web Scraping": ["beautifulsoup", "selenium", "scraping"],
    "Workflow Orchestration": ["orchestration", "prefect", "dagster"],
}

COMMON_STOP_CAPITALIZED: set[str] = {
    "The", "This", "That", "These", "Those", "We", "Our", "You", "Your", "They", "Their",
    "About", "Role", "Team", "Company", "Job", "Description", "Responsibilities",
    "Requirements", "Qualifications", "Preferred", "Bonus", "Benefits", "Location",
    "Singapore", "Malaysia", "Remote", "Hybrid", "Onsite", "Salary", "Equity", "Full",
    "Time", "Senior", "Junior", "Lead", "Staff", "Principal", "Engineer", "Engineering",
    "Software", "Developer", "Apply", "Equal", "Opportunity", "Employer", "Candidates",
    "Strong", "Experience", "Years", "Minimum", "Bachelor", "Master", "Degree", "Computer",
    "Science", "Build", "Building", "Design", "Work", "Working", "Collaborate", "Develop",
    "Maintain", "Own", "Manage", "Support", "Join", "Must", "Should", "Nice", "Have",
    "Will", "Plus", "Ability", "Skills", "Knowledge", "Understanding", "Proven", "Track",
    "Record", "Familiarity", "Proficiency", "Good", "Great", "Excellent", "Hands", "What",
    "Who", "Why", "How", "Key", "Core", "Please", "Note", "Per", "Day", "Week", "Month",
    "Year", "Annual", "Leave", "Medical", "Insurance", "Monday", "Friday", "SGD", "USD",
}

BANNED_CLICHES: dict[str, str] = {
    "delve into": "examine",
    "delve": "explore",
    "tapestry": "mix",
    "testament": "evidence",
    "spearheaded": "led",
    "spearheading": "leading",
    "thrilled to": "glad to",
    "passionate about": "focused on",
    "synergy": "alignment",
    "synergies": "shared gains",
    "leverage": "use",
    "leveraging": "using",
    "leveraged": "used",
    "cutting-edge": "modern",
    "seamlessly": "cleanly",
    "seamless": "smooth",
    "game-changer": "significant improvement",
    "dynamic fast-paced": "fast-moving",
    "rockstar": "strong",
    "ninja": "specialist",
    "holistic": "end-to-end",
    "robust": "reliable",
    "utilize": "use",
    "utilizing": "using",
    "utilized": "used",
}

_NUMBER_TOKEN_RE = re.compile(r"\b\d+(?:[.,]\d+)?%?\b")
_CAPITALIZED_TOKEN_RE = re.compile(r"\b[A-Z][A-Za-z0-9+#.-]{1,15}\b")
_SENTENCE_MODEL: Any = None
_SENTENCE_MODEL_ERROR: str | None = None


def _build_alias_patterns() -> list[tuple[str, re.Pattern[str]]]:
    patterns: list[tuple[str, re.Pattern[str]]] = []
    for canonical, aliases in SKILL_LEXICON.items():
        sorted_aliases = sorted(set(aliases), key=len, reverse=True)
        for alias in sorted_aliases:
            escaped = re.escape(alias)
            if re.match(r"^[a-z0-9]", alias):
                left = r"(?<![a-z0-9+#])"
            else:
                left = r"(?<!\w)"
            if re.search(r"[a-z0-9]$", alias):
                right = r"(?![a-z0-9+#])"
            else:
                right = r"(?!\w)"
            patterns.append((canonical, re.compile(f"{left}{escaped}{right}", re.IGNORECASE)))
    return patterns


_ALIAS_PATTERNS = _build_alias_patterns()


def _get_embedder() -> Any:
    """Lazily load sentence-transformers all-MiniLM-L6-v2 singleton on CPU (or configured device)."""
    global _SENTENCE_MODEL, _SENTENCE_MODEL_ERROR
    if _SENTENCE_MODEL is not None:
        return _SENTENCE_MODEL
    if _SENTENCE_MODEL_ERROR is not None:
        raise RuntimeError(_SENTENCE_MODEL_ERROR)
    try:
        from sentence_transformers import SentenceTransformer

        _SENTENCE_MODEL = SentenceTransformer(EMBEDDING_MODEL, device=EMBEDDING_DEVICE)
        return _SENTENCE_MODEL
    except Exception as exc:
        _SENTENCE_MODEL_ERROR = f"Failed to load embedding model '{EMBEDDING_MODEL}': {exc}"
        raise RuntimeError(_SENTENCE_MODEL_ERROR) from exc


def resume_to_plain_text(resume: dict[str, Any]) -> str:
    """Flatten structured resume JSON into plain text suitable for ATS scoring."""
    parts: list[str] = []
    contact = resume.get("contact", {})
    if contact.get("headline"):
        parts.append(str(contact["headline"]))
    if resume.get("summary"):
        parts.append(str(resume["summary"]))

    for group in resume.get("skills", []):
        items = ", ".join(str(i) for i in group.get("items", []))
        parts.append(f"{group.get('category', '')}: {items}")

    for role in resume.get("experience", []):
        parts.append(f"{role.get('title', '')} at {role.get('company', '')}")
        parts.extend(str(b) for b in role.get("bullets", []))

    for project in resume.get("projects", []):
        parts.append(f"{project.get('name', '')} ({project.get('tech', '')})")
        parts.extend(str(b) for b in project.get("bullets", []))

    for edu in resume.get("education", []):
        parts.append(f"{edu.get('degree', '')} {edu.get('institution', '')} {edu.get('details', '')}")

    for cert in resume.get("certifications", []):
        parts.append(f"{cert.get('name', '')} {cert.get('issuer', '')}")

    return "\n".join(p for p in parts if p.strip())


def extract_keywords(text: str, include_capitalized_freq: bool = True) -> list[str]:
    """Extract canonical technical keywords and frequent proper technical terms from text."""
    found: list[str] = []
    seen: set[str] = set()

    for canonical, pattern in _ALIAS_PATTERNS:
        if canonical in seen:
            continue
        if pattern.search(text):
            seen.add(canonical)
            found.append(canonical)

    if include_capitalized_freq:
        counts = Counter(
            tok.strip(".,;:")
            for tok in _CAPITALIZED_TOKEN_RE.findall(text)
        )
        for tok, count in counts.most_common(30):
            if count < 2:
                continue
            if tok in COMMON_STOP_CAPITALIZED or tok in seen:
                continue
            if len(tok) < 2 or tok.isdigit():
                continue
            if tok.lower() in {s.lower() for s in seen}:
                continue
            if re.match(r"^[A-Z]{2,6}$", tok) or any(ch in tok for ch in "+#.") or (any(c.islower() for c in tok) and any(c.isupper() for c in tok[1:])):
                seen.add(tok)
                found.append(tok)

    return found


def _chunk_text(text: str, words_per_chunk: int = 160, overlap: int = 30) -> list[str]:
    """Split text into overlapping word windows so all-MiniLM-L6-v2 never truncates long JDs/resumes."""
    words = text.split()
    if not words:
        return [""]
    if len(words) <= words_per_chunk:
        return [text]
    chunks: list[str] = []
    step = max(1, words_per_chunk - overlap)
    for start in range(0, len(words), step):
        window = words[start : start + words_per_chunk]
        if window:
            chunks.append(" ".join(window))
        if start + words_per_chunk >= len(words):
            break
    return chunks


def _cosine_similarity(vec_a: np.ndarray, vec_b: np.ndarray) -> float:
    denom = float(np.linalg.norm(vec_a) * np.linalg.norm(vec_b))
    if denom == 0.0:
        return 0.0
    return float(np.dot(vec_a, vec_b) / denom)


def _compute_semantic_score(resume_text: str, jd_text: str) -> float:
    """Compute 0-100 semantic similarity blending document mean vectors and top-chunk alignment."""
    try:
        import torch

        embedder = _get_embedder()
        r_chunks = _chunk_text(resume_text)
        j_chunks = _chunk_text(jd_text)

        with torch.no_grad():
            r_vecs = np.asarray(embedder.encode(r_chunks, normalize_embeddings=True, show_progress_bar=False))
            j_vecs = np.asarray(embedder.encode(j_chunks, normalize_embeddings=True, show_progress_bar=False))

        r_mean = r_vecs.mean(axis=0)
        j_mean = j_vecs.mean(axis=0)
        doc_sim = _cosine_similarity(r_mean, j_mean)

        sim_matrix = j_vecs @ r_vecs.T
        top_chunk_sim = float(np.max(sim_matrix, axis=1).mean())
        blended = 0.70 * doc_sim + 0.30 * top_chunk_sim
        # Map typical MiniLM resume/JD cosine range [0.15, 0.85] cleanly into [0, 100].
        scaled = (blended - 0.15) / 0.70 * 100.0
        return round(float(np.clip(scaled, 0.0, 100.0)), 1)
    except Exception:
        # Lexical Jaccard fallback only if embedding model is unavailable in an offline environment.
        r_tokens = set(re.findall(r"[a-z0-9+#.-]{2,}", resume_text.lower()))
        j_tokens = set(re.findall(r"[a-z0-9+#.-]{2,}", jd_text.lower()))
        if not j_tokens:
            return 0.0
        overlap = len(r_tokens & j_tokens) / len(j_tokens)
        return round(float(np.clip(overlap * 140.0, 0.0, 100.0)), 1)


def score_resume_against_jd(
    resume_text: str,
    jd_text: str,
    jd_keywords: list[str] | None = None,
) -> tuple[ATSScoreBreakdown, list[str], list[str]]:
    """Return transparent ATS score breakdown plus matched and missing JD keywords."""
    target_keywords = jd_keywords if jd_keywords is not None else extract_keywords(jd_text)
    resume_lower = resume_text.lower()

    matched: list[str] = []
    missing: list[str] = []
    for kw in target_keywords:
        aliases = SKILL_LEXICON.get(kw, [kw.lower()])
        hit = False
        for alias in aliases:
            pattern = re.compile(
                rf"(?<![a-z0-9+#]){re.escape(alias)}(?![a-z0-9+#])",
                re.IGNORECASE,
            )
            if pattern.search(resume_lower):
                hit = True
                break
        if hit:
            matched.append(kw)
        else:
            missing.append(kw)

    keyword_coverage = (len(matched) / len(target_keywords) * 100.0) if target_keywords else 100.0
    semantic = _compute_semantic_score(resume_text, jd_text)
    total = round(float(np.clip(0.45 * semantic + 0.55 * keyword_coverage, 0.0, 100.0)), 1)

    return (
        ATSScoreBreakdown(
            total=total,
            semantic=round(semantic, 1),
            keyword_coverage=round(keyword_coverage, 1),
        ),
        matched,
        missing,
    )


def sanitize_prose(text: str) -> str:
    """Remove em-dashes, AI clichés, and redundant whitespace."""
    cleaned = text.replace("—", ", ").replace("–", "-").replace("--", ", ")
    for cliché, replacement in BANNED_CLICHES.items():
        cleaned = re.sub(
            rf"\b{re.escape(cliché)}\b",
            lambda m, repl=replacement: repl.capitalize() if m.group(0)[0].isupper() else repl,
            cleaned,
            flags=re.IGNORECASE,
        )
    cleaned = re.sub(r"\s+,", ",", cleaned)
    cleaned = re.sub(r",\s*,", ",", cleaned)
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned)
    return cleaned.strip()


def _extract_numbers(text: str) -> set[str]:
    return {m.replace(",", "") for m in _NUMBER_TOKEN_RE.findall(text)}


def _leading_verb(bullet: str) -> str:
    words = re.findall(r"[A-Za-z]+", bullet)
    return words[0].lower() if words else ""


def _bullet_relevance(bullet: str, jd_keywords: list[str], jd_words: set[str]) -> tuple[int, int]:
    lower = bullet.lower()
    kw_hits = sum(
        1
        for kw in jd_keywords
        if any(alias in lower for alias in SKILL_LEXICON.get(kw, [kw.lower()]))
    )
    bullet_words = set(re.findall(r"[a-z0-9+#]{3,}", lower))
    token_hits = len(bullet_words & jd_words)
    return (kw_hits, token_hits)


def _reorder_skills_for_jd(skills: list[dict[str, Any]], matched_keywords: list[str]) -> list[dict[str, Any]]:
    """Reorder skill categories and items so JD-matched skills surface first without deleting/adding items."""
    matched_lower = {k.lower() for k in matched_keywords}
    for kw in matched_keywords:
        for alias in SKILL_LEXICON.get(kw, []):
            matched_lower.add(alias.lower())

    reordered_groups: list[tuple[int, int, dict[str, Any]]] = []
    for idx, group in enumerate(skills):
        items = list(group.get("items", []))
        scored_items = sorted(
            enumerate(items),
            key=lambda pair: (0 if pair[1].lower() in matched_lower else 1, pair[0]),
        )
        new_items = [item for _, item in scored_items]
        hit_count = sum(1 for item in new_items if item.lower() in matched_lower)
        reordered_groups.append(
            (-hit_count, idx, {"category": group.get("category", ""), "items": new_items})
        )
    reordered_groups.sort(key=lambda t: (t[0], t[1]))
    return [g for _, _, g in reordered_groups]


def _reorder_bullets_for_jd(bullets: list[str], jd_keywords: list[str], jd_text: str) -> list[str]:
    jd_words = set(re.findall(r"[a-z0-9+#]{3,}", jd_text.lower()))
    ranked = sorted(
        enumerate(bullets),
        key=lambda pair: (
            -_bullet_relevance(pair[1], jd_keywords, jd_words)[0],
            -_bullet_relevance(pair[1], jd_keywords, jd_words)[1],
            pair[0],
        ),
    )
    return [b for _, b in ranked]


def _build_deterministic_summary(
    master_resume: dict[str, Any],
    title: str,
    matched_keywords: list[str],
) -> str:
    """Create a grounded summary highlighting owned JD-matching skills without fabricating facts."""
    base_summary = sanitize_prose(str(master_resume.get("summary", "")))
    if not matched_keywords:
        return base_summary
    highlighted = ", ".join(matched_keywords[:6])
    addition = f"Relevant stack for {sanitize_prose(title)}: {highlighted}."
    if highlighted.lower() in base_summary.lower():
        return base_summary
    combined = f"{base_summary} {addition}".strip()
    if len(combined) > 620:
        return combined[:617].rsplit(" ", 1)[0] + "."
    return combined


_COUNTRY_PATTERNS: list[tuple[str, str]] = [
    ("Sri Lanka", r"\b(?:sri\s+lanka|colombo|kandy|galle)\b|\.lk\b"),
    ("Singapore", r"\b(?:singapore|sg\b|sgd|foundit\.sg|jobstreet\.com\.sg|sg\.jobstreet\.com)\b|\.sg\b"),
    ("Lithuania", r"\b(?:lithuania|lithuanian|vilnius|vilniuje|kaunas|klaipeda)\b|\.lt\b"),
    ("Indonesia", r"\b(?:indonesia|jakarta|bali|surabaya|bandung|tangerang|bekasi|eka\s+hospital)\b|\.id\b"),
    ("United Kingdom", r"\b(?:united\s+kingdom|london|manchester|edinburgh|birmingham|bristol|uk\b)\b|\.co\.uk\b"),
    ("the United Arab Emirates", r"\b(?:united\s+arab\s+emirates|dubai|abu\s+dhabi|uae\b)\b|\.ae\b"),
    ("the United States", r"\b(?:united\s+states|usa\b|new\s+york|san\s+francisco|seattle|austin|boston|chicago|california)\b"),
    ("Australia", r"\b(?:australia|sydney|melbourne|brisbane|perth|adelaide)\b|\.com\.au\b"),
    ("Germany", r"\b(?:germany|berlin|munich|frankfurt|hamburg)\b|\.de\b"),
    ("the Netherlands", r"\b(?:netherlands|amsterdam|rotterdam|utrecht|eindhoven)\b|\.nl\b"),
    ("Canada", r"\b(?:canada|toronto|vancouver|montreal|ottawa|calgary)\b|\.ca\b"),
    ("Malaysia", r"\b(?:malaysia|kuala\s+lumpur|penang|cyberjaya|selangor)\b|\.com\.my\b"),
    ("Japan", r"\b(?:japan|tokyo|osaka|kyoto)\b|\.jp\b"),
    ("Ireland", r"\b(?:ireland|dublin|cork|galway)\b|\.ie\b"),
    ("Sweden", r"\b(?:sweden|stockholm|gothenburg)\b|\.se\b"),
    ("Switzerland", r"\b(?:switzerland|zurich|geneva|basel)\b|\.ch\b"),
    ("France", r"\b(?:france|paris|lyon)\b|\.fr\b"),
    ("New Zealand", r"\b(?:new\s+zealand|auckland|wellington)\b|\.co\.nz\b"),
    ("Estonia", r"\b(?:estonia|tallinn|tartu)\b|\.ee\b"),
    ("Latvia", r"\b(?:latvia|riga)\b|\.lv\b"),
    ("Poland", r"\b(?:poland|warsaw|krakow|wroclaw|gdansk)\b|\.pl\b"),
    ("Denmark", r"\b(?:denmark|copenhagen|aarhus)\b|\.dk\b"),
    ("Norway", r"\b(?:norway|oslo|bergen)\b|\.no\b"),
    ("Finland", r"\b(?:finland|helsinki|tampere)\b|\.fi\b"),
    ("Austria", r"\b(?:austria|vienna)\b|\.at\b"),
    ("Belgium", r"\b(?:belgium|brussels|antwerp)\b|\.be\b"),
    ("Spain", r"\b(?:spain|madrid|barcelona)\b|\.es\b"),
    ("Italy", r"\b(?:italy|milan|rome)\b|\.it\b"),
    ("Portugal", r"\b(?:portugal|lisbon|porto)\b|\.pt\b"),
    ("Czech Republic", r"\b(?:czech\s+republic|czechia|prague|brno)\b|\.cz\b"),
    ("Luxembourg", r"\b(?:luxembourg)\b|\.lu\b"),
    ("India", r"\b(?:india|bengaluru|bangalore|mumbai|hyderabad|chennai|pune|delhi)\b|\.in\b"),
    ("Hong Kong", r"\b(?:hong\s+kong)\b|\.hk\b"),
    ("Qatar", r"\b(?:qatar|doha)\b|\.qa\b"),
    ("Saudi Arabia", r"\b(?:saudi\s+arabia|riyadh|jeddah)\b|\.sa\b"),
]


def detect_candidate_country(resume: dict[str, Any]) -> str:
    """Detect the candidate's current base country from resume.contact.location."""
    location = str(resume.get("contact", {}).get("location", "") or "").strip()
    if not location:
        return ""
    for country, pat in _COUNTRY_PATTERNS:
        if re.search(pat, location, re.IGNORECASE):
            return country
    parts = [p.strip() for p in location.split(",") if p.strip()]
    return parts[-1] if len(parts) >= 2 else ""


def detect_target_country(jd_text: str, title: str = "", company: str = "", url: str = "") -> str:
    """Detect the target job's country, prioritizing explicit Location header, URL, and title."""
    loc_match = re.search(r"^\s*Location:\s*(.+)$", jd_text[:500], re.IGNORECASE | re.MULTILINE)
    explicit_loc = loc_match.group(1) if loc_match else ""
    if explicit_loc:
        for country, pat in _COUNTRY_PATTERNS:
            if re.search(pat, explicit_loc, re.IGNORECASE):
                return country

    haystack = f"{title}\n{company}\n{url}\n{jd_text[:3500]}"
    header_zone = f"{title}\n{url}"
    best_country = ""
    best_score = 0
    for country, pat in _COUNTRY_PATTERNS:
        hits = len(re.findall(pat, haystack, re.IGNORECASE))
        header_hits = len(re.findall(pat, header_zone, re.IGNORECASE))
        score = hits + header_hits * 3
        if score > best_score:
            best_score = score
            best_country = country
    return best_country


def ensure_visa_sponsorship_note(
    cover_letter: str,
    candidate_country: str,
    target_country: str,
) -> str:
    """When applying outside the candidate's base country, explicitly note current base & visa sponsorship."""
    if not candidate_country or not target_country:
        return cover_letter
    if candidate_country.lower().replace("the ", "") == target_country.lower().replace("the ", ""):
        return cover_letter

    lower = cover_letter.lower()
    if "sponsorship" in lower and candidate_country.lower() in lower:
        return cover_letter

    note = (
        f"I am currently based in {candidate_country} and would require visa sponsorship "
        f"upon receiving an offer to relocate to {target_country}."
    )
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", cover_letter.strip()) if p.strip()]
    if not paragraphs:
        return note
    # Insert right before the sign-off ("Sincerely, ...") if present, otherwise append cleanly.
    if re.match(r"^(?:sincerely|best\s+regards|kind\s+regards|regards|warm\s+regards)\b", paragraphs[-1], re.IGNORECASE):
        paragraphs.insert(-1, note)
    else:
        paragraphs.append(note)
    return "\n\n".join(paragraphs)


def _strip_leading_salutation(text: str) -> str:
    cleaned = text.strip()
    cleaned = re.sub(r"^dear\s+[^,\n]{1,60}[,:]\s*(?:\n+\s*)?", "", cleaned, flags=re.IGNORECASE)
    return cleaned.strip()


def _build_deterministic_cover_letter(
    master_resume: dict[str, Any],
    company: str,
    title: str,
    matched_keywords: list[str],
    candidate_country: str = "",
    target_country: str = "",
) -> str:
    """Generate a crisp, factual 3-paragraph cover letter from real resume entries only."""
    contact = master_resume.get("contact", {})
    name = contact.get("name", "Candidate")
    experience = master_resume.get("experience", [])
    recent_role = experience[0] if experience else {}
    second_role = experience[1] if len(experience) > 1 else {}

    top_skills = ", ".join(matched_keywords[:5]) if matched_keywords else "production backend and AI systems"
    recent_bullet = sanitize_prose(recent_role.get("bullets", [""])[0]) if recent_role.get("bullets") else ""
    second_bullet = sanitize_prose(second_role.get("bullets", [""])[0]) if second_role.get("bullets") else ""

    p1 = (
        f"I am applying for the {title} role at {company}. "
        f"My recent engineering work focuses on {top_skills}, with direct ownership from API design "
        f"through production deployment and latency tuning."
    )
    p2_parts = []
    if recent_role.get("company") and recent_bullet:
        p2_parts.append(
            f"At {recent_role['company']} ({recent_role.get('title', 'Software Engineer')}), I {recent_bullet[0].lower() + recent_bullet[1:] if len(recent_bullet) > 1 else recent_bullet}"
        )
    if second_role.get("company") and second_bullet:
        p2_parts.append(
            f"Previously at {second_role['company']}, I {second_bullet[0].lower() + second_bullet[1:] if len(second_bullet) > 1 else second_bullet}"
        )
    p2 = " ".join(p2_parts) if p2_parts else sanitize_prose(str(master_resume.get("summary", "")))

    p3 = (
        f"I would welcome the chance to discuss how this experience maps to {company}'s technical roadmap "
        f"for the {title} position. Thank you for your time and consideration.\n\n"
        f"Sincerely,\n{name}"
    )
    letter = sanitize_prose(f"{p1}\n\n{p2}\n\n{p3}").replace("\n \n", "\n\n")
    return ensure_visa_sponsorship_note(letter, candidate_country, target_country)


def _extract_json_object(raw: str) -> dict[str, Any]:
    """Parse JSON from an LLM response, tolerating markdown fences if present."""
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


def _enforce_resume_integrity(
    master_resume: dict[str, Any],
    llm_payload: dict[str, Any],
    jd_keywords: list[str],
    jd_text: str,
    title: str,
    company: str,
    matched_keywords: list[str],
    candidate_country: str = "",
    target_country: str = "",
) -> tuple[dict[str, Any], str, list[str]]:
    """Apply LLM suggestions strictly inside verified guardrails; reject fabricated facts/metrics."""
    tailored = copy.deepcopy(master_resume)
    warnings: list[str] = []

    # 1. Summary
    raw_summary = llm_payload.get("summary")
    if isinstance(raw_summary, str) and 40 <= len(raw_summary.strip()) <= 650:
        candidate_summary = sanitize_prose(raw_summary)
        master_plain = resume_to_plain_text(master_resume)
        master_numbers = _extract_numbers(master_plain)
        summary_numbers = _extract_numbers(candidate_summary)
        invented_in_summary = summary_numbers - master_numbers
        master_skills = set(extract_keywords(master_plain, include_capitalized_freq=False))
        summary_skills = set(extract_keywords(candidate_summary, include_capitalized_freq=False))
        invented_skills = sorted(summary_skills - master_skills)
        first_name = str(master_resume.get("contact", {}).get("name", "") or "").strip().split(" ")[0].lower()
        orig_summary = str(master_resume.get("summary", "") or "").strip().lower()
        is_third_person_bio = bool(
            first_name
            and len(first_name) >= 3
            and candidate_summary.lower().startswith(first_name)
            and not orig_summary.startswith(first_name)
        )
        if invented_in_summary:
            warnings.append(
                f"Rejected LLM summary containing unverified numbers ({', '.join(sorted(invented_in_summary))})."
            )
            tailored["summary"] = _build_deterministic_summary(master_resume, title, matched_keywords)
        elif invented_skills:
            warnings.append(
                f"Rejected LLM summary containing unverified skills ({', '.join(invented_skills)})."
            )
            tailored["summary"] = _build_deterministic_summary(master_resume, title, matched_keywords)
        elif is_third_person_bio:
            tailored["summary"] = _build_deterministic_summary(master_resume, title, matched_keywords)
        else:
            tailored["summary"] = candidate_summary
    else:
        tailored["summary"] = _build_deterministic_summary(master_resume, title, matched_keywords)

    # 2. Experience bullets (strict count + numeric token preservation per role)
    proposed_roles = llm_payload.get("experience_bullets")
    for idx, role in enumerate(tailored.get("experience", [])):
        original_bullets: list[str] = list(role.get("bullets", []))
        role_numbers = set().union(*(_extract_numbers(b) for b in original_bullets)) if original_bullets else set()

        if (
            isinstance(proposed_roles, list)
            and idx < len(proposed_roles)
            and isinstance(proposed_roles[idx], list)
            and len(proposed_roles[idx]) == len(original_bullets)
        ):
            accepted_bullets: list[str] = []
            prev_verb = ""
            for b_idx, raw_b in enumerate(proposed_roles[idx]):
                if not isinstance(raw_b, str) or len(raw_b.strip()) < 20:
                    accepted_bullets.append(original_bullets[b_idx])
                    prev_verb = _leading_verb(original_bullets[b_idx])
                    continue
                cleaned_b = sanitize_prose(raw_b)
                invented_nums = _extract_numbers(cleaned_b) - role_numbers
                if invented_nums:
                    warnings.append(
                        f"Kept original bullet in {role.get('company', 'role')} (rejected unverified metric: {', '.join(sorted(invented_nums))})."
                    )
                    accepted_bullets.append(original_bullets[b_idx])
                    prev_verb = _leading_verb(original_bullets[b_idx])
                    continue
                verb = _leading_verb(cleaned_b)
                if prev_verb and verb == prev_verb and verb != _leading_verb(original_bullets[b_idx]):
                    accepted_bullets.append(original_bullets[b_idx])
                    prev_verb = _leading_verb(original_bullets[b_idx])
                    continue
                accepted_bullets.append(cleaned_b)
                prev_verb = verb
            role["bullets"] = _reorder_bullets_for_jd(accepted_bullets, jd_keywords, jd_text)
        else:
            role["bullets"] = _reorder_bullets_for_jd(original_bullets, jd_keywords, jd_text)

    # 3. Skills (reorder only; zero fabrication or deletion)
    tailored["skills"] = _reorder_skills_for_jd(tailored.get("skills", []), matched_keywords)

    # 4. Cover letter
    raw_cl = llm_payload.get("cover_letter")
    if isinstance(raw_cl, str) and 120 <= len(raw_cl.strip()) <= 2600:
        candidate_cl = _strip_leading_salutation(sanitize_prose(raw_cl).replace("\r\n", "\n"))
        master_numbers = _extract_numbers(resume_to_plain_text(master_resume))
        invented_cl_nums = _extract_numbers(candidate_cl) - master_numbers
        if invented_cl_nums:
            warnings.append(
                f"Replaced cover letter containing unverified numbers ({', '.join(sorted(invented_cl_nums))})."
            )
            cover_letter = _build_deterministic_cover_letter(
                master_resume, company, title, matched_keywords, candidate_country, target_country
            )
        else:
            cover_letter = ensure_visa_sponsorship_note(candidate_cl, candidate_country, target_country)
    else:
        cover_letter = _build_deterministic_cover_letter(
            master_resume, company, title, matched_keywords, candidate_country, target_country
        )

    return tailored, cover_letter, warnings


def _call_ollama(
    master_resume: dict[str, Any],
    jd_text: str,
    title: str,
    company: str,
    matched_keywords: list[str],
    missing_keywords: list[str],
    candidate_country: str = "",
    target_country: str = "",
) -> dict[str, Any]:
    """Query local Ollama /api/chat with strict JSON output and low temperature."""
    ollama_manager.ensure_server_running(timeout_seconds=5.0)
    sponsorship_rule = ""
    if (
        candidate_country
        and target_country
        and candidate_country.lower().replace("the ", "") != target_country.lower().replace("the ", "")
    ):
        sponsorship_rule = (
            f"\n7. In the cover letter, clearly mention that the candidate is currently based in "
            f"{candidate_country} and would require visa sponsorship upon receiving an offer to relocate to {target_country}."
        )
    system_prompt = (
        "You are a concise engineering resume editor. Rewrite ONLY the summary and draft a "
        "factual 3-paragraph cover letter (do NOT include a 'Dear ...' salutation line).\n"
        "STRICT RULES:\n"
        "1. NEVER invent companies, degrees, job titles, dates, certifications, or new numbers/metrics.\n"
        "2. Use direct, factual engineering prose. No AI cliches (delve, tapestry, testament, spearheaded, "
        "thrilled, passionate, synergy, leverage, cutting-edge, seamlessly, robust, utilize).\n"
        "3. Do NOT use em-dashes (—) or double hyphens (--).\n"
        "4. Only reference missing keywords if they genuinely relate to the candidate's existing work.\n"
        '5. Output ONLY valid JSON with keys: {"summary": string, "cover_letter": string}.'
        + sponsorship_rule
    )

    condensed_resume = {
        "name": master_resume.get("contact", {}).get("name", ""),
        "location": master_resume.get("contact", {}).get("location", ""),
        "summary": master_resume.get("summary", ""),
        "skills": [
            f"{g.get('category', '')}: {', '.join(g.get('items', [])[:15])}"
            for g in master_resume.get("skills", [])
        ],
        "recent_experience": [
            {
                "company": r.get("company", ""),
                "title": r.get("title", ""),
                "highlights": r.get("bullets", [])[:3],
            }
            for r in master_resume.get("experience", [])[:3]
        ],
    }

    user_prompt = (
        f"Target Role: {title}\n"
        f"Target Company: {company}\n"
        f"Already Matched Keywords: {', '.join(matched_keywords[:20])}\n"
        f"Missing JD Keywords (include only if truthful): {', '.join(missing_keywords[:12])}\n\n"
        f"Job Description:\n{jd_text[:2600]}\n\n"
        f"Candidate Master Resume Facts:\n{json.dumps(condensed_resume, ensure_ascii=False)}"
    )

    payload = {
        "model": OLLAMA_MODEL,
        "stream": False,
        "format": "json",
        "keep_alive": "5m",
        "options": {"temperature": 0.2, "num_ctx": 4096, "num_predict": 650},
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
        raise ValueError("Ollama returned empty or non-JSON content.")
    return parsed


def tailor_and_score(
    *,
    master_resume: dict[str, Any],
    jd_text: str,
    title: str,
    company: str,
    url: str = "",
) -> dict[str, Any]:
    """Score master resume, tailor via Ollama (with grounded fallback), enforce integrity, and re-score."""
    jd_keywords = extract_keywords(jd_text)
    candidate_country = detect_candidate_country(master_resume)
    target_country = detect_target_country(jd_text, title=title, company=company, url=url)
    before_text = resume_to_plain_text(master_resume)
    ats_before, matched_before, missing_before = score_resume_against_jd(
        before_text, jd_text, jd_keywords=jd_keywords
    )

    warnings: list[str] = []
    tailoring_mode = "ollama"

    try:
        llm_payload = _call_ollama(
            master_resume=master_resume,
            jd_text=jd_text,
            title=title,
            company=company,
            matched_keywords=matched_before,
            missing_keywords=missing_before,
            candidate_country=candidate_country,
            target_country=target_country,
        )
        tailored_resume, cover_letter_text, integrity_warnings = _enforce_resume_integrity(
            master_resume=master_resume,
            llm_payload=llm_payload,
            jd_keywords=jd_keywords,
            jd_text=jd_text,
            title=title,
            company=company,
            matched_keywords=matched_before,
            candidate_country=candidate_country,
            target_country=target_country,
        )
        warnings.extend(integrity_warnings)
    except Exception as exc:
        tailoring_mode = "deterministic_fallback"
        warnings.append(
            f"Ollama was unreachable or failed at {OLLAMA_BASE_URL} ({type(exc).__name__}). "
            "Applied deterministic keyword alignment and factual cover letter template. "
            "Run 'ollama serve' and pull your configured model for LLM rewriting."
        )
        tailored_resume = copy.deepcopy(master_resume)
        tailored_resume["summary"] = _build_deterministic_summary(master_resume, title, matched_before)
        tailored_resume["skills"] = _reorder_skills_for_jd(tailored_resume.get("skills", []), matched_before)
        for role in tailored_resume.get("experience", []):
            role["bullets"] = _reorder_bullets_for_jd(list(role.get("bullets", [])), jd_keywords, jd_text)
        cover_letter_text = _build_deterministic_cover_letter(
            master_resume,
            company,
            title,
            matched_before,
            candidate_country=candidate_country,
            target_country=target_country,
        )

    after_text = resume_to_plain_text(tailored_resume)
    ats_after, matched_after, missing_after = score_resume_against_jd(
        after_text, jd_text, jd_keywords=jd_keywords
    )
    # Never allow an LLM summary rewrite to lower ATS score below the original resume.
    if ats_after.total < ats_before.total:
        tailored_resume["summary"] = _build_deterministic_summary(master_resume, title, matched_before)
        after_text = resume_to_plain_text(tailored_resume)
        ats_after, matched_after, missing_after = score_resume_against_jd(
            after_text, jd_text, jd_keywords=jd_keywords
        )
    newly_matched = [kw for kw in matched_after if kw not in matched_before]

    return {
        "tailored_resume": tailored_resume,
        "cover_letter_text": cover_letter_text,
        "tailoring_mode": tailoring_mode,
        "warnings": warnings,
        "ats_before": ats_before,
        "ats_after": ats_after,
        "matched_keywords": matched_after,
        "missing_keywords": missing_after,
        "newly_matched_keywords": newly_matched,
    }

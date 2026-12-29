// Starter master resume profile used until the user uploads their own PDF/DOCX/TXT/JSON.

export const DEFAULT_MASTER_RESUME = {
  contact: {
    name: "Alex Chen",
    headline: "Full-Stack & AI Software Engineer",
    email: "alex.chen@example.com",
    phone: "+65 9123 4567",
    location: "Singapore",
  },
  links: [
    { label: "LinkedIn", url: "https://www.linkedin.com/in/alex-chen-dev" },
    { label: "GitHub", url: "https://github.com/alexchen-dev" },
    { label: "Medium", url: "https://medium.com/@alexchen.dev" },
    { label: "Portfolio", url: "https://alexchen.dev" },
  ],
  summary:
    "Software Engineer with 5+ years of experience building production Python and TypeScript backends, distributed data pipelines, and applied LLM systems. Focused on predictable latency, clean API contracts, automated testing, and measurable operational reliability across AWS and Kubernetes deployments. Writes regularly on backend architecture and practical machine learning engineering.",
  skills: [
    {
      category: "Languages",
      items: ["Python", "TypeScript", "JavaScript", "SQL", "Go", "Bash"],
    },
    {
      category: "Backend & Distributed Systems",
      items: [
        "FastAPI",
        "Django",
        "Node.js",
        "REST API",
        "GraphQL",
        "gRPC",
        "PostgreSQL",
        "Redis",
        "Kafka",
        "Microservices",
        "SQLite",
      ],
    },
    {
      category: "AI & Data Engineering",
      items: [
        "PyTorch",
        "Sentence Transformers",
        "LLM",
        "RAG",
        "Embeddings",
        "Vector Database",
        "Scikit-learn",
        "Pandas",
        "NumPy",
        "Airflow",
      ],
    },
    {
      category: "Frontend & Web",
      items: ["React", "Next.js", "HTML", "CSS", "Chrome Extensions", "WebSockets"],
    },
    {
      category: "Cloud, DevOps & Testing",
      items: [
        "AWS",
        "Docker",
        "Kubernetes",
        "Terraform",
        "CI/CD",
        "GitHub Actions",
        "Linux",
        "Git",
        "Pytest",
        "OAuth2",
      ],
    },
  ],
  experience: [
    {
      company: "Meridian FinTech Labs",
      title: "Senior Software Engineer (Backend & AI)",
      location: "Singapore",
      dates: "2023 - Present",
      url: "https://github.com/alexchen-dev/meridian-retrieval-notes",
      bullets: [
        "Designed and maintained FastAPI microservices handling 18,000 requests per minute for transaction enrichment and risk scoring on PostgreSQL and Redis.",
        "Built a hybrid semantic search and RAG pipeline using sentence embeddings and a vector database, reducing analyst document lookup time by 42%.",
        "Implemented asynchronous Kafka ingestion workers with idempotent retries and dead-letter queues, cutting dropped settlement events from 1.8% to 0.02%.",
        "Standardized CI/CD pipelines in GitHub Actions with Pytest integration suites, Docker layer caching, and canary Kubernetes rollouts, trimming deploy lead time by 55%.",
        "Instrumented p95 API latency, token usage, and SQL query plans across AWS EKS clusters to eliminate three recurring peak-hour bottlenecks.",
      ],
    },
    {
      company: "HarborCloud Analytics",
      title: "Software Engineer, Platform",
      location: "Singapore",
      dates: "2021 - 2023",
      url: "",
      bullets: [
        "Developed multi-tenant REST API and GraphQL gateways in Python and TypeScript serving 120+ enterprise logistics accounts with strict OAuth2 role-based access.",
        "Migrated nightly batch ETL jobs from ad-hoc cron scripts to Apache Airflow DAGs backed by Pandas and PostgreSQL partitioning, lowering report runtime from 95 minutes to 28 minutes.",
        "Created a React and WebSockets operations dashboard providing live shipment anomaly alerts and automated CSV/PDF export workflows.",
        "Authored Terraform modules for AWS RDS, SQS, and ECS services, enabling reproducible staging environments in under 12 minutes.",
        "Mentored four junior engineers through structured code reviews, API schema design docs, and on-call incident postmortems.",
      ],
    },
    {
      company: "Northstar Digital Systems",
      title: "Software Engineer",
      location: "Kuala Lumpur / Remote",
      dates: "2019 - 2021",
      url: "",
      bullets: [
        "Shipped customer-facing billing and subscription APIs in Django and Node.js processing SGD 4.2M in annual recurring invoices with zero reconciliation discrepancies.",
        "Optimized PostgreSQL indexing and Redis read-through caching for high-traffic reporting endpoints, reducing median response times from 640ms to 145ms.",
        "Introduced automated unit testing and contract tests across 14 backend services, raising critical-path coverage from 38% to 84%.",
        "Built internal CLI automation scripts in Python and Bash to streamline database migrations and Linux container log triage.",
      ],
    },
  ],
  projects: [
    {
      name: "LocalDocIndex",
      tech: "Python, FastAPI, Sentence Transformers, SQLite",
      dates: "2025",
      url: "https://github.com/alexchen-dev/localdocindex",
      bullets: [
        "Built a local-first semantic document search server indexing 25,000+ Markdown and PDF pages with quantized embeddings inside a 500 MB RAM budget.",
        "Added deterministic citation tracking and REST API endpoints for desktop and browser extension clients.",
      ],
    },
    {
      name: "SchemaDiff CI",
      tech: "TypeScript, Node.js, PostgreSQL, GitHub Actions",
      dates: "2024",
      url: "https://github.com/alexchen-dev/schemadiff-ci",
      bullets: [
        "Released an open-source pull request check that flags breaking OpenAPI and SQL migration changes before merge.",
        "Adopted by 180+ GitHub repositories with zero external telemetry and automated Docker packaging.",
      ],
    },
  ],
  education: [
    {
      degree: "Bachelor of Engineering in Computer Science",
      institution: "Nanyang Technological University",
      location: "Singapore",
      dates: "2015 - 2019",
      details:
        "Honours (Distinction). Coursework: Distributed Systems, Algorithms, Database Management, Machine Learning.",
    },
  ],
  certifications: [
    {
      name: "AWS Certified Solutions Architect - Associate",
      issuer: "Amazon Web Services",
      year: "2024",
      url: "https://aws.amazon.com/certification/",
    },
    {
      name: "Deep Learning Specialization",
      issuer: "DeepLearning.AI",
      year: "2023",
      url: "https://www.coursera.org/specializations/deep-learning",
    },
  ],
};

export function summarizeMasterResume(resume) {
  const contact = resume?.contact && typeof resume.contact === "object" ? resume.contact : {};
  const seenUrl = new Set();
  const links = [];
  const pushLink = (label, url) => {
    const clean = String(url || "").trim();
    if (!clean) return;
    const key = clean.toLowerCase().replace(/\/+$/, "");
    if (seenUrl.has(key)) return;
    seenUrl.add(key);
    links.push({ label: String(label || "Link"), url: clean });
  };
  if (contact.phone_url) pushLink(contact.phone || "Phone", contact.phone_url);
  for (const l of Array.isArray(resume?.links) ? resume.links : []) {
    if (l && typeof l === "object" && l.url) pushLink(l.label, l.url);
  }
  for (const a of Array.isArray(resume?.inline_links) ? resume.inline_links : []) {
    if (a && typeof a === "object" && a.url && !a.url.toLowerCase().startsWith("mailto:")) {
      pushLink(a.text, a.url);
    }
  }
  const skillsCount = Array.isArray(resume?.skills)
    ? resume.skills.reduce(
        (acc, g) => acc + (Array.isArray(g?.items) ? g.items.length : 0),
        0
      )
    : 0;
  const email = String(contact.email || "");
  return {
    name: String(contact.name || "Candidate"),
    headline: String(contact.headline || ""),
    email,
    phone: String(contact.phone || ""),
    location: String(contact.location || ""),
    links,
    skills_count: skillsCount,
    experience_count: Array.isArray(resume?.experience) ? resume.experience.length : 0,
    projects_count: Array.isArray(resume?.projects) ? resume.projects.length : 0,
    education_count: Array.isArray(resume?.education) ? resume.education.length : 0,
    is_starter_template: email.trim().toLowerCase() === "alex.chen@example.com",
  };
}

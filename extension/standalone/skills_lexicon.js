// Canonical technical keyword extraction, ATS scoring helpers, and anti-fabrication guardrails.

export const SKILL_LEXICON = {
  Python: ["python", "python3"],
  TypeScript: ["typescript", "ts"],
  JavaScript: ["javascript", "js", "ecmascript"],
  SQL: ["sql"],
  Go: ["golang", "go language"],
  Rust: ["rust"],
  Java: ["java"],
  Kotlin: ["kotlin"],
  "C++": ["c++", "cpp"],
  "C#": ["c#", "csharp"],
  Ruby: ["ruby"],
  PHP: ["php"],
  Swift: ["swift"],
  Scala: ["scala"],
  Bash: ["bash", "shell scripting"],
  FastAPI: ["fastapi"],
  Django: ["django"],
  Flask: ["flask"],
  "Node.js": ["node.js", "nodejs", "node js"],
  Express: ["express.js", "expressjs"],
  NestJS: ["nestjs"],
  "Spring Boot": ["spring boot", "springboot"],
  ".NET": [".net", "dotnet", "asp.net"],
  "Ruby on Rails": ["ruby on rails", "rails"],
  React: ["react", "react.js", "reactjs"],
  "Next.js": ["next.js", "nextjs"],
  "Vue.js": ["vue.js", "vuejs", "vue"],
  Angular: ["angular"],
  Svelte: ["svelte"],
  HTML: ["html", "html5"],
  CSS: ["css", "css3"],
  "Tailwind CSS": ["tailwind", "tailwind css"],
  GraphQL: ["graphql"],
  "REST API": ["rest api", "rest apis", "restful api", "restful apis", "restful"],
  gRPC: ["grpc"],
  OpenAPI: ["openapi", "swagger"],
  WebSockets: ["websocket", "websockets"],
  "Chrome Extensions": ["chrome extension", "chrome extensions", "manifest v3"],
  PostgreSQL: ["postgresql", "postgres"],
  MySQL: ["mysql"],
  SQLite: ["sqlite"],
  MongoDB: ["mongodb", "mongo"],
  Redis: ["redis"],
  Elasticsearch: ["elasticsearch", "opensearch"],
  DynamoDB: ["dynamodb"],
  Cassandra: ["cassandra"],
  BigQuery: ["bigquery"],
  Snowflake: ["snowflake"],
  Databricks: ["databricks"],
  Kafka: ["kafka", "apache kafka"],
  RabbitMQ: ["rabbitmq"],
  SQS: ["sqs", "aws sqs"],
  Celery: ["celery"],
  Microservices: ["microservice", "microservices"],
  "Distributed Systems": ["distributed system", "distributed systems"],
  "System Design": ["system design"],
  "Event-Driven Architecture": ["event-driven", "event driven"],
  ETL: ["etl", "elt"],
  Airflow: ["airflow", "apache airflow"],
  dbt: ["dbt"],
  Spark: ["apache spark", "pyspark", "spark"],
  Pandas: ["pandas"],
  NumPy: ["numpy"],
  Polars: ["polars"],
  DuckDB: ["duckdb"],
  PyTorch: ["pytorch"],
  TensorFlow: ["tensorflow"],
  "Scikit-learn": ["scikit-learn", "sklearn"],
  XGBoost: ["xgboost"],
  "Machine Learning": ["machine learning", "ml engineering"],
  "Deep Learning": ["deep learning"],
  NLP: ["nlp", "natural language processing"],
  "Computer Vision": ["computer vision"],
  LLM: ["llm", "llms", "large language model", "large language models"],
  RAG: ["rag", "retrieval augmented generation", "retrieval-augmented generation"],
  Embeddings: ["embedding", "embeddings", "semantic search"],
  "Sentence Transformers": ["sentence transformers", "sentence-transformers"],
  "Vector Database": [
    "vector database",
    "vector db",
    "pgvector",
    "pinecone",
    "qdrant",
    "weaviate",
    "chroma",
    "faiss",
  ],
  Transformers: ["hugging face", "huggingface", "transformers", "transformers.js"],
  LangChain: ["langchain"],
  LlamaIndex: ["llamaindex"],
  WebGPU: ["webgpu"],
  WebAssembly: ["webassembly", "wasm"],
  ONNX: ["onnx", "onnxruntime"],
  MLOps: ["mlops"],
  MLflow: ["mlflow"],
  Docker: ["docker", "containerization", "containers"],
  Kubernetes: ["kubernetes", "k8s", "eks", "gke", "aks"],
  Helm: ["helm"],
  Terraform: ["terraform", "iac", "infrastructure as code"],
  AWS: ["aws", "amazon web services"],
  "AWS RDS": ["rds", "aws rds"],
  "AWS S3": ["aws s3", "s3"],
  "AWS Lambda": ["aws lambda"],
  "AWS ECS": ["ecs", "aws ecs"],
  GCP: ["gcp", "google cloud", "google cloud platform"],
  Azure: ["azure", "microsoft azure"],
  "CI/CD": ["ci/cd", "cicd", "continuous integration", "continuous delivery"],
  "GitHub Actions": ["github actions"],
  "GitLab CI": ["gitlab ci"],
  Jenkins: ["jenkins"],
  Linux: ["linux", "unix"],
  Git: ["git"],
  Nginx: ["nginx"],
  Prometheus: ["prometheus"],
  Grafana: ["grafana"],
  Datadog: ["datadog"],
  OpenTelemetry: ["opentelemetry", "otel"],
  Pytest: ["pytest"],
  "Unit Testing": ["unit test", "unit tests", "unit testing"],
  "Integration Testing": ["integration test", "integration tests", "integration testing"],
  Playwright: ["playwright"],
  Cypress: ["cypress"],
  Jest: ["jest"],
  OAuth2: ["oauth", "oauth2", "oauth 2.0", "oidc"],
  JWT: ["jwt", "json web token"],
  RBAC: ["rbac", "role-based access"],
  Agile: ["agile", "scrum", "kanban"],
  Observability: ["observability"],
  Caching: ["caching", "read-through cache"],
  Partitioning: ["partitioning"],
  Indexing: ["indexing"],
  Asyncio: ["asyncio", "asynchronous"],
  Concurrency: ["concurrency", "multithreading"],
  Idempotency: ["idempotent", "idempotency"],
  "Dead-Letter Queues": ["dead-letter", "dlq"],
  "API Design": ["api design"],
  "Data Pipelines": ["data pipeline", "data pipelines"],
  "Data Engineering": ["data engineering"],
  "Prompt Engineering": ["prompt engineering"],
  "Fine-Tuning": ["fine-tuning", "fine tuning", "lora"],
  "A/B Testing": ["a/b testing", "experimentation"],
  "Multi-Tenant": ["multi-tenant", "multitenant"],
  SaaS: ["saas"],
  FinTech: ["fintech", "payments", "settlement"],
  Serverless: ["serverless"],
  GitOps: ["gitops", "argocd", "argo cd"],
  Accessibility: ["accessibility", "a11y", "wcag"],
  "Performance Optimization": ["latency", "performance optimization", "throughput"],
  "Local-First": ["local-first"],
  "High Availability": ["high availability", "sla", "slo"],
  "Site Reliability": ["sre", "site reliability"],
};

const COMMON_STOP_CAPITALIZED = new Set([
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
]);

const BANNED_CLICHES = [
  ["delve into", "examine"],
  ["delve", "explore"],
  ["tapestry", "mix"],
  ["testament", "evidence"],
  ["spearheaded", "led"],
  ["spearheading", "leading"],
  ["thrilled to", "glad to"],
  ["passionate about", "focused on"],
  ["synergies", "shared gains"],
  ["synergy", "alignment"],
  ["leveraging", "using"],
  ["leveraged", "used"],
  ["leverage", "use"],
  ["cutting-edge", "modern"],
  ["seamlessly", "cleanly"],
  ["seamless", "smooth"],
  ["game-changer", "significant improvement"],
  ["rockstar", "strong"],
  ["ninja", "specialist"],
  ["holistic", "end-to-end"],
  ["robust", "reliable"],
  ["utilizing", "using"],
  ["utilized", "used"],
  ["utilize", "use"],
];

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildAliasRegex(alias) {
  const escaped = escapeRegex(alias);
  const left = /^[a-z0-9]/i.test(alias) ? "(?<![a-z0-9+#])" : "(?<!\\w)";
  const right = /[a-z0-9]$/i.test(alias) ? "(?![a-z0-9+#])" : "(?!\\w)";
  return new RegExp(`${left}${escaped}${right}`, "i");
}

const COMPILED_ALIASES = Object.entries(SKILL_LEXICON).flatMap(([canonical, aliases]) =>
  [...new Set(aliases)]
    .toSorted((a, b) => b.length - a.length)
    .map((alias) => ({ canonical, regex: buildAliasRegex(alias) }))
);

export function resumeToPlainText(resume) {
  const parts = [];
  if (resume?.contact?.headline) parts.push(String(resume.contact.headline));
  if (resume?.summary) parts.push(String(resume.summary));
  for (const group of resume?.skills || []) {
    parts.push(`${group.category || ""}: ${(group.items || []).join(", ")}`);
  }
  for (const role of resume?.experience || []) {
    parts.push(`${role.title || ""} at ${role.company || ""}`);
    for (const b of role.bullets || []) parts.push(String(b));
  }
  for (const proj of resume?.projects || []) {
    parts.push(`${proj.name || ""} (${proj.tech || ""})`);
    for (const b of proj.bullets || []) parts.push(String(b));
  }
  for (const edu of resume?.education || []) {
    parts.push(`${edu.degree || ""} ${edu.institution || ""} ${edu.details || ""}`);
  }
  for (const cert of resume?.certifications || []) {
    parts.push(`${cert.name || ""} ${cert.issuer || ""}`);
  }
  return parts.filter((p) => p.trim()).join("\n");
}

export function extractKeywords(text, includeCapitalizedFreq = true) {
  const found = [];
  const seen = new Set();
  for (const { canonical, regex } of COMPILED_ALIASES) {
    if (seen.has(canonical)) continue;
    if (regex.test(text)) {
      seen.add(canonical);
      found.push(canonical);
    }
  }
  if (includeCapitalizedFreq) {
    const counts = new Map();
    const matches = text.match(/\b[A-Z][A-Za-z0-9+#.-]{1,15}\b/g) || [];
    for (const raw of matches) {
      const tok = raw.replace(/[.,;:]+$/, "");
      counts.set(tok, (counts.get(tok) || 0) + 1);
    }
    const lowerSeen = new Set([...seen].map((s) => s.toLowerCase()));
    const sorted = [...counts.entries()].toSorted((a, b) => b[1] - a[1]).slice(0, 30);
    for (const [tok, count] of sorted) {
      if (count < 2 || COMMON_STOP_CAPITALIZED.has(tok) || seen.has(tok)) continue;
      if (tok.length < 2 || /^\d+$/.test(tok) || lowerSeen.has(tok.toLowerCase())) continue;
      if (
        /^[A-Z]{2,6}$/.test(tok) ||
        /[+#.]/.test(tok) ||
        (/[a-z]/.test(tok) && /[A-Z]/.test(tok.slice(1)))
      ) {
        seen.add(tok);
        lowerSeen.add(tok.toLowerCase());
        found.push(tok);
      }
    }
  }
  return found;
}

export function computeKeywordCoverage(resumeText, jdKeywords) {
  const lower = resumeText.toLowerCase();
  const matched = [];
  const missing = [];
  for (const kw of jdKeywords) {
    const aliases = SKILL_LEXICON[kw] || [kw.toLowerCase()];
    const hit = aliases.some((alias) => buildAliasRegex(alias).test(lower));
    if (hit) matched.push(kw);
    else missing.push(kw);
  }
  const keyword_coverage =
    jdKeywords.length > 0 ? Math.round((matched.length / jdKeywords.length) * 1000) / 10 : 100.0;
  return { matched, missing, keyword_coverage };
}

export function lexicalSimilarityScore(resumeText, jdText) {
  const rTokens = new Set((resumeText.toLowerCase().match(/[a-z0-9+#.-]{2,}/g) || []));
  const jTokens = new Set((jdText.toLowerCase().match(/[a-z0-9+#.-]{2,}/g) || []));
  if (jTokens.size === 0) return 0.0;
  let overlap = 0;
  for (const t of jTokens) {
    if (rTokens.has(t)) overlap += 1;
  }
  return Math.round(Math.max(0, Math.min(100, (overlap / jTokens.size) * 140)) * 10) / 10;
}

export function chunkText(text, wordsPerChunk = 160, overlap = 30) {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  if (words.length <= wordsPerChunk) return [text];
  const chunks = [];
  const step = Math.max(1, wordsPerChunk - overlap);
  for (let start = 0; start < words.length; start += step) {
    chunks.push(words.slice(start, start + wordsPerChunk).join(" "));
    if (start + wordsPerChunk >= words.length) break;
  }
  return chunks;
}

export function sanitizeProse(text) {
  let cleaned = String(text || "")
    .replaceAll("—", ", ")
    .replaceAll("–", "-")
    .replaceAll("--", ", ");
  for (const [cliche, replacement] of BANNED_CLICHES) {
    const regex = new RegExp(`\\b${escapeRegex(cliche)}\\b`, "gi");
    cleaned = cleaned.replace(regex, (m) =>
      m[0] === m[0].toUpperCase()
        ? replacement.charAt(0).toUpperCase() + replacement.slice(1)
        : replacement
    );
  }
  return cleaned
    .replace(/\s+,/g, ",")
    .replace(/,\s*,/g, ",")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function extractNumbers(text) {
  const matches = String(text || "").match(/\b\d+(?:[.,]\d+)?%?\b/g) || [];
  return new Set(matches.map((m) => m.replaceAll(",", "")));
}

function bulletRelevance(bullet, jdKeywords, jdWords) {
  const lower = bullet.toLowerCase();
  let kwHits = 0;
  for (const kw of jdKeywords) {
    const aliases = SKILL_LEXICON[kw] || [kw.toLowerCase()];
    if (aliases.some((alias) => lower.includes(alias))) kwHits += 1;
  }
  const bulletWords = new Set(lower.match(/[a-z0-9+#]{3,}/g) || []);
  let tokenHits = 0;
  for (const w of bulletWords) {
    if (jdWords.has(w)) tokenHits += 1;
  }
  return [kwHits, tokenHits];
}

export function reorderSkillsForJd(skills, matchedKeywords) {
  const matchedLower = new Set(matchedKeywords.map((k) => k.toLowerCase()));
  for (const kw of matchedKeywords) {
    for (const alias of SKILL_LEXICON[kw] || []) {
      matchedLower.add(alias.toLowerCase());
    }
  }

  return (skills || [])
    .map((group, idx) => {
      const items = [...(group.items || [])];
      const sortedItems = items
        .map((item, i) => ({ item, i, hit: matchedLower.has(item.toLowerCase()) ? 0 : 1 }))
        .toSorted((a, b) => a.hit - b.hit || a.i - b.i)
        .map((x) => x.item);
      const hitCount = sortedItems.filter((item) => matchedLower.has(item.toLowerCase())).length;
      return {
        hitCount,
        idx,
        group: { category: String(group.category || "Skills"), items: sortedItems },
      };
    })
    .toSorted((a, b) => b.hitCount - a.hitCount || a.idx - b.idx)
    .map((x) => x.group);
}

export function reorderBulletsForJd(bullets, jdKeywords, jdText) {
  const jdWords = new Set(jdText.toLowerCase().match(/[a-z0-9+#]{3,}/g) || []);
  return (bullets || [])
    .map((b, i) => {
      const [kwHits, tokenHits] = bulletRelevance(b, jdKeywords, jdWords);
      return { b, i, kwHits, tokenHits };
    })
    .toSorted((a, b) => b.kwHits - a.kwHits || b.tokenHits - a.tokenHits || a.i - b.i)
    .map((x) => x.b);
}

export function buildDeterministicSummary(masterResume, title, matchedKeywords) {
  const baseSummary = sanitizeProse(masterResume?.summary || "");
  if (!matchedKeywords || matchedKeywords.length === 0) return baseSummary;
  const highlighted = matchedKeywords.slice(0, 6).join(", ");
  if (baseSummary.toLowerCase().includes(highlighted.toLowerCase())) return baseSummary;
  const addition = `Relevant stack for ${sanitizeProse(title)}: ${highlighted}.`;
  const combined = `${baseSummary} ${addition}`.trim();
  if (combined.length > 620) {
    return `${combined.slice(0, 617).replace(/\s+\S*$/, "")}.`;
  }
  return combined;
}

const COUNTRY_PATTERNS = [
  ["Sri Lanka", /\b(?:sri\s+lanka|colombo|kandy|galle)\b|\.lk\b/gi],
  ["Singapore", /\b(?:singapore|sg\b|sgd|foundit\.sg|jobstreet\.com\.sg|sg\.jobstreet\.com)\b|\.sg\b/gi],
  ["Lithuania", /\b(?:lithuania|lithuanian|vilnius|vilniuje|kaunas|klaipeda)\b|\.lt\b/gi],
  ["Indonesia", /\b(?:indonesia|jakarta|bali|surabaya|bandung|tangerang|bekasi|eka\s+hospital)\b|\.id\b/gi],
  ["United Kingdom", /\b(?:united\s+kingdom|london|manchester|edinburgh|birmingham|bristol|uk\b)\b|\.co\.uk\b/gi],
  ["the United Arab Emirates", /\b(?:united\s+arab\s+emirates|dubai|abu\s+dhabi|uae\b)\b|\.ae\b/gi],
  ["the United States", /\b(?:united\s+states|usa\b|new\s+york|san\s+francisco|seattle|austin|boston|chicago|california)\b/gi],
  ["Australia", /\b(?:australia|sydney|melbourne|brisbane|perth|adelaide)\b|\.com\.au\b/gi],
  ["Germany", /\b(?:germany|berlin|munich|frankfurt|hamburg)\b|\.de\b/gi],
  ["the Netherlands", /\b(?:netherlands|amsterdam|rotterdam|utrecht|eindhoven)\b|\.nl\b/gi],
  ["Canada", /\b(?:canada|toronto|vancouver|montreal|ottawa|calgary)\b|\.ca\b/gi],
  ["Malaysia", /\b(?:malaysia|kuala\s+lumpur|penang|cyberjaya|selangor)\b|\.com\.my\b/gi],
  ["Japan", /\b(?:japan|tokyo|osaka|kyoto)\b|\.jp\b/gi],
  ["Ireland", /\b(?:ireland|dublin|cork|galway)\b|\.ie\b/gi],
  ["Sweden", /\b(?:sweden|stockholm|gothenburg)\b|\.se\b/gi],
  ["Switzerland", /\b(?:switzerland|zurich|geneva|basel)\b|\.ch\b/gi],
  ["France", /\b(?:france|paris|lyon)\b|\.fr\b/gi],
  ["New Zealand", /\b(?:new\s+zealand|auckland|wellington)\b|\.co\.nz\b/gi],
  ["Estonia", /\b(?:estonia|tallinn|tartu)\b|\.ee\b/gi],
  ["Latvia", /\b(?:latvia|riga)\b|\.lv\b/gi],
  ["Poland", /\b(?:poland|warsaw|krakow|wroclaw|gdansk)\b|\.pl\b/gi],
  ["Denmark", /\b(?:denmark|copenhagen|aarhus)\b|\.dk\b/gi],
  ["Norway", /\b(?:norway|oslo|bergen)\b|\.no\b/gi],
  ["Finland", /\b(?:finland|helsinki|tampere)\b|\.fi\b/gi],
  ["Austria", /\b(?:austria|vienna)\b|\.at\b/gi],
  ["Belgium", /\b(?:belgium|brussels|antwerp)\b|\.be\b/gi],
  ["Spain", /\b(?:spain|madrid|barcelona)\b|\.es\b/gi],
  ["Italy", /\b(?:italy|milan|rome)\b|\.it\b/gi],
  ["Portugal", /\b(?:portugal|lisbon|porto)\b|\.pt\b/gi],
  ["Czech Republic", /\b(?:czech\s+republic|czechia|prague|brno)\b|\.cz\b/gi],
  ["Luxembourg", /\b(?:luxembourg)\b|\.lu\b/gi],
  ["India", /\b(?:india|bengaluru|bangalore|mumbai|hyderabad|chennai|pune|delhi)\b|\.in\b/gi],
  ["Hong Kong", /\b(?:hong\s+kong)\b|\.hk\b/gi],
  ["Qatar", /\b(?:qatar|doha)\b|\.qa\b/gi],
  ["Saudi Arabia", /\b(?:saudi\s+arabia|riyadh|jeddah)\b|\.sa\b/gi],
];

export function detectCandidateCountry(resume) {
  const location = String(resume?.contact?.location || "").trim();
  if (!location) return "";
  for (const [country, regex] of COUNTRY_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(location)) return country;
  }
  const parts = location.split(",").map((p) => p.trim()).filter(Boolean);
  return parts.length >= 2 ? parts.at(-1) : "";
}

export function detectTargetCountry(jdText, title = "", company = "", url = "") {
  const locMatch = String(jdText || "").slice(0, 500).match(/^\s*Location:\s*(.+)$/im);
  const explicitLoc = locMatch?.[1] || "";
  if (explicitLoc) {
    for (const [country, regex] of COUNTRY_PATTERNS) {
      regex.lastIndex = 0;
      if (regex.test(explicitLoc)) return country;
    }
  }
  const haystack = `${title}\n${company}\n${url}\n${String(jdText || "").slice(0, 3500)}`;
  const headerZone = `${title}\n${url}`;
  let bestCountry = "";
  let bestScore = 0;
  for (const [country, regex] of COUNTRY_PATTERNS) {
    const hits = (haystack.match(regex) || []).length;
    const headerHits = (headerZone.match(regex) || []).length;
    const score = hits + headerHits * 3;
    if (score > bestScore) {
      bestScore = score;
      bestCountry = country;
    }
  }
  return bestCountry;
}

export function ensureVisaSponsorshipNote(coverLetter, candidateCountry, targetCountry) {
  if (!candidateCountry || !targetCountry) return coverLetter;
  const norm = (s) => s.toLowerCase().replace(/^the\s+/, "").trim();
  if (norm(candidateCountry) === norm(targetCountry)) return coverLetter;

  const lower = String(coverLetter || "").toLowerCase();
  if (lower.includes("sponsorship") && lower.includes(candidateCountry.toLowerCase())) {
    return coverLetter;
  }

  const note = `I am currently based in ${candidateCountry} and would require visa sponsorship upon receiving an offer to relocate to ${targetCountry}.`;
  const paragraphs = String(coverLetter || "")
    .trim()
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return note;
  if (/^(?:sincerely|best\s+regards|kind\s+regards|regards|warm\s+regards)\b/i.test(paragraphs.at(-1))) {
    paragraphs.splice(paragraphs.length - 1, 0, note);
  } else {
    paragraphs.push(note);
  }
  return paragraphs.join("\n\n");
}

function stripLeadingSalutation(text) {
  return String(text || "")
    .trim()
    .replace(/^dear\s+[^,\n]{1,60}[,:]\s*(?:\n+\s*)?/i, "")
    .trim();
}

export function buildDeterministicCoverLetter(
  masterResume,
  company,
  title,
  matchedKeywords,
  candidateCountry = "",
  targetCountry = ""
) {
  const name = masterResume?.contact?.name || "Candidate";
  const roles = masterResume?.experience || [];
  const recent = roles[0] || {};
  const second = roles[1] || {};
  const topSkills =
    matchedKeywords && matchedKeywords.length > 0
      ? matchedKeywords.slice(0, 5).join(", ")
      : "production backend and AI systems";

  const lowerFirst = (s) => (s && s.length > 1 ? s[0].toLowerCase() + s.slice(1) : s);
  const p1 = `I am applying for the ${title} role at ${company}. My recent engineering work focuses on ${topSkills}, with direct ownership from API design through production deployment and reliability tuning.`;
  const p2Parts = [];
  if (recent.company && recent.bullets?.[0]) {
    p2Parts.push(
      `At ${recent.company} (${recent.title || "Software Engineer"}), I ${lowerFirst(sanitizeProse(recent.bullets[0]))}`
    );
  }
  if (second.company && second.bullets?.[0]) {
    p2Parts.push(
      `Previously at ${second.company}, I ${lowerFirst(sanitizeProse(second.bullets[0]))}`
    );
  }
  const p2 = p2Parts.length > 0 ? p2Parts.join(" ") : sanitizeProse(masterResume?.summary || "");
  const p3 = `I would welcome the chance to discuss how this experience maps to ${company}'s technical roadmap for the ${title} position. Thank you for your time and consideration.\n\nSincerely,\n${name}`;
  const letter = sanitizeProse(`${p1}\n\n${p2}\n\n${p3}`);
  return ensureVisaSponsorshipNote(letter, candidateCountry, targetCountry);
}

export function enforceResumeIntegrity(
  masterResume,
  llmPayload,
  jdKeywords,
  jdText,
  title,
  company,
  matchedKeywords,
  url = ""
) {
  const tailored = structuredClone(masterResume);
  const warnings = [];
  const masterNumbers = extractNumbers(resumeToPlainText(masterResume));
  const candidateCountry = detectCandidateCountry(masterResume);
  const targetCountry = detectTargetCountry(jdText, title, company, url);

  // 1. Summary
  const rawSummary = llmPayload?.summary;
  if (typeof rawSummary === "string" && rawSummary.trim().length >= 40 && rawSummary.trim().length <= 650) {
    const cleanedSummary = sanitizeProse(rawSummary);
    const masterPlain = resumeToPlainText(masterResume);
    const invented = [...extractNumbers(cleanedSummary)].filter((n) => !masterNumbers.has(n));
    const masterSkills = new Set(extractKeywords(masterPlain, false));
    const inventedSkills = extractKeywords(cleanedSummary, false).filter((s) => !masterSkills.has(s));
    const firstName = String(masterResume?.contact?.name || "").trim().split(/\s+/)[0].toLowerCase();
    const origSummary = String(masterResume?.summary || "").trim().toLowerCase();
    const isThirdPerson =
      firstName.length >= 3 &&
      cleanedSummary.toLowerCase().startsWith(firstName) &&
      !origSummary.startsWith(firstName);
    if (invented.length > 0) {
      warnings.push(
        `Rejected LLM summary containing unverified numbers (${invented.join(", ")}).`
      );
      tailored.summary = buildDeterministicSummary(masterResume, title, matchedKeywords);
    } else if (inventedSkills.length > 0) {
      warnings.push(
        `Rejected LLM summary containing unverified skills (${inventedSkills.join(", ")}).`
      );
      tailored.summary = buildDeterministicSummary(masterResume, title, matchedKeywords);
    } else if (isThirdPerson) {
      tailored.summary = buildDeterministicSummary(masterResume, title, matchedKeywords);
    } else {
      tailored.summary = cleanedSummary;
    }
  } else {
    tailored.summary = buildDeterministicSummary(masterResume, title, matchedKeywords);
  }

  // 2. Experience bullets (always keep original facts/metrics, reorder by JD relevance)
  for (const role of tailored.experience || []) {
    role.bullets = reorderBulletsForJd(role.bullets || [], jdKeywords, jdText);
  }

  // 3. Skills (reorder only; zero additions or deletions)
  tailored.skills = reorderSkillsForJd(tailored.skills || [], matchedKeywords);

  // 4. Cover letter
  let coverLetter;
  const rawCl = llmPayload?.cover_letter;
  if (typeof rawCl === "string" && rawCl.trim().length >= 120 && rawCl.trim().length <= 2600) {
    const cleanedCl = stripLeadingSalutation(sanitizeProse(rawCl).replaceAll("\r\n", "\n"));
    const inventedCl = [...extractNumbers(cleanedCl)].filter((n) => !masterNumbers.has(n));
    if (inventedCl.length > 0) {
      warnings.push(
        `Replaced cover letter containing unverified numbers (${inventedCl.join(", ")}).`
      );
      coverLetter = buildDeterministicCoverLetter(
        masterResume,
        company,
        title,
        matchedKeywords,
        candidateCountry,
        targetCountry
      );
    } else {
      coverLetter = ensureVisaSponsorshipNote(cleanedCl, candidateCountry, targetCountry);
    }
  } else {
    coverLetter = buildDeterministicCoverLetter(
      masterResume,
      company,
      title,
      matchedKeywords,
      candidateCountry,
      targetCountry
    );
  }

  return { tailoredResume: tailored, coverLetterText: coverLetter, warnings };
}

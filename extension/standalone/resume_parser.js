// In-browser resume parser supporting PDF (text + /Link annotations via pdf.js),
// DOCX (XML + hyperlink rels via JSZip), TXT, MD, and JSON.

import JSZip from "../vendor/jszip.js";
import { extractKeywords } from "./skills_lexicon.js";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_EXTS = new Set([".pdf", ".docx", ".txt", ".md", ".json"]);

const URL_RE = /(?:https?:\/\/|mailto:)[^\s)>\]"',;]+/gi;
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
const PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3,4}[\s.-]?\d{4}/;
const BULLET_PREFIX_RE = /^\s*(?:[-*•●◦▪▸–]|\d+\.)\s+/;
const DATE_RANGE_RE =
  /\b(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+)?\d{4}\s*(?:[-–—]|to)\s*(?:Present|Current|Now|(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+)?\d{4})\b/i;
const SINGLE_YEAR_RE = /\b(19|20)\d{2}\b/;

const SECTION_ALIASES = {
  summary: new Set([
    "summary",
    "professional summary",
    "profile",
    "about",
    "about me",
    "objective",
    "career summary",
  ]),
  skills: new Set([
    "skills",
    "technical skills",
    "technologies",
    "core competencies",
    "tech stack",
    "skills & tools",
  ]),
  experience: new Set([
    "experience",
    "work experience",
    "professional experience",
    "employment history",
    "employment",
    "career history",
  ]),
  projects: new Set([
    "projects",
    "selected projects",
    "personal projects",
    "key projects",
    "open source",
  ]),
  education: new Set(["education", "academic background", "academics", "academic"]),
  certifications: new Set([
    "certifications",
    "licenses",
    "certificates",
    "licenses & certifications",
    "courses",
  ]),
};

function cleanUrl(raw) {
  return String(raw || "").trim().replace(/[.,;:)>\]"']+$/, "");
}

function dedupeUrls(urls) {
  const seen = new Set();
  const out = [];
  for (const raw of urls) {
    const cleaned = cleanUrl(raw);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase().replace(/\/+$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function classifyLink(url) {
  const lower = url.toLowerCase();
  if (lower.startsWith("mailto:")) return { cat: "email", label: "Email" };
  if (lower.includes("linkedin.com")) return { cat: "profile", label: "LinkedIn" };
  if (lower.includes("github.com")) {
    const path = lower.replace(/^https?:\/\/(?:www\.)?github\.com\/?/, "").replace(/\/+$/, "");
    const segments = path.split("/").filter(Boolean);
    if (segments.length <= 1) return { cat: "profile", label: "GitHub" };
    return { cat: "project", label: segments.at(-1) };
  }
  if (lower.includes("medium.com")) return { cat: "profile", label: "Medium" };
  if (lower.includes("dev.to") || lower.includes("substack.com")) {
    return { cat: "profile", label: "Blog" };
  }
  if (
    ["credly.com", "coursera.org", "certification", "certificate", "udemy.com"].some((tok) =>
      lower.includes(tok)
    )
  ) {
    return { cat: "cert", label: "Certification" };
  }
  return { cat: "profile", label: "Portfolio" };
}

function detectSection(line) {
  const stripped = line.trim().replace(/[:|\-–—_]+$/, "").trim().toLowerCase();
  if (!stripped || stripped.length > 40) return null;
  for (const [section, aliases] of Object.entries(SECTION_ALIASES)) {
    if (aliases.has(stripped)) return section;
  }
  return null;
}

function splitHeader(line) {
  for (const sep of [" | ", " — ", " – ", " - ", " at "]) {
    if (line.includes(sep)) {
      const idx = line.indexOf(sep);
      return [line.slice(0, idx).trim(), line.slice(idx + sep.length).trim()];
    }
  }
  return [line.trim(), ""];
}

function parseExperienceSection(lines, projectUrls) {
  const roles = [];
  let current = null;
  let pendingHeader = [];

  const flush = () => {
    if (current && (current.title || current.company || current.bullets.length)) {
      roles.push(current);
    }
    current = null;
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (BULLET_PREFIX_RE.test(line)) {
      const bullet = line.replace(BULLET_PREFIX_RE, "").trim();
      if (!bullet) continue;
      if (!current) {
        let title = "";
        let company = "";
        if (pendingHeader.length) {
          [title, company] = splitHeader(pendingHeader[0]);
          pendingHeader = [];
        }
        current = {
          company: company || "Company",
          title: title || "Software Engineer",
          location: "",
          dates: "",
          url: "",
          bullets: [],
        };
      }
      current.bullets.push(bullet);
      continue;
    }

    const dateMatch = line.match(DATE_RANGE_RE);
    if (dateMatch) {
      const dates = dateMatch[0].trim();
      const remainder = (
        line.slice(0, dateMatch.index) + line.slice(dateMatch.index + dates.length)
      )
        .replace(/^[\s|,-–—]+|[\s|,-–—]+$/g, "");
      if (current && current.bullets.length) flush();

      if (!current) {
        let title = "";
        let company = "";
        let location = "";
        if (pendingHeader.length) {
          [title, company] = splitHeader(pendingHeader[0]);
          location = pendingHeader[1] || remainder;
          pendingHeader = [];
        } else {
          [title, company] = splitHeader(remainder);
        }
        current = {
          company: company || title || "Company",
          title: company ? title : "Engineer",
          location,
          dates,
          url: "",
          bullets: [],
        };
      } else {
        if (!current.dates) current.dates = dates;
        if (remainder && !current.location) current.location = remainder;
      }
      continue;
    }

    if (current && current.bullets.length) flush();
    pendingHeader.push(line);
    if (pendingHeader.length >= 2 && (pendingHeader[0].includes("|") || pendingHeader[0].includes("—"))) {
      const [title, company] = splitHeader(pendingHeader[0]);
      current = {
        company: company || pendingHeader[1],
        title,
        location: company ? pendingHeader[1] : "",
        dates: "",
        url: "",
        bullets: [],
      };
      pendingHeader = [];
    }
  }

  if (pendingHeader.length && !current) {
    const [title, company] = splitHeader(pendingHeader[0]);
    current = {
      company: company || "Company",
      title,
      location: "",
      dates: "",
      url: "",
      bullets: [],
    };
  }
  flush();

  for (const role of roles) {
    const slug = (role.company || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!slug) continue;
    for (const purl of projectUrls) {
      if (purl.toLowerCase().replace(/[^a-z0-9]/g, "").includes(slug.slice(0, 6))) {
        role.url = purl;
        break;
      }
    }
  }
  return roles;
}

function parseProjectsSection(lines, projectUrls) {
  const projects = [];
  let current = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (BULLET_PREFIX_RE.test(line)) {
      const bullet = line.replace(BULLET_PREFIX_RE, "").trim();
      if (!current) current = { name: "Project", tech: "", dates: "", url: "", bullets: [] };
      if (bullet) current.bullets.push(bullet);
    } else {
      if (current && (current.bullets.length || current.name)) {
        if (SINGLE_YEAR_RE.test(line) && line.length <= 6 && !current.dates) {
          current.dates = line;
          continue;
        }
        projects.push(current);
      }
      let [name, tech] = splitHeader(line);
      const dm = line.match(DATE_RANGE_RE) || line.match(SINGLE_YEAR_RE);
      const dates = dm ? dm[0] : "";
      if (dates && tech) tech = tech.replace(dates, "").replace(/^[\s|,-–—]+|[\s|,-–—]+$/g, "");
      current = {
        name: name.replace(dates, "").replace(/^[\s|,-–—]+|[\s|,-–—]+$/g, "") || line,
        tech,
        dates,
        url: "",
        bullets: [],
      };
    }
  }
  if (current) projects.push(current);

  const used = new Set();
  for (const proj of projects) {
    const slug = (proj.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    for (const purl of projectUrls) {
      if (used.has(purl)) continue;
      if (slug && purl.toLowerCase().replace(/[^a-z0-9]/g, "").includes(slug.slice(0, 5))) {
        proj.url = purl;
        used.add(purl);
        break;
      }
    }
  }
  return projects;
}

function parseSkillsSection(lines, fullText) {
  const groups = [];
  for (const raw of lines) {
    const line = raw.trim().replace(BULLET_PREFIX_RE, "");
    if (!line) continue;
    if (line.includes(":")) {
      const idx = line.indexOf(":");
      const cat = line.slice(0, idx).trim();
      const rest = line.slice(idx + 1);
      const items = rest.split(/[,|/•]/).map((i) => i.trim()).filter(Boolean);
      if (items.length) groups.push({ category: cat || "Skills", items });
    } else {
      const items = line.split(/[,|/•]/).map((i) => i.trim()).filter(Boolean);
      if (items.length) groups.push({ category: "Core Skills", items });
    }
  }
  if (groups.length === 0) {
    const extracted = extractKeywords(fullText, false);
    if (extracted.length) groups.push({ category: "Technical Skills", items: extracted.slice(0, 30) });
  }
  return groups;
}

function parseEducationSection(lines) {
  const entries = [];
  let buffer = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    buffer.push(line);
    if (
      buffer.length === 3 ||
      DATE_RANGE_RE.test(line) ||
      (buffer.length === 2 && SINGLE_YEAR_RE.test(line))
    ) {
      const degree = buffer[0];
      const rest = buffer.slice(1).join(" | ");
      const dm = rest.match(DATE_RANGE_RE) || rest.match(SINGLE_YEAR_RE);
      const dates = dm ? dm[0] : "";
      const institution = rest.replace(dates, "").replace(/^[\s|,-–—]+|[\s|,-–—]+$/g, "");
      entries.push({
        degree,
        institution: institution || degree,
        location: "",
        dates,
        details: "",
      });
      buffer = [];
    }
  }
  if (buffer.length) {
    entries.push({
      degree: buffer[0],
      institution: buffer[1] || "",
      location: "",
      dates: "",
      details: buffer.slice(2).join(" "),
    });
  }
  return entries;
}

function parseCertificationsSection(lines, certUrls) {
  const certs = [];
  let idx = 0;
  for (const raw of lines) {
    const line = raw.trim().replace(BULLET_PREFIX_RE, "");
    if (!line) continue;
    const ym = line.match(SINGLE_YEAR_RE);
    const year = ym ? ym[0] : "";
    let name = line.replace(year, "").replace(/^[\s|(),-–—]+|[\s|(),-–—]+$/g, "");
    let issuer = "";
    if (name.includes(" - ")) {
      [name, issuer] = name.split(" - ", 2).map((s) => s.trim());
    } else if (name.includes(",")) {
      [name, issuer] = name.split(",", 2).map((s) => s.trim());
    }
    certs.push({ name: name || line, issuer, year, url: certUrls[idx] || "" });
    idx += 1;
  }
  return certs;
}

export function normalizeResumeSchema(data) {
  const rawContact = data?.contact && typeof data.contact === "object" ? data.contact : {};
  const str = (v) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim());

  const links = Array.isArray(data?.links)
    ? data.links
        .filter((l) => l && typeof l === "object" && l.url)
        .map((l) => {
          const url = cleanUrl(l.url);
          return { label: str(l.label) || classifyLink(url).label, url };
        })
    : [];

  const skills = Array.isArray(data?.skills)
    ? data.skills
        .filter((g) => g && typeof g === "object" && Array.isArray(g.items))
        .map((g) => ({
          category: str(g.category) || "Skills",
          items: g.items.map(str).filter(Boolean),
        }))
        .filter((g) => g.items.length > 0)
    : [];

  const experience = Array.isArray(data?.experience)
    ? data.experience
        .filter((r) => r && typeof r === "object")
        .map((r) => ({
          company: str(r.company),
          title: str(r.title),
          location: str(r.location),
          dates: str(r.dates),
          url: r.url ? cleanUrl(r.url) : "",
          bullets: Array.isArray(r.bullets) ? r.bullets.map(str).filter(Boolean) : [],
        }))
        .filter((r) => r.company || r.title || r.bullets.length)
    : [];

  const projects = Array.isArray(data?.projects)
    ? data.projects
        .filter((p) => p && typeof p === "object")
        .map((p) => ({
          name: str(p.name),
          tech: str(p.tech),
          dates: str(p.dates),
          url: p.url ? cleanUrl(p.url) : "",
          bullets: Array.isArray(p.bullets) ? p.bullets.map(str).filter(Boolean) : [],
        }))
        .filter((p) => p.name || p.bullets.length)
    : [];

  const education = Array.isArray(data?.education)
    ? data.education
        .filter((e) => e && typeof e === "object" && (e.degree || e.institution))
        .map((e) => ({
          degree: str(e.degree),
          institution: str(e.institution),
          location: str(e.location),
          dates: str(e.dates),
          details: str(e.details),
        }))
    : [];

  const certifications = Array.isArray(data?.certifications)
    ? data.certifications
        .filter((c) => c && typeof c === "object" && c.name)
        .map((c) => ({
          name: str(c.name),
          issuer: str(c.issuer),
          year: str(c.year),
          url: c.url ? cleanUrl(c.url) : "",
        }))
    : [];

  return {
    contact: {
      name: str(rawContact.name) || "Candidate",
      headline: str(rawContact.headline),
      email: str(rawContact.email),
      phone: str(rawContact.phone),
      location: str(rawContact.location),
    },
    links,
    summary: str(data?.summary),
    skills,
    experience,
    projects,
    education,
    certifications,
  };
}

export function heuristicParseResume(text, urls = []) {
  const allUrls = dedupeUrls([...urls, ...(text.match(URL_RE) || [])]);
  const profileLinks = [];
  const projectUrls = [];
  const certUrls = [];
  let email = "";

  for (const u of allUrls) {
    const { cat, label } = classifyLink(u);
    if (cat === "email") {
      if (!email) email = u.replace(/^mailto:/i, "").split("?")[0].trim();
    } else if (cat === "profile") {
      if (!profileLinks.some((pl) => pl.url.toLowerCase().replace(/\/+$/, "") === u.toLowerCase().replace(/\/+$/, ""))) {
        profileLinks.push({ label, url: u });
      }
    } else if (cat === "project") {
      projectUrls.push(u);
    } else if (cat === "cert") {
      certUrls.push(u);
    }
  }

  if (!email) {
    const m = text.match(EMAIL_RE);
    if (m) email = m[0];
  }
  const pm = text.slice(0, 800).match(PHONE_RE);
  const phone = pm ? pm[0].trim() : "";

  const sections = Object.fromEntries(Object.keys(SECTION_ALIASES).map((k) => [k, []]));
  const headerLines = [];
  let active = null;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sec = detectSection(line);
    if (sec) {
      active = sec;
      continue;
    }
    if (!active) headerLines.push(line);
    else sections[active].push(line);
  }

  const name = (headerLines[0] || "Candidate").replace(/\s*\|.*$/, "").trim().slice(0, 80);
  let headline = "";
  let location = "";
  for (const line of headerLines.slice(1, 4)) {
    if (line.includes("@") || /https?:/i.test(line)) {
      for (const part of line.split("|").map((p) => p.trim()).filter(Boolean)) {
        if (!part.includes("@") && !/https?:/i.test(part) && !PHONE_RE.test(part) && part.length <= 45) {
          location = location || part;
        }
      }
      continue;
    }
    if (!headline && !PHONE_RE.test(line) && line.length <= 100) headline = line;
    else if (!location && line.length <= 50) location = line;
  }

  let summary = sections.summary.join(" ").trim();
  if (!summary && headerLines.length > 4) summary = headerLines.slice(4).join(" ").trim();

  return normalizeResumeSchema({
    contact: { name, headline, email, phone, location },
    links: profileLinks,
    summary,
    skills: parseSkillsSection(sections.skills, text),
    experience: parseExperienceSection(sections.experience, projectUrls),
    projects: parseProjectsSection(sections.projects, projectUrls),
    education: parseEducationSection(sections.education),
    certifications: parseCertificationsSection(sections.certifications, certUrls),
  });
}

function decodeXmlEntities(str) {
  return str
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");
}

export async function parseDocxArrayBuffer(arrayBuffer) {
  const zip = await JSZip.loadAsync(arrayBuffer);
  const docFile = zip.file("word/document.xml");
  if (!docFile) {
    throw new Error("Invalid DOCX archive: missing word/document.xml.");
  }
  const xml = await docFile.async("string");
  const lines = [];
  const paragraphMatches = xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g);
  for (const match of paragraphMatches) {
    const pXml = match[1];
    const texts = [];
    for (const tMatch of pXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
      texts.push(decodeXmlEntities(tMatch[1]));
    }
    const line = texts.join("").replace(/\s+/g, " ").trim();
    if (line) lines.push(line);
  }

  const urls = [];
  const relsFile = zip.file("word/_rels/document.xml.rels");
  if (relsFile) {
    const relsXml = await relsFile.async("string");
    for (const relMatch of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
      const tag = relMatch[0];
      if (!/hyperlink/i.test(tag)) continue;
      const targetMatch = tag.match(/Target="([^"]+)"/i);
      if (targetMatch?.[1]) urls.push(decodeXmlEntities(targetMatch[1]));
    }
  }

  const text = lines.join("\n").trim();
  if (text.length < 20) {
    throw new Error("Extracted DOCX text was too short to parse.");
  }
  return { text, urls: dedupeUrls([...urls, ...(text.match(URL_RE) || [])]) };
}

export async function parsePdfArrayBuffer(arrayBuffer, pdfjsLib) {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer),
    useSystemFonts: true,
    isEvalSupported: false,
  });
  const pdfDoc = await loadingTask.promise;
  const pageTexts = [];
  const urls = [];

  for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum += 1) {
    const page = await pdfDoc.getPage(pageNum);
    const content = await page.getTextContent();

    let lastY = null;
    let currentLine = [];
    const lines = [];
    for (const item of content.items) {
      if (!("str" in item)) continue;
      const y = Math.round(item.transform?.[5] ?? 0);
      if (lastY !== null && Math.abs(y - lastY) > 3.5) {
        const joined = currentLine.join(" ").replace(/\s+/g, " ").trim();
        if (joined) lines.push(joined);
        currentLine = [];
      }
      if (item.str) currentLine.push(item.str);
      lastY = y;
    }
    if (currentLine.length) {
      const joined = currentLine.join(" ").replace(/\s+/g, " ").trim();
      if (joined) lines.push(joined);
    }
    pageTexts.push(lines.join("\n"));

    try {
      const annots = await page.getAnnotations();
      for (const annot of annots) {
        if (annot?.subtype === "Link") {
          const href = annot.url || annot.unsafeUrl || "";
          if (href) urls.push(String(href));
        }
      }
    } catch {
      // Ignore malformed annotations on individual pages.
    }
  }

  const text = pageTexts.join("\n").replace(/\u00a0/g, " ").trim();
  if (text.length < 20) {
    throw new Error(
      "Extracted PDF text was too short. Ensure the PDF contains selectable text (not a scanned image)."
    );
  }
  return { text, urls: dedupeUrls([...urls, ...(text.match(URL_RE) || [])]) };
}

export async function parseResumeFile(file) {
  if (!file) throw new Error("No resume file selected.");
  if (file.size === 0) throw new Error("Uploaded file is empty.");
  if (file.size > MAX_UPLOAD_BYTES) throw new Error("Uploaded file exceeds the 10 MB limit.");

  const name = String(file.name || "");
  const dotIdx = name.lastIndexOf(".");
  const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "";
  if (!ALLOWED_EXTS.has(ext)) {
    throw new Error(
      `Unsupported file type '${ext || "unknown"}'. Upload a PDF, DOCX, TXT, MD, or JSON file.`
    );
  }

  const buffer = await file.arrayBuffer();
  if (ext === ".json") {
    const parsed = JSON.parse(new TextDecoder().decode(buffer));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Uploaded JSON must be an object matching master_resume.json.");
    }
    return {
      resume: normalizeResumeSchema(parsed),
      parser_mode: "browser_json_import",
      warnings: [],
    };
  }

  if (ext === ".docx") {
    const { text, urls } = await parseDocxArrayBuffer(buffer);
    return {
      resume: heuristicParseResume(text, urls),
      parser_mode: "browser_docx_parser",
      warnings: [],
    };
  }

  if (ext === ".pdf") {
    const pdfjsLib = await import("../vendor/pdf.mjs");
    if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("vendor/pdf.worker.mjs");
    }
    const { text, urls } = await parsePdfArrayBuffer(buffer, pdfjsLib);
    return {
      resume: heuristicParseResume(text, urls),
      parser_mode: "browser_pdf_parser",
      warnings: [],
    };
  }

  const text = new TextDecoder().decode(buffer).replace(/\u00a0/g, " ").trim();
  if (text.length < 20) {
    throw new Error("Uploaded text file is too short to parse.");
  }
  return {
    resume: heuristicParseResume(text, text.match(URL_RE) || []),
    parser_mode: "browser_text_parser",
    warnings: [],
  };
}

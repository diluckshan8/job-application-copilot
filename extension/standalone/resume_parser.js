// In-browser resume parser supporting PDF (layout + text + /Link annotations via pdf.js),
// DOCX (XML + hyperlink rels via JSZip), TXT, MD, and JSON.

import JSZip from "../vendor/jszip.js";
import { extractPdfLayout, layoutLinkAnchors, layoutSummaryText } from "./layout.js";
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

function classifyLink(url, anchorText = "") {
  const lower = url.toLowerCase();
  if (lower.startsWith("mailto:")) return { cat: "email", label: "Email" };
  if (
    lower.startsWith("tel:") ||
    lower.includes("wa.me/") ||
    lower.includes("api.whatsapp.com/")
  ) {
    return { cat: "phone", label: anchorText || "Phone" };
  }
  if (lower.includes("linkedin.com")) {
    return { cat: "profile", label: anchorText || "LinkedIn" };
  }
  if (lower.includes("github.com")) {
    const path = lower.replace(/^https?:\/\/(?:www\.)?github\.com\/?/, "").replace(/\/+$/, "");
    const segments = path.split("/").filter(Boolean);
    if (segments.length <= 1) return { cat: "profile", label: anchorText || "GitHub" };
    return { cat: "project", label: anchorText || segments.at(-1) };
  }
  if (lower.includes("medium.com")) {
    return { cat: "profile", label: anchorText || "Medium" };
  }
  if (lower.includes("dev.to") || lower.includes("substack.com")) {
    return { cat: "profile", label: anchorText || "Blog" };
  }
  if (
    ["credly.com", "coursera.org", "certification", "certificate", "udemy.com", "udemy-certificate"].some(
      (tok) => lower.includes(tok)
    )
  ) {
    return { cat: "cert", label: anchorText || "Certification" };
  }
  return { cat: "other", label: anchorText || "Portfolio" };
}

function normAlphaNum(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function splitTopLevelItems(raw) {
  const items = [];
  let depth = 0;
  let cur = "";
  for (const ch of String(raw || "")) {
    if (ch === "(" || ch === "[") depth += 1;
    else if ((ch === ")" || ch === "]") && depth > 0) depth -= 1;
    if (depth === 0 && (ch === "," || ch === "|" || ch === "•")) {
      const trimmed = cur.trim();
      if (trimmed) items.push(trimmed);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail) items.push(tail);
  return items;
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

function parseExperienceSection(lines, anchorLinks, fallbackUrls) {
  const roles = [];
  let current = null;
  let pendingHeader = [];

  const flush = () => {
    if (current && (current.title || current.company || current.bullets.length)) {
      roles.push(current);
    }
    current = null;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx].trim();
    if (!line) continue;

    if (BULLET_PREFIX_RE.test(line)) {
      const bullet = line.replace(BULLET_PREFIX_RE, "").trim();
      if (!bullet) continue;
      if (!current) {
        let title = "";
        let company = "";
        let location = "";
        if (pendingHeader.length) {
          const first = pendingHeader[0];
          if (first.includes("\t")) {
            [company, location] = first.split("\t").map((s) => s.trim());
            title = pendingHeader[1] || "Software Engineer";
          } else {
            [title, company] = splitHeader(first);
          }
          pendingHeader = [];
        }
        current = {
          company: company || "Company",
          title: title || "Software Engineer",
          location,
          dates: "",
          url: "",
          bullets: [],
        };
      }
      current.bullets.push(bullet);
      continue;
    }

    // Two-column right-aligned row from PDF layout ("Company \t Location" or "Title \t Dates").
    if (line.includes("\t")) {
      const [left, right] = line.split("\t").map((s) => s.trim());
      const dateMatch = right.match(DATE_RANGE_RE) || right.match(SINGLE_YEAR_RE);
      if (dateMatch && current && !current.dates && current.bullets.length === 0) {
        current.title = left || current.title;
        current.dates = right;
        continue;
      }
      if (dateMatch && pendingHeader.length) {
        const [comp, loc] = pendingHeader[0].includes("\t")
          ? pendingHeader[0].split("\t").map((s) => s.trim())
          : [pendingHeader[0], ""];
        pendingHeader = [];
        if (current) flush();
        current = {
          company: comp || "Company",
          title: left || "Software Engineer",
          location: loc || "",
          dates: right,
          url: "",
          bullets: [],
        };
        continue;
      }
      if (current && current.bullets.length) flush();
      if (dateMatch) {
        const [title, company] = splitHeader(left);
        current = {
          company: company || left || "Company",
          title: company ? title : "Software Engineer",
          location: "",
          dates: right,
          url: "",
          bullets: [],
        };
      } else {
        // Likely "COMPANY NAME \t Location" header line.
        current = {
          company: left,
          title: "",
          location: right,
          dates: "",
          url: "",
          bullets: [],
        };
      }
      continue;
    }

    const dateMatch = line.match(DATE_RANGE_RE);
    if (dateMatch) {
      const dates = dateMatch[0].trim();
      const remainder = (
        line.slice(0, dateMatch.index) + line.slice(dateMatch.index + dates.length)
      ).replace(/^[\s|,-–—]+|[\s|,-–—]+$/g, "");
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
        if (remainder && !current.title) current.title = remainder;
        else if (remainder && !current.location) current.location = remainder;
      }
      continue;
    }

    // Wrapped continuation line of the active bullet (lowercase start or sentence-ending period is never a role header).
    const nextLine = (lines[idx + 1] || "").trim();
    const isObviousContinuation = Boolean(line) && (/^[a-z]/.test(line) || line.endsWith("."));
    const looksLikeNewHeader =
      !isObviousContinuation &&
      (nextLine.includes("\t") ||
        DATE_RANGE_RE.test(nextLine) ||
        (line.length <= 75 &&
          line === line.toUpperCase() &&
          /[A-Z]{3}/.test(line)));
    if (current && current.bullets.length > 0 && !looksLikeNewHeader) {
      current.bullets[current.bullets.length - 1] = `${current.bullets.at(-1)} ${line}`.trim();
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
    const slug = normAlphaNum(role.company);
    if (!slug) continue;
    const anchorHit = anchorLinks.find((a) => {
      const aSlug = normAlphaNum(a.text);
      return aSlug && (aSlug === slug || (aSlug.length >= 5 && (slug.includes(aSlug) || aSlug.includes(slug))));
    });
    if (anchorHit) {
      role.url = anchorHit.url;
      continue;
    }
    for (const purl of fallbackUrls) {
      if (normAlphaNum(purl).includes(slug.slice(0, 6))) {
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
  const mergedLines = [];
  for (const raw of lines) {
    const line = raw.trim().replace(BULLET_PREFIX_RE, "");
    if (!line) continue;
    const colonIdx = line.indexOf(":");
    const prefix = colonIdx > 0 ? line.slice(0, colonIdx).trim() : "";
    const isNewCategory =
      colonIdx > 0 &&
      prefix.length >= 2 &&
      prefix.length <= 38 &&
      !prefix.includes(",") &&
      prefix.split(/\s+/).length <= 5;
    if (isNewCategory || mergedLines.length === 0) {
      mergedLines.push(line);
    } else {
      mergedLines[mergedLines.length - 1] = `${mergedLines.at(-1)} ${line}`.trim();
    }
  }

  const groups = [];
  for (const line of mergedLines) {
    const colonIdx = line.indexOf(":");
    const prefix = colonIdx > 0 ? line.slice(0, colonIdx).trim() : "";
    const hasCategory =
      colonIdx > 0 &&
      prefix.length >= 2 &&
      prefix.length <= 38 &&
      !prefix.includes(",") &&
      prefix.split(/\s+/).length <= 5;
    if (hasCategory) {
      const rest = line.slice(colonIdx + 1);
      const items = splitTopLevelItems(rest);
      if (items.length) groups.push({ category: prefix, items });
    } else {
      const items = splitTopLevelItems(line);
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
  let current = null;
  const flush = () => {
    if (current && (current.degree || current.institution)) entries.push(current);
    current = null;
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.includes("\t")) {
      const [left, right] = line.split("\t").map((s) => s.trim());
      const isDate = DATE_RANGE_RE.test(right) || SINGLE_YEAR_RE.test(right);
      if (isDate && current && !current.degree) {
        current.degree = left;
        current.dates = right;
      } else {
        flush();
        current = isDate
          ? { degree: left, institution: "", location: "", dates: right, details: "" }
          : { degree: "", institution: left, location: right, dates: "", details: "" };
      }
      continue;
    }

    if (current && current.degree) {
      current.details = current.details ? `${current.details} ${line}` : line;
      continue;
    }
    if (current && !current.degree) {
      const dm = line.match(DATE_RANGE_RE) || line.match(SINGLE_YEAR_RE);
      if (dm) {
        current.dates = dm[0];
        current.degree = line.replace(dm[0], "").replace(/^[\s|,-–—]+|[\s|,-–—]+$/g, "");
      } else {
        current.degree = line;
      }
      continue;
    }

    const dm = line.match(DATE_RANGE_RE) || line.match(SINGLE_YEAR_RE);
    current = {
      degree: dm ? line.replace(dm[0], "").replace(/^[\s|,-–—]+|[\s|,-–—]+$/g, "") : line,
      institution: "",
      location: "",
      dates: dm ? dm[0] : "",
      details: "",
    };
  }
  flush();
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

  const inlineLinks = Array.isArray(data?.inline_links)
    ? data.inline_links
        .filter((l) => l && typeof l === "object" && l.url && l.text)
        .map((l) => ({ text: str(l.text), url: cleanUrl(l.url) }))
    : [];

  const normalized = {
    contact: {
      name: str(rawContact.name) || "Candidate",
      headline: str(rawContact.headline),
      email: str(rawContact.email),
      phone: str(rawContact.phone),
      phone_url: rawContact.phone_url ? cleanUrl(rawContact.phone_url) : "",
      phone_prefix: str(rawContact.phone_prefix),
      location: str(rawContact.location),
    },
    links,
    inline_links: inlineLinks,
    summary: str(data?.summary),
    skills,
    experience,
    projects,
    education,
    certifications,
  };
  if (data?.pdf_layout && typeof data.pdf_layout === "object") {
    normalized.pdf_layout = data.pdf_layout;
  }
  if (data?.format_profile && typeof data.format_profile === "object") {
    normalized.format_profile = data.format_profile;
  }
  return normalized;
}

export function heuristicParseResume(text, urls = [], linkAnchors = [], layout = null) {
  const anchorMap = new Map();
  for (const a of linkAnchors || []) {
    if (!a?.url) continue;
    const key = cleanUrl(a.url).toLowerCase().replace(/\/+$/, "");
    if (!anchorMap.has(key)) anchorMap.set(key, String(a.text || "").trim());
  }

  const allUrls = dedupeUrls([...urls, ...(linkAnchors || []).map((a) => a.url), ...(text.match(URL_RE) || [])]);
  const profileLinks = [];
  const otherUrls = [];
  const projectUrls = [];
  const certUrls = [];
  let email = "";
  let phoneUrl = "";

  const pm = text.slice(0, 800).match(PHONE_RE);
  const phone = pm ? pm[0].trim() : "";
  const phoneDigits = phone.replace(/\D/g, "");
  const phonePrefix = /P:\s*\+?\d/.test(text.slice(0, 500)) ? "P: " : "";

  for (const u of allUrls) {
    const key = u.toLowerCase().replace(/\/+$/, "");
    const anchorText = anchorMap.get(key) || "";
    const { cat, label } = classifyLink(u, anchorText);
    const anchorDigits = anchorText.replace(/\D/g, "");
    if (cat === "phone" || (phoneDigits.length >= 7 && anchorDigits === phoneDigits)) {
      if (!phoneUrl) phoneUrl = u;
      continue;
    }
    if (cat === "email") {
      if (!email) email = u.replace(/^mailto:/i, "").split("?")[0].trim();
    } else if (cat === "profile") {
      if (!profileLinks.some((pl) => pl.url.toLowerCase().replace(/\/+$/, "") === key)) {
        profileLinks.push({ label, url: u });
      }
    } else if (cat === "project") {
      projectUrls.push(u);
    } else if (cat === "cert") {
      certUrls.push(u);
    } else {
      otherUrls.push(u);
    }
  }

  if (!email) {
    const m = text.match(EMAIL_RE);
    if (m) email = m[0];
  }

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
  const summaryFallbackLines = [];
  for (const line of headerLines.slice(1)) {
    if (line.includes("@") || /https?:|linkedin\.com|medium\.com|github\.com/i.test(line)) {
      for (const part of line.split("|").map((p) => p.trim()).filter(Boolean)) {
        if (!part.includes("@") && !/https?:|linkedin\.|medium\.|github\./i.test(part) && !PHONE_RE.test(part) && part.length <= 45) {
          location = location || part;
        }
      }
      continue;
    }
    if (summaryFallbackLines.length > 0 || line.length > 90 || line.endsWith(".")) {
      summaryFallbackLines.push(line);
      continue;
    }
    if (!headline && !PHONE_RE.test(line) && line.length <= 100) headline = line;
    else if (!location && line.length <= 50) location = line;
    else summaryFallbackLines.push(line);
  }

  let summary = sections.summary.join(" ").trim();
  if (!summary && layout) summary = layoutSummaryText(layout);
  if (!summary && summaryFallbackLines.length) summary = summaryFallbackLines.join(" ").trim();

  const experience = parseExperienceSection(sections.experience, linkAnchors || [], [...otherUrls, ...projectUrls]);
  const projects = parseProjectsSection(sections.projects, [...projectUrls, ...otherUrls]);
  const assignedUrls = new Set([
    ...profileLinks.map((l) => l.url.toLowerCase().replace(/\/+$/, "")),
    ...experience.filter((r) => r.url).map((r) => r.url.toLowerCase().replace(/\/+$/, "")),
    ...projects.filter((p) => p.url).map((p) => p.url.toLowerCase().replace(/\/+$/, "")),
    ...(phoneUrl ? [phoneUrl.toLowerCase().replace(/\/+$/, "")] : []),
  ]);

  // Keep any remaining personal/header links that appeared in the header (not employer or cert links).
  const headerBlob = headerLines.slice(0, 4).join(" ").toLowerCase();
  for (const u of otherUrls) {
    const key = u.toLowerCase().replace(/\/+$/, "");
    if (assignedUrls.has(key)) continue;
    const anchorText = anchorMap.get(key) || "";
    if (!anchorText || headerBlob.includes(anchorText.toLowerCase()) || headerBlob.includes(u.toLowerCase())) {
      profileLinks.push({ label: anchorText || "Portfolio", url: u });
      assignedUrls.add(key);
    }
  }

  return normalizeResumeSchema({
    contact: { name, headline, email, phone, phone_url: phoneUrl, phone_prefix: phonePrefix, location },
    links: profileLinks,
    inline_links: linkAnchors || [],
    summary,
    skills: parseSkillsSection(sections.skills, text),
    experience,
    projects,
    education: parseEducationSection(sections.education),
    certifications: parseCertificationsSection(sections.certifications, certUrls),
    pdf_layout: layout || undefined,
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
  const relMap = new Map();
  const relsFile = zip.file("word/_rels/document.xml.rels");
  if (relsFile) {
    const relsXml = await relsFile.async("string");
    for (const relMatch of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
      const tag = relMatch[0];
      if (!/hyperlink/i.test(tag)) continue;
      const idMatch = tag.match(/Id="([^"]+)"/i);
      const targetMatch = tag.match(/Target="([^"]+)"/i);
      if (targetMatch?.[1]) {
        const target = decodeXmlEntities(targetMatch[1]);
        urls.push(target);
        if (idMatch?.[1]) relMap.set(idMatch[1], target);
      }
    }
  }

  const linkAnchors = [];
  for (const hMatch of xml.matchAll(/<w:hyperlink\b[^>]*r:id="([^"]+)"[^>]*>([\s\S]*?)<\/w:hyperlink>/gi)) {
    const url = relMap.get(hMatch[1]);
    if (!url) continue;
    const label = [...hMatch[2].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)]
      .map((m) => decodeXmlEntities(m[1]))
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (label) linkAnchors.push({ text: label, url });
  }

  const text = lines.join("\n").trim();
  if (text.length < 20) {
    throw new Error("Extracted DOCX text was too short to parse.");
  }
  return { text, urls: dedupeUrls([...urls, ...(text.match(URL_RE) || [])]), linkAnchors };
}

export async function parsePdfArrayBuffer(arrayBuffer, pdfjsLib) {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer),
    useSystemFonts: true,
    isEvalSupported: false,
  });
  const pdfDoc = await loadingTask.promise;

  let layout = null;
  try {
    layout = await extractPdfLayout(pdfDoc, pdfjsLib.OPS);
  } catch {
    layout = null;
  }

  const pageTexts = [];
  const urls = [];

  for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum += 1) {
    const page = await pdfDoc.getPage(pageNum);
    const content = await page.getTextContent();

    // Group spans by baseline Y and preserve right-aligned column breaks with a tab delimiter.
    const rowBuckets = [];
    for (const item of content.items) {
      if (!("str" in item) || !item.str.trim()) continue;
      const x = item.transform?.[4] ?? 0;
      const y = item.transform?.[5] ?? 0;
      const w = item.width ?? 0;
      const bucket = rowBuckets.find((r) => Math.abs(r.y - y) <= 3.5);
      if (bucket) bucket.items.push({ x, w, str: item.str });
      else rowBuckets.push({ y, items: [{ x, w, str: item.str }] });
    }
    rowBuckets.sort((a, b) => b.y - a.y);

    const lines = [];
    for (const row of rowBuckets) {
      row.items.sort((a, b) => a.x - b.x);
      let line = "";
      let prevEnd = null;
      for (const it of row.items) {
        const piece = it.str.replace(/\s+/g, " ").trim();
        if (!piece) continue;
        if (prevEnd !== null) {
          const gap = it.x - prevEnd;
          line += gap > 28 ? "\t" : " ";
        }
        line += piece;
        prevEnd = it.x + it.w;
      }
      if (line.trim()) lines.push(line.trim());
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
  const linkAnchors = layout ? layoutLinkAnchors(layout) : [];
  return {
    text,
    urls: dedupeUrls([...urls, ...(layout?.links || []), ...(text.match(URL_RE) || [])]),
    linkAnchors,
    layout,
  };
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
    const { text, urls, linkAnchors } = await parseDocxArrayBuffer(buffer);
    return {
      resume: heuristicParseResume(text, urls, linkAnchors, null),
      parser_mode: "browser_docx_parser",
      warnings: [],
    };
  }

  if (ext === ".pdf") {
    const pdfjsLib = await import("../vendor/pdf.mjs");
    if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("vendor/pdf.worker.mjs");
    }
    const { text, urls, linkAnchors, layout } = await parsePdfArrayBuffer(buffer, pdfjsLib);
    return {
      resume: heuristicParseResume(text, urls, linkAnchors, layout),
      parser_mode: layout ? "browser_pdf_layout_parser" : "browser_pdf_parser",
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

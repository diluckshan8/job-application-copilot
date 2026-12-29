// Pure-browser monochrome PDF generator (pdf-lib).
// When the uploaded resume has a captured pdf_layout, preserves the exact original CV format
// and all clickable hyperlinks; otherwise renders a clean ATS single-column PDF.

import {
  PDFDocument,
  StandardFonts,
  rgb,
} from "../vendor/pdf-lib.js";
import { isUsableLayout, renderLayoutCoverLetter, renderLayoutResume } from "./layout.js";
import { addLinkAnnotation, normalizeUri, sanitizeSlug, verifyPdfBytes } from "./pdf_common.js";
import { reorderBulletsForJd } from "./skills_lexicon.js";

export { sanitizeSlug };

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
const BLACK = rgb(0, 0, 0);

const RESUME_PRESETS = [
  {
    marginV: 38,
    marginH: 41,
    nameSize: 17.5,
    headingSize: 10.2,
    baseSize: 9.8,
    smallSize: 8.8,
    lineHeight: 1.34,
    sectionGap: 12,
    itemGap: 9,
    bulletGap: 3.2,
  },
  {
    marginV: 32,
    marginH: 36,
    nameSize: 16.5,
    headingSize: 9.6,
    baseSize: 9.2,
    smallSize: 8.4,
    lineHeight: 1.28,
    sectionGap: 9.5,
    itemGap: 7.2,
    bulletGap: 2.3,
  },
  {
    marginV: 28,
    marginH: 32,
    nameSize: 15.5,
    headingSize: 9.2,
    baseSize: 8.8,
    smallSize: 8.0,
    lineHeight: 1.23,
    sectionGap: 8.0,
    itemGap: 5.8,
    bulletGap: 1.9,
  },
  {
    marginV: 24,
    marginH: 29,
    nameSize: 14.5,
    headingSize: 8.8,
    baseSize: 8.4,
    smallSize: 7.7,
    lineHeight: 1.19,
    sectionGap: 6.5,
    itemGap: 4.8,
    bulletGap: 1.5,
  },
];

const COVER_LETTER_PRESETS = [
  { marginV: 50, marginH: 50, baseSize: 10.5, smallSize: 9.0, lineHeight: 1.46 },
  { marginV: 40, marginH: 42, baseSize: 9.8, smallSize: 8.6, lineHeight: 1.36 },
  { marginV: 32, marginH: 36, baseSize: 9.1, smallSize: 8.2, lineHeight: 1.27 },
];

// WinAnsi safe replacement so StandardFonts.Helvetica never throws on Unicode dashes/bullets/smart quotes.
function toWinAnsiSafe(text) {
  return String(text || "")
    .replaceAll("—", "-")
    .replaceAll("–", "-")
    .replaceAll("•", "-")
    .replaceAll("●", "-")
    .replaceAll("◦", "-")
    .replaceAll("▪", "-")
    .replaceAll("▸", "-")
    .replaceAll("“", '"')
    .replaceAll("”", '"')
    .replaceAll("‘", "'")
    .replaceAll("’", "'")
    .replaceAll("…", "...")
    .replaceAll("\u00a0", " ")
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, "");
}

function wrapText(text, font, size, maxWidth) {
  const safe = toWinAnsiSafe(text).replace(/\s+/g, " ").trim();
  if (!safe) return [];
  const words = safe.split(" ");
  const lines = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth || !line) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function drawLinkedInlineSegments(pdfDoc, page, segments, startX, y, font, size, maxWidth) {
  let x = startX;
  let currentY = y;
  const lineAdvance = size * 1.35;

  for (const seg of segments) {
    const text = toWinAnsiSafe(seg.text);
    const width = font.widthOfTextAtSize(text, size);
    if (x > startX && x + width > startX + maxWidth) {
      x = startX;
      currentY -= lineAdvance;
    }
    page.drawText(text, { x, y: currentY, size, font, color: BLACK });
    if (seg.url) {
      page.drawLine({
        start: { x, y: currentY - 1.2 },
        end: { x: x + width, y: currentY - 1.2 },
        thickness: 0.55,
        color: BLACK,
      });
      addLinkAnnotation(pdfDoc, page, x, currentY - 2, width, size + 2, seg.url);
    }
    x += width;
  }
  return currentY - lineAdvance;
}

function dedupeLinkList(urls) {
  const seen = new Set();
  const out = [];
  for (const raw of urls) {
    const u = String(raw || "").trim();
    if (!u) continue;
    const norm = normalizeUri(u).toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(u);
  }
  return out;
}

function collectExpectedResumeLinks(resume) {
  const urls = [];
  if (resume?.contact?.phone_url) urls.push(resume.contact.phone_url);
  const email = String(resume?.contact?.email || "").trim();
  if (email) urls.push(`mailto:${email}`);
  for (const link of resume?.links || []) {
    if (link?.url) urls.push(link.url);
  }
  for (const role of resume?.experience || []) {
    if (role?.url) urls.push(role.url);
  }
  for (const proj of resume?.projects || []) {
    if (proj?.url) urls.push(proj.url);
  }
  for (const cert of resume?.certifications || []) {
    if (cert?.url) urls.push(cert.url);
  }
  return dedupeLinkList(urls);
}

function collectExpectedCoverLetterLinks(resume) {
  const urls = [];
  if (resume?.contact?.phone_url) urls.push(resume.contact.phone_url);
  const email = String(resume?.contact?.email || "").trim();
  if (email) urls.push(`mailto:${email}`);
  for (const link of resume?.links || []) {
    if (link?.url) urls.push(link.url);
  }
  return dedupeLinkList(urls);
}

async function renderResumeOnce(resume, style) {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const contentWidth = A4_WIDTH - style.marginH * 2;
  const lineStep = style.baseSize * style.lineHeight;
  const smallStep = style.smallSize * style.lineHeight;

  let page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
  let y = A4_HEIGHT - style.marginV;

  const ensureSpace = (needed) => {
    if (y - needed < style.marginV) {
      page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
      y = A4_HEIGHT - style.marginV;
    }
  };

  const drawSectionHeader = (title) => {
    ensureSpace(style.headingSize + 24);
    y -= style.sectionGap * 0.65;
    const upper = toWinAnsiSafe(title).toUpperCase();
    page.drawText(upper, {
      x: style.marginH,
      y: y - style.headingSize,
      size: style.headingSize,
      font: bold,
      color: BLACK,
    });
    const ruleY = y - style.headingSize - 3;
    page.drawLine({
      start: { x: style.marginH, y: ruleY },
      end: { x: style.marginH + contentWidth, y: ruleY },
      thickness: 0.9,
      color: BLACK,
    });
    y = ruleY - 7;
  };

  // Header
  const name = toWinAnsiSafe(resume?.contact?.name || "Candidate").toUpperCase();
  page.drawText(name, {
    x: style.marginH,
    y: y - style.nameSize,
    size: style.nameSize,
    font: bold,
    color: BLACK,
  });
  y -= style.nameSize + 5;

  if (resume?.contact?.headline) {
    const hl = toWinAnsiSafe(resume.contact.headline);
    page.drawText(hl, {
      x: style.marginH,
      y: y - (style.baseSize + 0.5),
      size: style.baseSize + 0.5,
      font: bold,
      color: BLACK,
    });
    y -= style.baseSize + 6;
  }

  const contactSegs = [];
  if (resume?.contact?.location) contactSegs.push({ text: resume.contact.location });
  if (resume?.contact?.phone) {
    if (contactSegs.length) contactSegs.push({ text: " | " });
    if (resume?.contact?.phone_prefix) contactSegs.push({ text: `${resume.contact.phone_prefix.trim()} ` });
    contactSegs.push({
      text: resume.contact.phone,
      url: resume?.contact?.phone_url || "",
    });
  }
  if (resume?.contact?.email) {
    if (contactSegs.length) contactSegs.push({ text: " | " });
    contactSegs.push({ text: resume.contact.email, url: `mailto:${resume.contact.email}` });
  }
  if (contactSegs.length) {
    y = drawLinkedInlineSegments(
      pdfDoc,
      page,
      contactSegs,
      style.marginH,
      y - style.smallSize,
      font,
      style.smallSize,
      contentWidth
    );
  }

  const linkSegs = [];
  (resume?.links || []).forEach((lnk, idx) => {
    if (!lnk?.url) return;
    if (idx > 0) linkSegs.push({ text: " | " });
    linkSegs.push({ text: lnk.label || lnk.url, url: lnk.url });
  });
  if (linkSegs.length) {
    y = drawLinkedInlineSegments(
      pdfDoc,
      page,
      linkSegs,
      style.marginH,
      y - style.smallSize + 3,
      font,
      style.smallSize,
      contentWidth
    );
  }

  y -= 2;
  page.drawLine({
    start: { x: style.marginH, y },
    end: { x: style.marginH + contentWidth, y },
    thickness: 1.4,
    color: BLACK,
  });
  y -= style.sectionGap * 0.6;

  // Summary
  if (resume?.summary) {
    drawSectionHeader("Summary");
    for (const line of wrapText(resume.summary, font, style.baseSize, contentWidth)) {
      ensureSpace(lineStep);
      page.drawText(line, {
        x: style.marginH,
        y: y - style.baseSize,
        size: style.baseSize,
        font,
        color: BLACK,
      });
      y -= lineStep;
    }
  }

  // Skills
  if (resume?.skills?.length) {
    drawSectionHeader("Technical Skills");
    for (const group of resume.skills) {
      const prefix = `${toWinAnsiSafe(group.category || "Skills")}: `;
      const itemsText = toWinAnsiSafe((group.items || []).join(", "));
      const fullLine = prefix + itemsText;
      const wrapped = wrapText(fullLine, font, style.baseSize, contentWidth);
      ensureSpace(wrapped.length * lineStep);
      wrapped.forEach((line, idx) => {
        if (idx === 0 && line.startsWith(prefix)) {
          const pw = bold.widthOfTextAtSize(prefix, style.baseSize);
          page.drawText(prefix, {
            x: style.marginH,
            y: y - style.baseSize,
            size: style.baseSize,
            font: bold,
            color: BLACK,
          });
          page.drawText(line.slice(prefix.length), {
            x: style.marginH + pw,
            y: y - style.baseSize,
            size: style.baseSize,
            font,
            color: BLACK,
          });
        } else {
          page.drawText(line, {
            x: style.marginH,
            y: y - style.baseSize,
            size: style.baseSize,
            font,
            color: BLACK,
          });
        }
        y -= lineStep;
      });
      y -= 1.8;
    }
  }

  // Experience
  if (resume?.experience?.length) {
    drawSectionHeader("Experience");
    for (const role of resume.experience) {
      ensureSpace(lineStep * 3 + 12);
      const headerSegs = [];
      if (role.title) headerSegs.push({ text: role.title });
      if (role.company) {
        if (headerSegs.length) headerSegs.push({ text: " | " });
        headerSegs.push({ text: role.company, url: role.url || "" });
      } else if (role.url && headerSegs.length) {
        headerSegs[0].url = role.url;
      }
      y = drawLinkedInlineSegments(
        pdfDoc,
        page,
        headerSegs,
        style.marginH,
        y - (style.baseSize + 0.3),
        bold,
        style.baseSize + 0.3,
        contentWidth
      );

      const metaParts = [role.location, role.dates].filter(Boolean).join(" | ");
      if (metaParts) {
        y = drawLinkedInlineSegments(
          pdfDoc,
          page,
          [{ text: metaParts }],
          style.marginH,
          y - style.smallSize + 3,
          font,
          style.smallSize,
          contentWidth
        );
      }

      const indent = 12;
      for (const bullet of role.bullets || []) {
        const wrapped = wrapText(bullet, font, style.baseSize, contentWidth - indent);
        ensureSpace(wrapped.length * lineStep);
        wrapped.forEach((line, idx) => {
          if (idx === 0) {
            page.drawText("-", {
              x: style.marginH + 2,
              y: y - style.baseSize,
              size: style.baseSize,
              font: bold,
              color: BLACK,
            });
          }
          page.drawText(line, {
            x: style.marginH + indent,
            y: y - style.baseSize,
            size: style.baseSize,
            font,
            color: BLACK,
          });
          y -= lineStep;
        });
        y -= style.bulletGap;
      }
      y -= style.itemGap;
    }
  }

  // Projects
  if (resume?.projects?.length) {
    drawSectionHeader("Selected Projects");
    for (const proj of resume.projects) {
      ensureSpace(lineStep * 2.5 + 8);
      const segs = [{ text: proj.name || "Project", url: proj.url || "" }];
      if (proj.tech) segs.push({ text: ` | ${proj.tech}` });
      y = drawLinkedInlineSegments(
        pdfDoc,
        page,
        segs,
        style.marginH,
        y - style.baseSize,
        bold,
        style.baseSize + 0.2,
        contentWidth
      );
      if (proj.dates) {
        page.drawText(toWinAnsiSafe(proj.dates), {
          x: style.marginH,
          y: y - style.smallSize + 3,
          size: style.smallSize,
          font,
          color: BLACK,
        });
        y -= smallStep;
      }
      const indent = 12;
      for (const bullet of proj.bullets || []) {
        const wrapped = wrapText(bullet, font, style.baseSize, contentWidth - indent);
        ensureSpace(wrapped.length * lineStep);
        wrapped.forEach((line, idx) => {
          if (idx === 0) {
            page.drawText("-", {
              x: style.marginH + 2,
              y: y - style.baseSize,
              size: style.baseSize,
              font: bold,
              color: BLACK,
            });
          }
          page.drawText(line, {
            x: style.marginH + indent,
            y: y - style.baseSize,
            size: style.baseSize,
            font,
            color: BLACK,
          });
          y -= lineStep;
        });
        y -= style.bulletGap;
      }
      y -= style.itemGap * 0.85;
    }
  }

  // Education
  if (resume?.education?.length) {
    drawSectionHeader("Education");
    for (const edu of resume.education) {
      ensureSpace(lineStep * 2.5);
      page.drawText(toWinAnsiSafe(edu.degree || ""), {
        x: style.marginH,
        y: y - style.baseSize,
        size: style.baseSize + 0.2,
        font: bold,
        color: BLACK,
      });
      y -= lineStep;
      const meta = [edu.institution, edu.location, edu.dates].filter(Boolean).join(" | ");
      if (meta) {
        page.drawText(toWinAnsiSafe(meta), {
          x: style.marginH,
          y: y - style.smallSize + 2,
          size: style.smallSize,
          font,
          color: BLACK,
        });
        y -= smallStep;
      }
      if (edu.details) {
        for (const line of wrapText(edu.details, font, style.baseSize, contentWidth)) {
          ensureSpace(lineStep);
          page.drawText(line, {
            x: style.marginH,
            y: y - style.baseSize,
            size: style.baseSize,
            font,
            color: BLACK,
          });
          y -= lineStep;
        }
      }
      y -= style.itemGap * 0.6;
    }
  }

  // Certifications
  if (resume?.certifications?.length) {
    drawSectionHeader("Certifications");
    for (const cert of resume.certifications) {
      ensureSpace(lineStep);
      const segs = [
        { text: "- " },
        { text: cert.name || "", url: cert.url || "" },
        {
          text:
            cert.issuer || cert.year
              ? ` (${[cert.issuer, cert.year].filter(Boolean).join(", ")})`
              : "",
        },
      ];
      y = drawLinkedInlineSegments(
        pdfDoc,
        page,
        segs,
        style.marginH,
        y - style.baseSize,
        font,
        style.baseSize,
        contentWidth
      );
    }
  }

  return await pdfDoc.save();
}

function trimOneTrailingBullet(resume) {
  for (const [key, minKeep] of [
    ["experience", 2],
    ["projects", 1],
  ]) {
    const list = resume[key] || [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const bullets = list[i].bullets || [];
      if (bullets.length > minKeep) {
        bullets.pop();
        return true;
      }
    }
  }
  return false;
}

function buildDocumentFilename(resume, company, title, kind) {
  const rawName = String(resume?.contact?.name || "").trim();
  const firstToken = rawName ? rawName.split(/\s+/)[0] : "";
  let firstSlug = firstToken ? sanitizeSlug(firstToken, 24) : "";
  if (!firstSlug || firstSlug === "candidate" || firstSlug === "document") {
    firstSlug = sanitizeSlug(company, 24);
  }
  const roleSlug = sanitizeSlug(title, 48);
  return `${firstSlug}_${roleSlug}_${kind}.pdf`;
}

export async function buildResumePdfBytes(resume, company, title, maxPages = 2, options = {}) {
  const filename = buildDocumentFilename(resume, company, title, "resume");

  if (isUsableLayout(resume?.pdf_layout)) {
    const jdKeywords = options.jdKeywords || [];
    const jdText = options.jdText || "";
    const out = await renderLayoutResume(resume.pdf_layout, {
      summaryText: resume.summary || "",
      reorderBullets: jdText ? (texts) => reorderBulletsForJd(texts, jdKeywords, jdText) : null,
      maxPages,
    });
    return { bytes: out.bytes, filename, verification: out.verification };
  }

  const expectedLinks = collectExpectedResumeLinks(resume);
  const working = structuredClone(resume);

  let bytes = null;
  let verification = null;

  for (let i = 0; i < RESUME_PRESETS.length; i += 1) {
    bytes = await renderResumeOnce(working, RESUME_PRESETS[i]);
    verification = await verifyPdfBytes(bytes, expectedLinks, maxPages, i);
    if (verification.within_page_limit) {
      return { bytes, filename, verification };
    }
  }

  const tightest = RESUME_PRESETS.at(-1);
  while (verification && !verification.within_page_limit) {
    if (!trimOneTrailingBullet(working)) break;
    bytes = await renderResumeOnce(working, tightest);
    verification = await verifyPdfBytes(bytes, expectedLinks, maxPages, RESUME_PRESETS.length - 1);
  }

  return { bytes, filename, verification };
}

export async function buildCoverLetterPdfBytes(
  resume,
  company,
  title,
  coverLetterText,
  maxPages = 1
) {
  const filename = buildDocumentFilename(resume, company, title, "cover_letter");
  const paragraphs = String(coverLetterText || "")
    .trim()
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  while (paragraphs.length && /^dear\s+[^,\n]{1,60}[,:]?$/i.test(paragraphs[0])) {
    paragraphs.shift();
  }
  if (paragraphs.length && /^dear\s+[^,\n]{1,60}[,:]\s+/i.test(paragraphs[0])) {
    paragraphs[0] = paragraphs[0].replace(/^dear\s+[^,\n]{1,60}[,:]\s+/i, "").trim();
  }
  if (paragraphs.length === 0) {
    paragraphs.push(`Thank you for considering my application for the ${title} role at ${company}.`);
  }

  const dateStr = new Date().toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  if (isUsableLayout(resume?.pdf_layout)) {
    const out = await renderLayoutCoverLetter(resume.pdf_layout, {
      company,
      title,
      paragraphs,
      dateStr,
      maxPages,
    });
    return { bytes: out.bytes, filename, verification: out.verification };
  }

  const expectedLinks = collectExpectedCoverLetterLinks(resume);

  let bytes = null;
  let verification = null;

  for (let i = 0; i < COVER_LETTER_PRESETS.length; i += 1) {
    const style = COVER_LETTER_PRESETS[i];
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const contentWidth = A4_WIDTH - style.marginH * 2;
    const lineStep = style.baseSize * style.lineHeight;

    let page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
    let y = A4_HEIGHT - style.marginV;

    page.drawText(toWinAnsiSafe(resume?.contact?.name || "Candidate").toUpperCase(), {
      x: style.marginH,
      y: y - 16,
      size: 16,
      font: bold,
      color: BLACK,
    });
    y -= 23;

    const contactSegs = [];
    if (resume?.contact?.location) contactSegs.push({ text: resume.contact.location });
    if (resume?.contact?.phone) {
      if (contactSegs.length) contactSegs.push({ text: " | " });
      if (resume?.contact?.phone_prefix) contactSegs.push({ text: `${resume.contact.phone_prefix.trim()} ` });
      contactSegs.push({
        text: resume.contact.phone,
        url: resume?.contact?.phone_url || "",
      });
    }
    if (resume?.contact?.email) {
      if (contactSegs.length) contactSegs.push({ text: " | " });
      contactSegs.push({ text: resume.contact.email, url: `mailto:${resume.contact.email}` });
    }
    y = drawLinkedInlineSegments(
      pdfDoc,
      page,
      contactSegs,
      style.marginH,
      y - style.smallSize,
      font,
      style.smallSize,
      contentWidth
    );

    const linkSegs = [];
    (resume?.links || []).forEach((lnk, idx) => {
      if (!lnk?.url) return;
      if (idx > 0) linkSegs.push({ text: " | " });
      linkSegs.push({ text: lnk.label || lnk.url, url: lnk.url });
    });
    if (linkSegs.length) {
      y = drawLinkedInlineSegments(
        pdfDoc,
        page,
        linkSegs,
        style.marginH,
        y - style.smallSize + 3,
        font,
        style.smallSize,
        contentWidth
      );
    }

    y -= 4;
    page.drawLine({
      start: { x: style.marginH, y },
      end: { x: A4_WIDTH - style.marginH, y },
      thickness: 1.4,
      color: BLACK,
    });
    y -= 22;

    for (const metaLine of [dateStr, `Hiring Team, ${company}`, `Re: ${title}`]) {
      page.drawText(toWinAnsiSafe(metaLine), {
        x: style.marginH,
        y: y - style.baseSize,
        size: style.baseSize,
        font: metaLine.startsWith("Hiring Team") ? bold : font,
        color: BLACK,
      });
      y -= lineStep;
    }

    y -= 10;
    page.drawText("Dear Hiring Team,", {
      x: style.marginH,
      y: y - style.baseSize,
      size: style.baseSize,
      font: bold,
      color: BLACK,
    });
    y -= lineStep * 1.4;

    for (const para of paragraphs) {
      for (const rawSubline of para.split("\n")) {
        for (const line of wrapText(rawSubline, font, style.baseSize, contentWidth)) {
          if (y - lineStep < style.marginV) {
            page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
            y = A4_HEIGHT - style.marginV;
          }
          page.drawText(line, {
            x: style.marginH,
            y: y - style.baseSize,
            size: style.baseSize,
            font,
            color: BLACK,
          });
          y -= lineStep;
        }
      }
      y -= 10;
    }

    bytes = await pdfDoc.save();
    verification = await verifyPdfBytes(bytes, expectedLinks, maxPages, i);
    if (verification.within_page_limit) {
      return { bytes, filename, verification };
    }
  }

  return { bytes, filename, verification };
}

// Layout-preserving resume engine.
// 1) extractPdfLayout(): reads an uploaded PDF with pdf.js and captures its visual format (page size,
//    margins, font family, sizes, bold/italic, centered lines, right-aligned dates, bullets, section rules)
//    plus every clickable /Link annotation bound to the exact words it covers.
// 2) renderLayoutResume() / renderLayoutCoverLetter(): re-typeset the tailored content with pdf-lib in the
//    same format, re-attaching every original hyperlink, while enforcing the page limit.

import { PDFDocument, StandardFonts, rgb } from "../vendor/pdf-lib.js";
import { addLinkAnnotation, makeSafeText, normalizeUri, verifyPdfBytes } from "./pdf_common.js";

let cachedGaramondBytes = null;
async function loadGaramondFontBytes() {
  if (cachedGaramondBytes !== null) return cachedGaramondBytes;
  try {
    const names = ["EBGaramond-Regular.ttf", "EBGaramond-Bold.ttf", "EBGaramond-Italic.ttf"];
    const loadOne = async (fname) => {
      const url = new URL(`../vendor/fonts/${fname}`, import.meta.url);
      if (url.protocol === "file:") {
        const fs = await import("node:fs");
        return new Uint8Array(fs.readFileSync(url));
      }
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return new Uint8Array(await resp.arrayBuffer());
    };
    const [regular, bold, italic] = await Promise.all(names.map(loadOne));
    const fkMod = await import("../vendor/fontkit.js");
    const fontkit = fkMod.default || fkMod;
    cachedGaramondBytes = { fontkit, regular, bold, italic };
    return cachedGaramondBytes;
  } catch {
    cachedGaramondBytes = false;
    return false;
  }
}

const BLACK = rgb(0, 0, 0);
const LAYOUT_VERSION = 1;
const BULLET_GLYPHS = new Set(["●", "•", "▪", "◦", "■", "‣", "∙", "·", "-", "–", "*", "➢", "►", "❖", "✓", "o"]);
const SERIF_HINT = /times|garamond|georgia|cambria|serif|palatino|baskerville|minion|caslon|book ?antiqua|bodoni|didot|charter|merriweather|libre|crimson|roman/i;
const SUMMARY_TITLES = new Set(["summary", "professional summary", "profile", "about", "about me", "objective", "career summary"]);
const SAFE_URL = /^(https?:|mailto:|tel:)/i;

const median = (arr) => {
  if (!arr.length) return null;
  const s = arr.toSorted((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const weightedMode = (pairs, round = 0.5) => {
  const counts = new Map();
  for (const [value, weight] of pairs) {
    const key = Math.round(value / round) * round;
    counts.set(key, (counts.get(key) || 0) + weight);
  }
  let best = null;
  let bestW = -1;
  for (const [k, w] of counts) {
    if (w > bestW) {
      best = k;
      bestW = w;
    }
  }
  return best;
};

const wordsText = (words) => words.map((w) => w.t).join(" ");
const normText = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

function mulMatrix(m, n) {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

function applyMatrix(m, x, y) {
  return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
}

// Finds thin horizontal rules (section underlines) drawn as paths.
function extractRules(opList, OPS, x0, y0) {
  const rules = [];
  if (!OPS || !opList) return rules;
  const paintOps = new Set(
    [OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke].filter(
      (v) => v !== undefined
    )
  );
  let ctm = [1, 0, 0, 1, 0, 0];
  let lineWidth = 1;
  const stack = [];
  for (let i = 0; i < opList.fnArray.length; i += 1) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i];
    if (fn === OPS.save) stack.push({ ctm, lineWidth });
    else if (fn === OPS.restore) ({ ctm, lineWidth } = stack.pop() || { ctm: [1, 0, 0, 1, 0, 0], lineWidth: 1 });
    else if (fn === OPS.transform && Array.isArray(args)) ctm = mulMatrix(args, ctm);
    else if (fn === OPS.setLineWidth && Array.isArray(args)) lineWidth = Number(args[0]) || 1;
    else if (fn === OPS.constructPath && Array.isArray(args) && Array.isArray(args[2]) && args[2].length >= 4) {
      if (!paintOps.has(opList.fnArray[i + 1])) continue;
      const [mx1, my1, mx2, my2] = args[2];
      const [ax, ay] = applyMatrix(ctm, mx1, my1);
      const [bx, by] = applyMatrix(ctm, mx2, my2);
      const w = Math.abs(bx - ax);
      const h = Math.abs(by - ay);
      if (w > 80 && h < 3) {
        const scaleY = Math.hypot(ctm[2], ctm[3]) || 1;
        rules.push({
          x1: Math.min(ax, bx) - x0,
          x2: Math.max(ax, bx) - x0,
          y: (ay + by) / 2 - y0,
          thickness: Math.max(0.4, Math.min(3, h > 0.2 ? h : lineWidth * scaleY)),
        });
      }
    }
  }
  return rules;
}

function classifyFont(name, family) {
  return {
    bold: /bold|black|heavy|semibold|demi/i.test(name),
    italic: /italic|oblique/i.test(name),
    garamond: /garamond/i.test(name),
    serif: SERIF_HINT.test(name) || (!name && /serif/i.test(family) && !/sans/i.test(family)) || (/^serif$/i.test(family) && !/sans|arial|helvetica|calibri|verdana|segoe|roboto|inter|lato|open/i.test(name)),
  };
}

function lineItemsToWords(lineItems) {
  const chars = [];
  lineItems.forEach((it, idx) => {
    const prev = lineItems[idx - 1];
    if (prev) {
      const gap = it.x - (prev.x + prev.w);
      if (gap > Math.min(prev.size, it.size) * 0.15 && !/\s$/.test(prev.str) && !/^\s/.test(it.str)) {
        chars.push({ ch: " " });
      }
    }
    const glyphs = [...it.str];
    const len = glyphs.length || 1;
    glyphs.forEach((ch, k) => {
      chars.push({
        ch,
        x1: it.x + (it.w * k) / len,
        x2: it.x + (it.w * (k + 1)) / len,
        size: it.size,
        font: it.font,
      });
    });
  });

  const words = [];
  let cur = null;
  for (const c of chars) {
    if (/\s/.test(c.ch)) {
      if (cur) words.push(cur);
      cur = null;
      continue;
    }
    if (!cur) {
      cur = { t: "", x1: c.x1, x2: c.x2, s: c.size, b: c.font.bold, i: c.font.italic, serif: c.font.serif, garamond: c.font.garamond };
    }
    cur.t += c.ch;
    cur.x2 = c.x2;
  }
  if (cur) words.push(cur);
  return words;
}

function attachLinks(words, lineY, linkRects) {
  for (const w of words) {
    const cx = (w.x1 + w.x2) / 2;
    const cy = lineY + w.s * 0.3;
    const hit = linkRects.find(
      (r) => cx >= r.x1 - 1.5 && cx <= r.x2 + 1.5 && cy >= r.y1 - 2 && cy <= r.y2 + 2
    );
    if (hit) w.u = hit.url;
  }
}

/**
 * Capture the visual format + hyperlinks of a loaded pdf.js document.
 * @param {any} pdfDoc pdf.js PDFDocumentProxy
 * @param {any} OPS pdfjsLib.OPS (for rule detection)
 */
export async function extractPdfLayout(pdfDoc, OPS) {
  const rawLines = [];
  const pageMeta = [];
  const allLinks = [];
  let pageWidth = 612;
  let pageHeight = 792;

  for (let p = 1; p <= pdfDoc.numPages; p += 1) {
    const page = await pdfDoc.getPage(p);
    const [vx0, vy0, vx1, vy1] = page.view;
    if (p === 1) {
      pageWidth = vx1 - vx0;
      pageHeight = vy1 - vy0;
    }
    const [tc, opList, annots] = await Promise.all([
      page.getTextContent(),
      page.getOperatorList().catch(() => null),
      page.getAnnotations().catch(() => []),
    ]);

    const fontCache = new Map();
    const resolveFont = (fontName) => {
      if (fontCache.has(fontName)) return fontCache.get(fontName);
      let name = "";
      try {
        name = page.commonObjs.get(fontName)?.name || "";
      } catch {
        name = "";
      }
      const info = classifyFont(name, tc.styles?.[fontName]?.fontFamily || "");
      fontCache.set(fontName, info);
      return info;
    };

    const linkRects = [];
    for (const a of annots || []) {
      if (a?.subtype !== "Link") continue;
      const url = String(a.url || a.unsafeUrl || "").trim();
      if (!url || !SAFE_URL.test(url) || !Array.isArray(a.rect)) continue;
      const [ax1, ay1, ax2, ay2] = a.rect;
      linkRects.push({
        x1: Math.min(ax1, ax2) - vx0,
        x2: Math.max(ax1, ax2) - vx0,
        y1: Math.min(ay1, ay2) - vy0,
        y2: Math.max(ay1, ay2) - vy0,
        url,
      });
      if (!allLinks.some((u) => normalizeUri(u) === normalizeUri(url))) allLinks.push(url);
    }

    const items = [];
    for (const it of tc.items) {
      if (typeof it.str !== "string" || !it.str.length || !Array.isArray(it.transform)) continue;
      const [a, b, c, d, e, f] = it.transform;
      if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01) continue; // skip rotated text
      const x = e - vx0;
      const y = f - vy0;
      const w = Number(it.width) || 0;
      if (!it.str.trim()) continue;
      if (x + w < 0 || x > pageWidth || y < 0 || y > pageHeight) continue;
      items.push({ str: it.str, x, y, w, size: Math.abs(d) || Math.abs(a) || 10, font: resolveFont(it.fontName) });
    }

    items.sort((m, n) => n.y - m.y || m.x - n.x);
    const lines = [];
    for (const it of items) {
      const cur = lines.at(-1);
      if (cur && Math.abs(cur.y - it.y) <= Math.max(2, Math.min(cur.size, it.size) * 0.35)) {
        cur.items.push(it);
        cur.size = Math.max(cur.size, it.size);
      } else {
        lines.push({ y: it.y, size: it.size, items: [it] });
      }
    }

    const rules = extractRules(opList, OPS, vx0, vy0);
    for (const ln of lines) {
      ln.items.sort((m, n) => m.x - n.x);
      const words = lineItemsToWords(ln.items);
      if (!words.length) continue;
      attachLinks(words, ln.y, linkRects);
      rawLines.push({ page: p, y: ln.y, words });
    }
    pageMeta.push({ rules, firstY: lines[0]?.y ?? null, lastY: lines.at(-1)?.y ?? null });
  }

  if (!rawLines.length) return null;

  // Global metrics.
  const allWords = rawLines.flatMap((l) => l.words);
  const bodySize = weightedMode(allWords.map((w) => [w.s, w.t.length]), 0.5) || 10;
  const serifWeight = allWords.reduce((acc, w) => acc + (w.serif ? w.t.length : -w.t.length), 0);
  const garamondWeight = allWords.reduce((acc, w) => acc + (w.garamond ? w.t.length : 0), 0);
  const family = serifWeight >= 0 ? "serif" : "sans";
  const fontName = garamondWeight > allWords.reduce((acc, w) => acc + w.t.length, 0) * 0.25 ? "garamond" : "";
  const marginL = weightedMode(rawLines.map((l) => [l.words[0].x1, 1]), 1) ?? 36;
  const marginR = Math.max(...rawLines.map((l) => l.words.at(-1).x2).filter((x) => x <= pageWidth - 4));
  const contentW = marginR - marginL;

  // Classify each line.
  const lines = rawLines.map((ln, lineIdx) => {
    let words = ln.words;
    const nonBulletSizes = words.map((w) => [w.s, w.t.length]);
    const size = weightedMode(nonBulletSizes, 0.25) || bodySize;
    const out = { page: ln.page, y: ln.y, size, bullet: null, right: null, centered: false, heading: false, rule: null };

    if (words.length >= 2 && BULLET_GLYPHS.has(words[0].t) && words[1].x1 - words[0].x2 > 2.5) {
      out.bullet = { x: words[0].x1, glyph: words[0].t, size: words[0].s };
      words = words.slice(1);
    }

    if (!out.bullet && words.length >= 2) {
      let bestGap = 0;
      let bestIdx = -1;
      for (let i = 0; i < words.length - 1; i += 1) {
        const gap = words[i + 1].x1 - words[i].x2;
        if (gap > bestGap) {
          bestGap = gap;
          bestIdx = i;
        }
      }
      if (
        bestIdx >= 0 &&
        bestGap > Math.max(24, size * 2.2) &&
        words[bestIdx + 1].x1 > pageWidth * 0.42 &&
        words.length - bestIdx - 1 <= 8
      ) {
        out.right = { words: words.slice(bestIdx + 1), x2: words.at(-1).x2 };
        words = words.slice(0, bestIdx + 1);
      }
    }

    const x1 = words[0].x1;
    const x2 = (out.right ? out.right.words.at(-1) : words.at(-1)).x2;
    out.x1 = x1;
    out.x2 = x2;
    out.words = words;
    if (!out.right && !out.bullet && Math.abs((x1 + x2) / 2 - (marginL + marginR) / 2) < 10 && x1 > marginL + 18) {
      out.centered = true;
    }

    const meta = pageMeta[ln.page - 1];
    const ruleIdx = meta.rules.findIndex(
      (r) => r.y < ln.y - 0.3 && r.y > ln.y - size * 1.35 && r.x2 - r.x1 > contentW * 0.5
    );
    if (ruleIdx >= 0) {
      const r = meta.rules.splice(ruleIdx, 1)[0];
      out.rule = { offset: ln.y - r.y, x1: r.x1, x2: r.x2, thickness: r.thickness };
    }

    const text = wordsText(words);
    const letters = text.replace(/[^A-Za-z]/g, "");
    // Block 0 (the candidate's name at the top of page 1) is always part of the header, never a section heading.
    out.heading =
      lineIdx > 0 &&
      !out.bullet &&
      !out.right &&
      !out.centered &&
      words.length <= 6 &&
      words.every((w) => w.b) &&
      letters.length >= 3 &&
      letters === letters.toUpperCase() &&
      (size >= bodySize + 0.8 || Boolean(out.rule));
    return out;
  });

  // Merge lines into blocks (wrapped paragraphs / wrapped bullets).
  const blocks = [];
  const calibSamples = [];
  let prevLine = null;
  let prevBlock = null;
  for (const ln of lines) {
    const dy = prevLine && prevLine.page === ln.page ? prevLine.y - ln.y : null;
    let merged = false;
    if (
      prevBlock &&
      prevBlock.type !== "heading" &&
      !prevBlock.right &&
      prevBlock.align !== "center" &&
      !ln.bullet &&
      !ln.right &&
      !ln.centered &&
      !ln.heading &&
      !ln.rule &&
      dy !== null &&
      dy < ln.size * 1.9 &&
      Math.abs(ln.size - prevBlock.size) < 0.6
    ) {
      const prevFull = prevLine.x2 > marginR - contentW * 0.22;
      const contX = prevBlock.contX ?? (prevBlock.type === "bullet" ? prevBlock.x : null);
      if (prevFull) {
        if (contX !== null && Math.abs(ln.x1 - contX) < 3.5) merged = true;
        else if (contX === null && ln.x1 >= marginL - 2 && ln.x1 <= prevBlock.x + 3.5) {
          prevBlock.contX = ln.x1;
          merged = true;
        }
      }
    }

    if (merged) {
      if (prevLine.x2 > marginR - contentW * 0.1) {
        calibSamples.push({ text: prevBlock.pendingLineText, width: prevLine.x2 - prevBlock.pendingLineX, size: prevBlock.pendingLineSize, bold: false });
      }
      prevBlock.words.push(...ln.words);
      prevBlock.leadings.push(dy);
      prevBlock.lineCount += 1;
      prevBlock.pendingLineText = wordsText(ln.words);
      prevBlock.pendingLineX = ln.x1;
      prevBlock.pendingLineSize = ln.size;
    } else {
      const block = {
        type: ln.heading ? "heading" : ln.bullet ? "bullet" : "para",
        align: ln.centered ? "center" : "left",
        x: ln.x1,
        contX: ln.bullet ? ln.x1 : null,
        bullet: ln.bullet,
        words: [...ln.words],
        right: ln.right ? { words: ln.right.words } : null,
        size: ln.size,
        dyBefore: dy,
        leadings: [],
        lineCount: 1,
        rule: ln.rule,
        pendingLineText: wordsText(ln.words),
        pendingLineX: ln.x1,
        pendingLineSize: ln.size,
      };
      blocks.push(block);
      prevBlock = block;
    }
    prevLine = ln;
  }

  const ratioSamples = blocks.flatMap((b) => b.leadings.map((l) => l / b.size)).filter((r) => r > 0.9 && r < 2.2);
  const leadingRatio = median(ratioSamples) || 1.2;
  for (const b of blocks) {
    b.leading = median(b.leadings) || b.size * leadingRatio;
    delete b.leadings;
    delete b.pendingLineText;
    delete b.pendingLineX;
    delete b.pendingLineSize;
    b.id = blocks.indexOf(b);
  }

  // Identify the summary paragraph (untitled top paragraph or a "Summary" section).
  const firstHeading = blocks.findIndex((b) => b.type === "heading");
  let summaryId = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.type === "heading" && SUMMARY_TITLES.has(normText(wordsText(b.words)).replace(/[:]/g, ""))) {
      const next = blocks[i + 1];
      if (next?.type === "para") summaryId = next.id;
      break;
    }
  }
  if (summaryId < 0) {
    const limit = firstHeading >= 0 ? firstHeading : Math.min(blocks.length, 6);
    for (let i = 0; i < limit; i += 1) {
      const b = blocks[i];
      if (b.type === "para" && b.align === "left" && !b.right && wordsText(b.words).length >= 80) {
        summaryId = b.id;
        break;
      }
    }
  }
  const headerEnd = blocks.findIndex(
    (b) => b.id === summaryId || b.type === "heading" || (b.type === "para" && b.align === "left" && !b.right && wordsText(b.words).length >= 80)
  );
  for (const b of blocks) {
    if (b.id === summaryId) b.role = "summary";
    else if (headerEnd < 0 ? b.id < 3 : b.id < headerEnd) b.role = "header";
  }

  const page1 = pageMeta[0];
  const page2 = pageMeta[1];
  const top0 = pageHeight - (page1.firstY ?? pageHeight - 50);
  const topNext = page2?.firstY != null ? pageHeight - page2.firstY : Math.max(marginL, 36) + bodySize;
  const bottom = Math.min(page1.lastY ?? 54, Math.max(marginL * 1.5, 36));

  return {
    version: LAYOUT_VERSION,
    pageWidth,
    pageHeight,
    marginL,
    marginR,
    top0,
    topNext,
    bottom,
    family,
    fontName,
    bodySize,
    leadingRatio,
    calibSamples: calibSamples.toSorted((a, b) => b.text.length - a.text.length).slice(0, 40),
    originalPageCount: pdfDoc.numPages,
    links: allLinks,
    blocks,
  };
}

export function layoutSummaryText(layout) {
  const b = layout?.blocks?.find((x) => x.role === "summary");
  return b ? wordsText(b.words) : "";
}

export function layoutLinkAnchors(layout) {
  const anchors = [];
  for (const b of layout?.blocks || []) {
    for (const group of [b.words, b.right?.words || []]) {
      let cur = null;
      for (const w of group) {
        if (w.u && cur && cur.url === w.u) cur.text += ` ${w.t}`;
        else {
          if (cur) anchors.push(cur);
          cur = w.u ? { text: w.t, url: w.u } : null;
        }
      }
      if (cur) anchors.push(cur);
    }
  }
  return anchors.map((a) => ({ text: a.text.replace(/[,;:]+$/, "").trim(), url: a.url })).filter((a) => a.text);
}

// ---------------------------------------------------------------- rendering

async function embedFamily(pdfDoc, family, fontName = "") {
  if (fontName === "garamond") {
    const g = await loadGaramondFontBytes();
    if (g) {
      pdfDoc.registerFontkit(g.fontkit);
      const [regular, bold, italic] = await Promise.all([
        pdfDoc.embedFont(g.regular, { subset: true }),
        pdfDoc.embedFont(g.bold, { subset: true }),
        pdfDoc.embedFont(g.italic, { subset: true }),
      ]);
      const boldItalic = bold;
      const pick = (w) => (w.b && w.i ? boldItalic : w.b ? bold : w.i ? italic : regular);
      const safe = makeSafeText(regular);
      return { regular, bold, italic, boldItalic, pick, safe };
    }
  }
  const names =
    family === "serif"
      ? [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic]
      : [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique];
  const [regular, bold, italic, boldItalic] = await Promise.all(names.map((n) => pdfDoc.embedFont(n)));
  const pick = (w) => (w.b && w.i ? boldItalic : w.b ? bold : w.i ? italic : regular);
  const safe = makeSafeText(regular);
  return { regular, bold, italic, boldItalic, pick, safe };
}

function computeCalibration(layout, fonts) {
  const ratios = [];
  for (const s of layout.calibSamples || []) {
    const width = fonts.regular.widthOfTextAtSize(fonts.safe(s.text), s.size);
    if (width > 50) ratios.push(s.width / width);
  }
  const r = median(ratios);
  return r ? Math.max(0.8, Math.min(1.12, r)) : 1;
}

function createRenderer(pdfDoc, layout, fonts, scale, calib) {
  const W = layout.pageWidth;
  const H = layout.pageHeight;
  const state = { page: null, y: 0, lastY: null, pageIndex: 0, linkSpans: [] };

  const newPage = () => {
    state.page = pdfDoc.addPage([W, H]);
    state.lastY = null;
    state.pageIndex += 1;
  };

  const wordWidth = (w, size) => fonts.pick(w).widthOfTextAtSize(fonts.safe(w.t), size);
  const spaceWidth = (size) => fonts.regular.widthOfTextAtSize(" ", size);
  const fontSize = (w, block) => (w.s || block.size) * calib * scale;

  const wrap = (words, block, firstWidth, restWidth) => {
    const lines = [];
    let cur = [];
    let curW = 0;
    for (const w of words) {
      const size = fontSize(w, block);
      const ww = wordWidth(w, size);
      const sw = cur.length ? spaceWidth(size) : 0;
      const limit = lines.length === 0 ? firstWidth : restWidth;
      if (cur.length && curW + sw + ww > limit) {
        lines.push(cur);
        cur = [w];
        curW = ww;
      } else {
        cur.push(w);
        curW += sw + ww;
      }
    }
    if (cur.length) lines.push(cur);
    return lines;
  };

  const lineWidth = (words, block) =>
    words.reduce((acc, w, i) => acc + wordWidth(w, fontSize(w, block)) + (i ? spaceWidth(fontSize(w, block)) : 0), 0);

  // Group adjacent words that share font style, size, and URL into a single drawText run so native
  // font metrics handle inter-word spacing cleanly (no cramped words after uppercase/bold tokens).
  const drawWords = (words, block, x, y) => {
    if (!words.length) return;
    const runs = [];
    for (const w of words) {
      const size = fontSize(w, block);
      const key = `${w.b ? 1 : 0}|${w.i ? 1 : 0}|${size.toFixed(2)}|${w.u || ""}`;
      const prev = runs.at(-1);
      if (prev && prev.key === key) {
        prev.words.push(w);
      } else {
        runs.push({ key, words: [w], b: w.b, i: w.i, size, u: w.u || "" });
      }
    }

    let cx = x;
    let linkSpan = null;
    const flushLink = () => {
      if (linkSpan) {
        addLinkAnnotation(
          pdfDoc,
          state.page,
          linkSpan.x1,
          y - linkSpan.size * 0.25,
          linkSpan.x2 - linkSpan.x1,
          linkSpan.size * 1.1,
          linkSpan.url
        );
        linkSpan = null;
      }
    };

    runs.forEach((run, idx) => {
      if (idx > 0) cx += spaceWidth(run.size);
      const font = fonts.pick(run);
      const text = fonts.safe(run.words.map((w) => w.t).join(" "));
      const width = text ? font.widthOfTextAtSize(text, run.size) : 0;
      if (text) {
        state.page.drawText(text, { x: cx, y, size: run.size, font, color: BLACK });
      }
      if (run.u) {
        if (linkSpan && linkSpan.url === run.u) linkSpan.x2 = cx + width;
        else {
          flushLink();
          linkSpan = { url: run.u, x1: cx, x2: cx + width, size: run.size };
        }
      } else {
        flushLink();
      }
      cx += width;
    });
    flushLink();
  };

  // Lines a block will occupy (used for keep-with-next checks).
  const layoutBlock = (block) => {
    const right = block.right?.words || [];
    const rightW = right.length ? lineWidth(right, block) + 14 : 0;
    if (block.align === "center") {
      const full = layout.marginR - layout.marginL;
      return wrap(block.words, block, full, full);
    }
    const firstWidth = layout.marginR - block.x - rightW;
    const restWidth = layout.marginR - (block.contX ?? block.x);
    return wrap(block.words, block, Math.max(60, firstWidth), Math.max(60, restWidth));
  };

  const renderBlock = (block, nextBlock) => {
    const lines = layoutBlock(block);
    const leading = block.leading * scale;
    const firstGap = (block.dyBefore ?? block.leading) * scale;
    let y = state.lastY === null ? H - (state.pageIndex <= 1 ? layout.top0 : layout.topNext) : state.lastY - firstGap;

    const keepWithNext = block.type === "heading" || Boolean(block.rule) || Boolean(block.right) || block.role === "header";
    if (state.lastY !== null) {
      let needed = (lines.length - 1) * leading;
      if (keepWithNext && nextBlock) needed += (nextBlock.dyBefore ?? nextBlock.leading) * scale + nextBlock.leading * scale;
      if (y - needed < layout.bottom) {
        newPage();
        y = H - layout.topNext;
      }
    }

    lines.forEach((lineWords, idx) => {
      if (idx > 0) {
        y -= leading;
        if (y < layout.bottom) {
          newPage();
          y = H - layout.topNext;
        }
      }
      let x;
      if (block.align === "center") {
        x = (layout.marginL + layout.marginR) / 2 - lineWidth(lineWords, block) / 2;
      } else {
        x = idx === 0 ? block.x : block.contX ?? block.x;
      }
      if (idx === 0 && block.bullet) {
        const glyph = fonts.safe(block.bullet.glyph === "-" || block.bullet.glyph === "–" ? block.bullet.glyph : "•");
        const gSize = (block.bullet.size || block.size) * scale * (glyph === "•" ? 1.45 : 1);
        state.page.drawText(glyph, { x: block.bullet.x, y, size: gSize, font: fonts.regular, color: BLACK });
      }
      drawWords(lineWords, block, x, y);
      if (idx === 0 && block.right?.words?.length) {
        const rw = lineWidth(block.right.words, block);
        drawWords(block.right.words, block, layout.marginR - rw, y);
      }
      if (idx === 0 && block.rule) {
        const ry = y - block.rule.offset * scale;
        state.page.drawLine({
          start: { x: block.rule.x1 ?? layout.marginL, y: ry },
          end: { x: block.rule.x2 ?? layout.marginR, y: ry },
          thickness: block.rule.thickness || 0.9,
          color: BLACK,
        });
      }
    });
    state.lastY = y;
  };

  return {
    start() {
      newPage();
    },
    render(blocks) {
      blocks.forEach((b, i) => renderBlock(b, blocks[i + 1]));
    },
    get pageCount() {
      return state.pageIndex;
    },
  };
}

function textToWords(text, template = {}) {
  return String(text || "")
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => ({ t, s: template.s, b: Boolean(template.b), i: Boolean(template.i) }));
}

function prepareResumeBlocks(layout, { summaryText, reorderBullets, dropIds }) {
  const blocks = structuredClone(layout.blocks);

  const summary = blocks.find((b) => b.role === "summary");
  if (summary && summaryText && normText(summaryText) !== normText(wordsText(summary.words))) {
    const tmpl = summary.words.find((w) => !w.b) || summary.words[0] || {};
    summary.words = textToWords(summaryText, { s: tmpl.s, b: false, i: tmpl.i });
  }

  // Reorder bullets inside each contiguous bullet group by JD relevance (links travel with their bullet).
  if (typeof reorderBullets === "function") {
    let i = 0;
    while (i < blocks.length) {
      if (blocks[i].type !== "bullet") {
        i += 1;
        continue;
      }
      let j = i;
      while (j < blocks.length && blocks[j].type === "bullet" && Math.abs(blocks[j].x - blocks[i].x) < 3) j += 1;
      const group = blocks.slice(i, j);
      const texts = group.map((b) => wordsText(b.words));
      const ordered = reorderBullets(texts);
      if (Array.isArray(ordered) && ordered.length === group.length) {
        const pool = group.map((b, k) => ({ b, t: texts[k], used: false }));
        const reordered = ordered.map((t) => {
          const hit = pool.find((p) => !p.used && p.t === t);
          if (hit) hit.used = true;
          return hit?.b;
        });
        if (reordered.every(Boolean)) {
          // Keep each slot's original vertical spacing; only the content moves.
          const spacing = group.map((b) => b.dyBefore);
          reordered.forEach((b, k) => {
            b.dyBefore = spacing[k];
          });
          blocks.splice(i, group.length, ...reordered);
        }
      }
      i = j;
    }
  }

  return dropIds?.size ? blocks.filter((b) => !dropIds.has(b.id)) : blocks;
}

function pickBulletToDrop(blocks, dropIds) {
  // Drop the least relevant (last) bullet from the bottom-most group that still has > 2 bullets and no links.
  const groups = [];
  let cur = null;
  for (const b of blocks) {
    if (b.type === "bullet" && !dropIds.has(b.id)) {
      if (!cur) {
        cur = [];
        groups.push(cur);
      }
      cur.push(b);
    } else if (b.type !== "bullet") cur = null;
  }
  for (const g of groups.toReversed()) {
    if (g.length <= 2) continue;
    const candidate = g.toReversed().find((b) => !b.words.some((w) => w.u));
    if (candidate) return candidate.id;
  }
  return null;
}

const SCALES = [1, 0.97, 0.94, 0.91, 0.88, 0.85];

export async function renderLayoutResume(layout, { summaryText = "", reorderBullets = null, maxPages = 2 } = {}) {
  const expected = [...layout.links];
  const dropIds = new Set();
  let best = null;

  const attempt = async (scale) => {
    const pdfDoc = await PDFDocument.create();
    const fonts = await embedFamily(pdfDoc, layout.family, layout.fontName);
    const calib = computeCalibration(layout, fonts);
    const blocks = prepareResumeBlocks(layout, { summaryText, reorderBullets, dropIds });
    const r = createRenderer(pdfDoc, layout, fonts, scale, calib);
    r.start();
    r.render(blocks);
    const bytes = await pdfDoc.save();
    return { bytes, blocks };
  };

  for (let i = 0; i < SCALES.length; i += 1) {
    const { bytes } = await attempt(SCALES[i]);
    const verification = await verifyPdfBytes(bytes, expected, maxPages, i);
    best = { bytes, verification };
    if (verification.within_page_limit) return best;
  }

  const tightest = SCALES.length - 1;
  for (let n = 0; n < 16 && !best.verification.within_page_limit; n += 1) {
    const ordered = prepareResumeBlocks(layout, { summaryText, reorderBullets, dropIds });
    const id = pickBulletToDrop(ordered, dropIds);
    if (id === null) break;
    dropIds.add(id);
    const { bytes } = await attempt(SCALES[tightest]);
    best = { bytes, verification: await verifyPdfBytes(bytes, expected, maxPages, tightest) };
  }
  return best;
}

export async function renderLayoutCoverLetter(layout, { company, title, paragraphs, dateStr, maxPages = 1 }) {
  const headerBlocks = structuredClone(layout.blocks.filter((b) => b.role === "header"));
  const expected = [];
  for (const b of headerBlocks) {
    for (const w of [...b.words, ...(b.right?.words || [])]) {
      if (w.u && !expected.some((u) => normalizeUri(u) === normalizeUri(w.u))) expected.push(w.u);
    }
  }

  const body = layout.bodySize;
  const lead = body * layout.leadingRatio;
  const para = (text, { bold = false, gap = lead } = {}) => ({
    type: "para",
    align: "left",
    x: layout.marginL,
    contX: layout.marginL,
    words: textToWords(text, { s: body, b: bold }),
    size: body,
    leading: lead,
    dyBefore: gap,
  });

  const bodyBlocks = [];
  for (const p of paragraphs) {
    const sublines = String(p || "")
      .split(/\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    sublines.forEach((line, idx) => {
      bodyBlocks.push(para(line, { gap: idx === 0 ? lead * 1.7 : lead }));
    });
  }

  const letterBlocks = [
    para(dateStr, { gap: lead * 2.4 }),
    para(`Hiring Team, ${company}`, { bold: true, gap: lead * 1.5 }),
    para(`Re: ${title}`),
    para("Dear Hiring Team,", { bold: true, gap: lead * 1.8 }),
    ...bodyBlocks,
  ];
  if (headerBlocks.length === 0) letterBlocks[0].dyBefore = null;

  let best = null;
  for (let i = 0; i < SCALES.length; i += 1) {
    const pdfDoc = await PDFDocument.create();
    const fonts = await embedFamily(pdfDoc, layout.family, layout.fontName);
    const calib = computeCalibration(layout, fonts);
    const r = createRenderer(pdfDoc, layout, fonts, SCALES[i], calib);
    r.start();
    r.render([...headerBlocks, ...letterBlocks]);
    const bytes = await pdfDoc.save();
    best = { bytes, verification: await verifyPdfBytes(bytes, expected, maxPages, i) };
    if (best.verification.within_page_limit) break;
  }
  return best;
}

export function isUsableLayout(layout) {
  return Boolean(layout && layout.version === LAYOUT_VERSION && Array.isArray(layout.blocks) && layout.blocks.length > 3);
}

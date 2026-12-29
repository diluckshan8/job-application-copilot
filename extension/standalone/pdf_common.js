// Shared pdf-lib helpers: clickable /Link /URI annotations, WinAnsi-safe text, and PDF verification.

import { PDFArray, PDFDocument, PDFName, PDFString } from "../vendor/pdf-lib.js";

export function sanitizeSlug(text, maxLen = 40) {
  const slug = String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug.slice(0, maxLen).replace(/^_+|_+$/g, "") || "document";
}

export function normalizeUri(uri) {
  return String(uri || "").trim().replace(/\/+$/, "");
}

export function addLinkAnnotation(pdfDoc, page, x, y, width, height, url) {
  const linkAnnot = pdfDoc.context.obj({
    Type: "Annot",
    Subtype: "Link",
    Rect: [x, y, x + width, y + height],
    Border: [0, 0, 0],
    A: {
      Type: "Action",
      S: "URI",
      URI: PDFString.of(url),
    },
  });
  const ref = pdfDoc.context.register(linkAnnot);
  const existing = page.node.lookup(PDFName.of("Annots"));
  if (existing instanceof PDFArray) {
    existing.push(ref);
  } else {
    page.node.set(PDFName.of("Annots"), pdfDoc.context.obj([ref]));
  }
}

const GLYPH_FALLBACKS = new Map([
  ["●", "•"],
  ["▪", "•"],
  ["■", "•"],
  ["◦", "•"],
  ["‣", "•"],
  ["∙", "•"],
  ["➢", "•"],
  ["►", "•"],
  ["❖", "•"],
  ["\u00a0", " "],
]);

// Returns a function that strips characters the given standard font cannot encode (never throws).
export function makeSafeText(font) {
  const supported = new Set(font.getCharacterSet());
  return (text) => {
    let out = "";
    for (const rawCh of String(text || "")) {
      const ch = GLYPH_FALLBACKS.get(rawCh) ?? rawCh;
      if (supported.has(ch.codePointAt(0))) out += ch;
    }
    return out;
  };
}

export async function verifyPdfBytes(bytes, expectedLinks, maxPages, presetUsed) {
  const doc = await PDFDocument.load(bytes);
  const pages = doc.getPages();
  const foundUris = new Set();

  for (const page of pages) {
    const annots = page.node.lookup(PDFName.of("Annots"));
    if (!(annots instanceof PDFArray)) continue;
    for (let i = 0; i < annots.size(); i += 1) {
      const annot = annots.lookup(i);
      if (!annot?.lookup) continue;
      const subtype = annot.lookup(PDFName.of("Subtype"));
      if (subtype?.toString() !== "/Link") continue;
      const action = annot.lookup(PDFName.of("A"));
      const uriObj = action?.lookup?.(PDFName.of("URI"));
      if (uriObj) {
        const uriStr = uriObj.decodeText ? uriObj.decodeText() : String(uriObj);
        foundUris.add(normalizeUri(uriStr));
      }
    }
  }

  const verifiedLinks = expectedLinks.filter((u) => foundUris.has(normalizeUri(u)));
  return {
    page_count: pages.length,
    max_pages: maxPages,
    within_page_limit: pages.length <= maxPages,
    expected_links: expectedLinks,
    verified_links: verifiedLinks,
    all_links_preserved: verifiedLinks.length === expectedLinks.length,
    css_preset_used: presetUsed,
  };
}

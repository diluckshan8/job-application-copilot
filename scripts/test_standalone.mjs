import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import JSZip from "jszip";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

import { DEFAULT_MASTER_RESUME, summarizeMasterResume } from "../extension/standalone/default_resume.js";
import {
  buildDeterministicCoverLetter,
  computeKeywordCoverage,
  detectCandidateCountry,
  detectTargetCountry,
  enforceResumeIntegrity,
  ensureVisaSponsorshipNote,
  extractKeywords,
  resumeToPlainText,
} from "../extension/standalone/skills_lexicon.js";
import { buildCoverLetterPdfBytes, buildResumePdfBytes } from "../extension/standalone/pdf_builder.js";
import { heuristicParseResume, parseDocxArrayBuffer, parsePdfArrayBuffer } from "../extension/standalone/resume_parser.js";

const SAMPLE_JD = `
Senior Backend & AI Engineer - Acme Cloud Labs (Singapore)
We build Python microservices with FastAPI, PostgreSQL, Redis, and Kafka.
Design RAG pipelines using Sentence Transformers, embeddings, and a vector database.
Deploy with Docker, Kubernetes, Terraform, and GitHub Actions on AWS.
Experience with Pytest, OAuth2, REST API design, and TypeScript required.
`;

console.log("1. Testing keyword extraction & anti-fabrication guardrails...");
const jdKeywords = extractKeywords(SAMPLE_JD);
const resumeText = resumeToPlainText(DEFAULT_MASTER_RESUME);
const cov = computeKeywordCoverage(resumeText, jdKeywords);
assert(cov.matched.includes("Python"));
assert(cov.matched.includes("FastAPI"));
assert(cov.matched.includes("PostgreSQL"));
assert(cov.matched.includes("Kubernetes"));

const enforced = enforceResumeIntegrity(
  DEFAULT_MASTER_RESUME,
  {
    summary: "Senior engineer with Python, FastAPI, and 99% latency drop — seamlessly delivered.",
    cover_letter:
      "I am thrilled to apply to Acme Cloud Labs. I spearheaded a 99% boost using Python, FastAPI, PostgreSQL, and Kubernetes with zero fluff.",
  },
  jdKeywords,
  SAMPLE_JD,
  "Senior Backend & AI Engineer",
  "Acme Cloud Labs",
  cov.matched
);
assert(enforced.warnings.length >= 2, "Expected warnings rejecting invented 99%");
assert(!enforced.tailoredResume.summary.includes("99%"));
assert(!enforced.coverLetterText.includes("99%"));
assert(!enforced.coverLetterText.includes("—"));
assert(!enforced.coverLetterText.toLowerCase().includes("thrilled"));
assert.deepEqual(enforced.tailoredResume.links, DEFAULT_MASTER_RESUME.links);
console.log("   OK");

console.log("2. Testing pdf-lib strict 2-page resume + 1-page cover letter & pypdf link verification...");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobcopilot-standalone-"));
const resumeOut = await buildResumePdfBytes(
  enforced.tailoredResume,
  "Acme Cloud Labs",
  "Senior Backend Engineer",
  2
);
assert(resumeOut.filename === "alex_senior_backend_engineer_resume.pdf", `Unexpected filename: ${resumeOut.filename}`);
assert(resumeOut.verification.page_count === 2, `Expected 2 pages, got ${resumeOut.verification.page_count}`);
assert(resumeOut.verification.all_links_preserved, "Resume links not all preserved!");

const bloated = structuredClone(DEFAULT_MASTER_RESUME);
for (let i = 0; i < 16; i += 1) {
  bloated.experience[0].bullets.push(
    `Engineered automated distributed check #${i} improving system observability and reliability across AWS EKS clusters.`
  );
}
const bloatedOut = await buildResumePdfBytes(bloated, "Overflow Corp", "Principal Engineer", 2);
assert(bloatedOut.verification.page_count <= 2, `Bloated resume stayed ${bloatedOut.verification.page_count} pages`);
assert(bloatedOut.verification.all_links_preserved);

const clOut = await buildCoverLetterPdfBytes(
  enforced.tailoredResume,
  "Acme Cloud Labs",
  "Senior Backend Engineer",
  buildDeterministicCoverLetter(DEFAULT_MASTER_RESUME, "Acme Cloud Labs", "Senior Backend Engineer", cov.matched),
  1
);
assert(clOut.filename === "alex_senior_backend_engineer_cover_letter.pdf", `Unexpected CL filename: ${clOut.filename}`);
assert(clOut.verification.page_count === 1, `Expected 1 page cover letter, got ${clOut.verification.page_count}`);
assert(clOut.verification.all_links_preserved);

const resumePdfPath = path.join(tmpDir, "resume.pdf");
const clPdfPath = path.join(tmpDir, "cover_letter.pdf");
fs.writeFileSync(resumePdfPath, resumeOut.bytes);
fs.writeFileSync(clPdfPath, clOut.bytes);

// Cross-check independently using Python pypdf if venv exists.
const pyBin = path.resolve("backend/.venv/bin/python");
if (fs.existsSync(pyBin)) {
  const pyCheck = `
from pypdf import PdfReader
for path, expected_pages, must_have in [
    (${JSON.stringify(resumePdfPath)}, 2, [
        "mailto:alex.chen@example.com",
        "https://www.linkedin.com/in/alex-chen-dev",
        "https://github.com/alexchen-dev",
        "https://medium.com/@alexchen.dev",
        "https://alexchen.dev",
    ]),
    (${JSON.stringify(clPdfPath)}, 1, [
        "mailto:alex.chen@example.com",
        "https://www.linkedin.com/in/alex-chen-dev",
    ]),
]:
    reader = PdfReader(path)
    assert len(reader.pages) == expected_pages, f"{path}: expected {expected_pages} pages, got {len(reader.pages)}"
    uris = set()
    for page in reader.pages:
        for ref in page.get("/Annots") or []:
            obj = ref.get_object()
            if obj.get("/Subtype") == "/Link":
                action = obj.get("/A")
                if action:
                    aobj = action.get_object()
                    if aobj.get("/URI"):
                        uris.add(str(aobj["/URI"]).rstrip("/"))
    for url in must_have:
        assert url.rstrip("/") in uris, f"Missing URI {url} in {path}; found {uris}"
print("   Independent pypdf page-count & URI check PASSED.")
`;
  console.log(execFileSync(pyBin, ["-c", pyCheck], { encoding: "utf-8" }).trim());
}

console.log("3. Testing in-browser PDF parser (text + /Link annotations via pdf.js)...");
const parsedPdf = await parsePdfArrayBuffer(resumeOut.bytes.buffer.slice(resumeOut.bytes.byteOffset, resumeOut.bytes.byteOffset + resumeOut.bytes.byteLength), pdfjsLib);
const reparsed = heuristicParseResume(parsedPdf.text, parsedPdf.urls);
const info = summarizeMasterResume(reparsed);
assert.equal(info.email, "alex.chen@example.com");
assert(info.links.some((l) => l.url.includes("linkedin.com/in/alex-chen-dev")));
assert(info.links.some((l) => l.url.includes("github.com/alexchen-dev")));
assert(info.links.some((l) => l.url.includes("medium.com/@alexchen.dev")));
console.log("   OK");

console.log("4. Testing in-browser DOCX parser (XML + hyperlink rels via JSZip)...");
const zip = new JSZip();
zip.file(
  "word/document.xml",
  `<?xml version="1.0" encoding="UTF-8"?>
  <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body>
      <w:p><w:r><w:t>Priya Nair</w:t></w:r></w:p>
      <w:p><w:r><w:t>Senior Platform Engineer | Singapore</w:t></w:r></w:p>
      <w:p><w:r><w:t>priya.nair@techmail.sg | +65 9876 5432</w:t></w:r></w:p>
      <w:p><w:r><w:t>Skills</w:t></w:r></w:p>
      <w:p><w:r><w:t>Backend: Python, FastAPI, PostgreSQL, Kubernetes</w:t></w:r></w:p>
      <w:p><w:r><w:t>Experience</w:t></w:r></w:p>
      <w:p><w:r><w:t>Staff Engineer | LedgerPulse SG | 2022 - Present</w:t></w:r></w:p>
      <w:p><w:r><w:t>- Built FastAPI services handling 20,000 RPM on PostgreSQL.</w:t></w:r></w:p>
    </w:body>
  </w:document>`
);
zip.file(
  "word/_rels/document.xml.rels",
  `<?xml version="1.0" encoding="UTF-8"?>
  <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://www.linkedin.com/in/priya-nair-eng" TargetMode="External"/>
    <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://github.com/priyanair-dev" TargetMode="External"/>
  </Relationships>`
);
const docxArrayBuf = await zip.generateAsync({ type: "arraybuffer" });
const parsedDocx = await parseDocxArrayBuffer(docxArrayBuf);
const docxResume = heuristicParseResume(parsedDocx.text, parsedDocx.urls);
assert.equal(docxResume.contact.email, "priya.nair@techmail.sg");
assert(docxResume.links.some((l) => l.url.includes("linkedin.com/in/priya-nair-eng")));
assert(docxResume.links.some((l) => l.url.includes("github.com/priyanair-dev")));
assert(docxResume.experience.length >= 1);
console.log("   OK");

console.log("5. Verifying vendored assets are MV3 CSP-clean & readable...");
const vendorDir = path.resolve("extension/vendor");
const transformersContent = fs.readFileSync(path.join(vendorDir, "transformers.js"), "utf8");
assert(
  transformersContent.includes("/* patched-iterative-readResponse */"),
  "transformers.js missing patched iterative readResponse!"
);
const transformersLines = transformersContent.split("\n");
const maxExecLineLen = transformersLines
  .filter((l) => !l.startsWith("export {"))
  .reduce((m, l) => Math.max(m, l.length), 0);
assert(
  maxExecLineLen < 5000,
  `transformers.js has an overly long executable line (${maxExecLineLen} chars)`
);

// Extract and verify the patched readResponse handles chunked streams without Content-Length & emits 0 warnings.
const readRespMatch = transformersContent.match(
  /async function readResponse\(response, progress_callback\) \{[\s\S]*?\n\}/
);
assert(readRespMatch, "Could not locate patched readResponse function in transformers.js");
const patchedReadResponseFn = new Function(`return (${readRespMatch[0]});`)();
const origWarn = console.warn;
const capturedWarns = [];
console.warn = (...args) => capturedWarns.push(args.join(" "));
try {
  const part1 = new TextEncoder().encode("hello ");
  const part2 = new TextEncoder().encode("world!");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(part1);
      controller.enqueue(part2);
      controller.close();
    },
  });
  const fakeResp = new Response(stream, {
    status: 200,
    headers: { "Content-Encoding": "gzip" },
  });
  const progressEvents = [];
  const bytes = await patchedReadResponseFn(fakeResp, (e) => progressEvents.push(e));
  assert.equal(new TextDecoder().decode(bytes), "hello world!");
  assert.equal(capturedWarns.length, 0, `readResponse emitted warnings: ${capturedWarns.join("; ")}`);
  assert(progressEvents.some((e) => e.progress === 100), "Expected final 100% progress event");
} finally {
  console.warn = origWarn;
}

for (const entry of fs.readdirSync(vendorDir).sort()) {
  if (!entry.endsWith(".js") && !entry.endsWith(".mjs")) continue;
  const content = fs.readFileSync(path.join(vendorDir, entry), "utf8");
  assert(!/\beval\s*\(/.test(content), `Found eval( in extension/vendor/${entry}`);
  assert(!/(?:new\s+)?\bFunction\s*\(/.test(content), `Found Function( in extension/vendor/${entry}`);
}
console.log(`   OK (max executable transformers.js line length: ${maxExecLineLen} chars; readResponse 0 warnings)`);

console.log("6. Testing layout-preserving PDF roundtrip (centered serif, phone/company/inline links) & TailorTab branding...");
const manifest = JSON.parse(fs.readFileSync(path.resolve("extension/manifest.json"), "utf8"));
assert.equal(manifest.name, "TailorTab");
for (const iconRel of Object.values(manifest.icons || {})) {
  assert(fs.existsSync(path.resolve("extension", iconRel)), `Missing icon: ${iconRel}`);
}

const layoutRoundtrip = await parsePdfArrayBuffer(
  resumeOut.bytes.buffer.slice(resumeOut.bytes.byteOffset, resumeOut.bytes.byteOffset + resumeOut.bytes.byteLength),
  pdfjsLib
);
assert(layoutRoundtrip.layout, "Expected extractPdfLayout() to return a usable layout");
const layoutResume = heuristicParseResume(
  layoutRoundtrip.text,
  layoutRoundtrip.urls,
  layoutRoundtrip.linkAnchors,
  layoutRoundtrip.layout
);
assert(layoutResume.pdf_layout, "Expected pdf_layout attached to parsed resume");
const layoutPdfOut = await buildResumePdfBytes(
  { ...layoutResume, summary: enforced.tailoredResume.summary },
  "Acme Cloud Labs",
  "Senior Backend Engineer",
  2,
  { jdKeywords, jdText: SAMPLE_JD }
);
assert(layoutPdfOut.verification.within_page_limit, `Layout resume exceeded 2 pages: ${layoutPdfOut.verification.page_count}`);
assert(layoutPdfOut.verification.all_links_preserved, "Layout resume dropped links!");
const layoutClOut = await buildCoverLetterPdfBytes(
  layoutResume,
  "Acme Cloud Labs",
  "Senior Backend Engineer",
  buildDeterministicCoverLetter(layoutResume, "Acme Cloud Labs", "Senior Backend Engineer", cov.matched),
  1
);
assert(layoutClOut.verification.within_page_limit, `Layout cover letter exceeded 1 page: ${layoutClOut.verification.page_count}`);
assert(layoutClOut.verification.expected_links.length >= 4, `Expected >=4 header links on layout cover letter, got ${layoutClOut.verification.expected_links.length}`);
assert(layoutClOut.verification.all_links_preserved, "Layout cover letter dropped header links!");
console.log(
  `   OK (layout resume: ${layoutPdfOut.verification.page_count}p, ${layoutPdfOut.verification.verified_links.length}/${layoutPdfOut.verification.expected_links.length} links; cover letter: ${layoutClOut.verification.page_count}p, ${layoutClOut.verification.verified_links.length}/${layoutClOut.verification.expected_links.length} links)`
);

console.log("7. Testing international visa sponsorship note detection...");
const slResume = { ...DEFAULT_MASTER_RESUME, contact: { ...DEFAULT_MASTER_RESUME.contact, location: "Colombo, Sri Lanka" } };
assert.equal(detectCandidateCountry(slResume), "Sri Lanka");
assert.equal(detectTargetCountry("Senior Engineer based in Singapore.", "Senior Engineer", "Acme", "https://www.jobstreet.com.sg/job/1"), "Singapore");
assert.equal(detectTargetCountry("AI Fullstack Engineer in Jakarta, Indonesia", "AI Engineer", "Eka Hospital", ""), "Indonesia");
const abroadCl = ensureVisaSponsorshipNote("I am applying for the role.\n\nSincerely,\nCandidate", "Sri Lanka", "Singapore");
assert(abroadCl.includes("currently based in Sri Lanka") && abroadCl.includes("visa sponsorship") && abroadCl.includes("Singapore"));
const localCl = ensureVisaSponsorshipNote("I am applying for the role.\n\nSincerely,\nCandidate", "Sri Lanka", "Sri Lanka");
assert(!localCl.includes("sponsorship"));
console.log("   OK");

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log("\nALL STANDALONE EXTENSION TESTS PASSED!");

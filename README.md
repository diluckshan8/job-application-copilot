<p align="center">
  <img src="assets/cover.png" alt="TailorTab cover" width="860" />
</p>

<p align="center">
  <img alt="License: All Rights Reserved" src="https://img.shields.io/badge/license-All%20Rights%20Reserved-1f242d?style=flat-square" />
  <img alt="Chrome Extension MV3" src="https://img.shields.io/badge/Chrome-Manifest%20V3-1f242d?style=flat-square" />
  <img alt="WebGPU / WASM In-Browser AI" src="https://img.shields.io/badge/AI-WebGPU%20%2F%20WASM-1f242d?style=flat-square" />
  <img alt="Zero Ollama Required" src="https://img.shields.io/badge/setup-Zero%20Ollama%20Required-1f242d?style=flat-square" />
  <img alt="Strict 2-Page ATS PDF" src="https://img.shields.io/badge/PDF-Strict%202--Page%20ATS-1f242d?style=flat-square" />
</p>

<h1 align="center">TailorTab</h1>

<p align="center">
  <b>A local-first Chrome Extension (Manifest V3) that tailors your resume and cover letter to the job in your current tab — ATS scoring, original layout &amp; links preserved, strict 2-page PDFs, and Apply/Gmail workflows completely inside your browser. Zero Ollama, zero Python, and zero backend required.</b>
</p>

---

## Key Features

- **100% Standalone In-Browser AI (Default Mode)**: Uses bundled **Transformers.js (ONNX Runtime Web)** inside a dedicated Web Worker with **WebGPU** acceleration (and automatic single-threaded **WebAssembly** fallback). Quantized weights (`Xenova/all-MiniLM-L6-v2` and `HuggingFaceTB/SmolLM2-135M-Instruct`) download once on demand and cache persistently in Chrome.
- **Zero Bot-Blocking JD Extraction**: Reads job title, company, description, Apply button type, and recruiter email directly from your already logged-in **LinkedIn**, **Foundit SG**, **JobStreet SG**, or any company careers page (JSON-LD + `<article>` / `<main>` fallback).
- **Upload Your Original Resume (No Manual JSON Editing)**: Drop in your existing **PDF**, **DOCX**, **TXT**, **MD**, or **JSON** resume in the Side Panel. Parses visible text **and embedded clickable hyperlinks** (`/Link` annotations via `pdf.js`, hyperlink relationships via `JSZip`) straight into your local profile.
- **Keeps Your Original Format & Links**: When you upload a PDF resume, TailorTab captures its exact layout (page size, fonts, centered header, section rules, right-aligned dates, bullets) and every clickable hyperlink (phone, email, LinkedIn, Medium, company websites, certificate links) and reproduces them in the tailored resume and cover letter.
- **Strict 2-Page Monochrome ATS PDFs with Clickable Links**: Generates resume PDFs (**strictly <= 2 pages**) and cover letters (**1 page**) via `pdf-lib` with progressive spacing tightening, trailing-bullet overflow protection, and verified clickable `/Link` `/URI` annotations.
- **Anti-Hallucination Guardrails**: Never invents companies, degrees, dates, or numeric metrics. Strips em-dashes and AI clichés, reorders skills and bullets by JD relevance, and verifies every numeric token against your source resume.
- **Human-in-the-Loop Apply & Gmail Draft Flow**: Smoothly scrolls to and highlights the Easy Apply / Quick Apply / Apply button (never auto-submits final forms), or downloads both tailored PDFs and opens a pre-filled **Gmail Compose** tab with zero OAuth setup.
- **Optional macOS Companion Backend**: Still includes an optional `backend/` FastAPI + Ollama + WeasyPrint + SQLite + Google Gmail API OAuth2 draft server (the macOS companion still installs as `JobCopilot.app` with unchanged identifiers) selectable from the **AI Engine** dropdown in the Side Panel.

---

## Full Architecture

```mermaid
flowchart TB
    subgraph Tab["Logged-In Browser Tab (Zero Bot-Blocking)"]
        JobPage["LinkedIn / Foundit SG / JobStreet SG / Careers Page"]
        CS["content.js (Site-Aware JD Extractor + Human-in-the-Loop Apply Highlighter)"]
        JobPage <--> CS
    end

    subgraph Ext["Chrome Extension MV3 (100% Standalone - No Ollama Needed)"]
        UI["Side Panel UI (Monochrome Accessible Form + ATS Breakdown)"]
        Parser["In-Browser Resume Parser (pdf.js + JSZip: PDF/DOCX Text & Hyperlinks)"]
        Worker["Web Worker AI Engine (Transformers.js WebGPU / WASM)"]
        Embed["all-MiniLM-L6-v2 ONNX (Chunked Semantic + Keyword ATS Scorer)"]
        LLM["SmolLM2-135M-Instruct ONNX (Grounded Rewriter + Fact Guardrails)"]
        PDF["pdf-lib Renderer (Strict 2-Page Resume + 1-Page Cover Letter + /Link URIs)"]
        Store["chrome.storage.local + IndexedDB (Cached Weights, Profile & History)"]
        GmailWeb["Gmail Compose Prefill + Dual PDF Download"]

        UI --> Parser --> Store
        UI <--> Worker
        Worker --> Embed
        Worker --> LLM
        Worker <--> Store
        UI --> PDF
        UI --> GmailWeb
    end

    subgraph Opt["Optional macOS Companion Backend (FastAPI + Ollama)"]
        API["FastAPI Server (127.0.0.1:8000) + JobCopilot.app Menu Bar"]
        Ollama["Ollama Local LLM + WeasyPrint PDF + SQLite + Gmail OAuth Drafts"]
        API --> Ollama
    end

    CS <--> UI
    UI -. "Optional Hybrid Mode" .-> API
```

---

## Repository Layout

```text
job-application-copilot/
├── assets/
│   ├── logo.png                  # Minimal monochrome icon mark (512x512)
│   └── cover.png                 # README hero banner (1600x480)
├── extension/                    # Ready-to-load Chrome Extension (Manifest V3)
│   ├── manifest.json             # MV3 config, CSP ('wasm-unsafe-eval'), scoped permissions
│   ├── background.js             # Side Panel trigger service worker
│   ├── content.js                # Site-aware JD extractor & Apply button highlighter
│   ├── ai_worker.js              # Web Worker: Transformers.js WebGPU / WASM inference
│   ├── sidepanel.html            # Accessible monochrome Side Panel UI
│   ├── sidepanel.css             # #000000 / #FFFFFF Swiss engineering styles
│   ├── sidepanel.js              # Hybrid router (Standalone default / Optional backend)
│   ├── icons/                    # PNG icons (16x16, 48x48, 128x128)
│   ├── standalone/
│   │   ├── default_resume.js     # Starter profile & metadata summary helper
│   │   ├── skills_lexicon.js     # 160+ hard-skill lexicon & anti-fabrication guardrails
│   │   ├── resume_parser.js      # In-browser PDF / DOCX / TXT / JSON parser
│   │   ├── pdf_builder.js        # Strict 2-page PDF + /Link URI generator (pdf-lib)
│   │   └── gmail_drafter.js      # Zero-OAuth Gmail Compose + dual PDF downloader
│   └── vendor/                   # Pre-bundled browser runtimes (no npm install needed to use)
├── backend/                      # Optional local FastAPI + Ollama + WeasyPrint + Gmail OAuth server
├── macos/                        # Optional native macOS menu bar app source (JobCopilotMenuApp.swift)
├── scripts/
│   ├── build_extension.mjs       # Rebuilds extension/vendor/ bundles via esbuild
│   ├── build_macos_app.sh        # Builds & ad-hoc signs JobCopilot.app
│   ├── generate_assets.swift     # Generates logo, cover banner, and extension icons
│   └── test_standalone.mjs       # Verifies standalone parser, guardrails, and pdf-lib output
├── LICENSE                       # Copyright (c) 2026 Diluckshan Puviraj. All rights reserved.
└── package.json
```

---

## Quick Start (Anyone — Zero Ollama, Zero Python)

1. Clone or download this repository:
   ```bash
   git clone https://github.com/diluckshan8/job-application-copilot.git
   ```
2. Open Chrome and go to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `job-application-copilot/extension` folder.
5. Pin **TailorTab** in your Chrome toolbar and click its icon to open the Side Panel.
6. Expand **Master Resume**, upload your original **PDF**, **DOCX**, **TXT**, **MD**, or **JSON** resume, and click **Upload & Generate Master Resume**.
7. Open any job listing on **LinkedIn**, **Foundit SG**, **JobStreet SG**, or a company careers site:
   - Click **Extract JD** (grant host permission if prompted for an external careers domain).
   - Click **Tailor Resume & Cover Letter** (first run caches the quantized ONNX models locally in Chrome with a live progress bar; subsequent runs are instant).
   - Preview or download your verified **2-page Resume PDF** and **1-page Cover Letter PDF**.
   - Click **Highlight Apply Button** for human-in-the-loop review, or **Create Gmail Draft** to download both PDFs and open a pre-filled Gmail Compose tab.

---

## Rebuilding Extension Bundles from Source

The pre-built `extension/vendor/` bundles are committed so users do not need Node.js. If you modify dependencies or want to rebuild them:

```bash
npm install
npm run build:extension
npm run test:standalone
```

---

## Optional: Local FastAPI + Ollama + Gmail API OAuth Companion (macOS)

If you prefer **WeasyPrint** HTML-to-PDF rendering, **Ollama** (`qwen2.5-coder:1.5b`), **SQLite** tracking, and **Google Gmail API OAuth2 Drafts** with both PDFs automatically attached server-side:

```bash
bash backend/scripts/setup.sh
```

This installs Homebrew `pango`, sets up `backend/.venv`, builds `JobCopilot.app` (the macOS companion still installs as `JobCopilot.app` with unchanged identifiers, including the menu bar status monitor with **Stop Copilot & Ollama (Free RAM)**), and installs the user LaunchAgent (`com.jobcopilot.backend`) on `http://127.0.0.1:8000`. Then switch **AI Engine** in the Side Panel to **Local FastAPI + Ollama (Optional)**.

For Gmail API Drafts:
1. Enable **Gmail API** in Google Cloud Console and configure an OAuth consent screen (`https://www.googleapis.com/auth/gmail.compose`).
2. Download your Desktop app OAuth credentials to `backend/credentials.json` (gitignored).
3. On first draft creation, approve the browser OAuth prompt to generate `backend/token.json` (`0600` permissions).

---

## Privacy & Security

- All resume parsing, ATS scoring, LLM inference, PDF generation, and history storage run locally on your machine.
- The extension only connects to `https://huggingface.co` / `*.hf.co` on first demand to download quantized ONNX model files into Chrome's IndexedDB cache.
- Secrets and personal artifacts (`.env`, `credentials.json`, `token.json`, `applications.sqlite`, `uploads/`, generated PDFs) are excluded in `.gitignore`.

---

## License

Copyright (c) 2026 **Diluckshan Puviraj**. All rights reserved. See [`LICENSE`](LICENSE) for full terms.

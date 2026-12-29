// Side Panel controller supporting Standalone In-Browser AI (WebGPU/WASM, zero Ollama)
// and optional Local FastAPI + Ollama companion backend.

import { DEFAULT_MASTER_RESUME, summarizeMasterResume } from "./standalone/default_resume.js";
import { openGmailDraftWithDownloads } from "./standalone/gmail_drafter.js";
import { buildCoverLetterPdfBytes, buildResumePdfBytes } from "./standalone/pdf_builder.js";
import { parseResumeFile } from "./standalone/resume_parser.js";

const API_BASE = "http://127.0.0.1:8000";
const STORAGE_KEY_FORM = "copilot_form_state";
const STORAGE_KEY_RESULT = "copilot_last_result";
const STORAGE_KEY_ENGINE = "copilot_engine_mode";
const STORAGE_KEY_RESUME = "copilot_master_resume";
const STORAGE_KEY_HISTORY = "copilot_applications_log";
const MAX_LOCAL_APPLICATIONS = 5;

const el = {
  healthPill: document.getElementById("health-pill"),
  statusBanner: document.getElementById("status-banner"),
  modelProgressWrap: document.getElementById("model-progress-wrap"),
  modelProgressLabel: document.getElementById("model-progress-label"),
  modelProgress: document.getElementById("model-progress"),
  engineMode: document.getElementById("engine-mode"),
  profileDetails: document.getElementById("profile-details"),
  profileSummaryLine: document.getElementById("profile-summary-line"),
  profileMeta: document.getElementById("profile-meta"),
  uploadResumeForm: document.getElementById("upload-resume-form"),
  resumeFileInput: document.getElementById("resume-file-input"),
  uploadResumeBtn: document.getElementById("upload-resume-btn"),
  extractBtn: document.getElementById("extract-btn"),
  highlightBtn: document.getElementById("highlight-btn"),
  tailorForm: document.getElementById("tailor-form"),
  tailorBtn: document.getElementById("tailor-btn"),
  jobTitle: document.getElementById("job-title"),
  companyName: document.getElementById("company-name"),
  applyType: document.getElementById("apply-type"),
  sourceSite: document.getElementById("source-site"),
  recruiterEmail: document.getElementById("recruiter-email"),
  jdText: document.getElementById("jd-text"),
  resultsSection: document.getElementById("results-section"),
  tailoringMode: document.getElementById("tailoring-mode"),
  atsBeforeTotal: document.getElementById("ats-before-total"),
  atsBeforeDetail: document.getElementById("ats-before-detail"),
  atsAfterTotal: document.getElementById("ats-after-total"),
  atsAfterDetail: document.getElementById("ats-after-detail"),
  warningsBox: document.getElementById("warnings-box"),
  matchedCount: document.getElementById("matched-count"),
  missingCount: document.getElementById("missing-count"),
  matchedKeywords: document.getElementById("matched-keywords"),
  missingKeywords: document.getElementById("missing-keywords"),
  pdfVerification: document.getElementById("pdf-verification"),
  resumePreviewLink: document.getElementById("resume-preview-link"),
  resumeDownloadLink: document.getElementById("resume-download-link"),
  clPreviewLink: document.getElementById("cl-preview-link"),
  clDownloadLink: document.getElementById("cl-download-link"),
  gmailDraftBtn: document.getElementById("gmail-draft-btn"),
  draftResult: document.getElementById("draft-result"),
  draftUrlLink: document.getElementById("draft-url-link"),
  refreshHistoryBtn: document.getElementById("refresh-history-btn"),
  historyList: document.getElementById("history-list"),
};

let activeTabState = { id: null, url: "", origin: "", permitted: false };
let lastTailorResult = null;
let lastStandaloneBlobs = { resumeBlob: null, resumeFilename: "", clBlob: null, clFilename: "" };
let activeObjectUrls = [];
let currentListingUrl = "";
let healthPollTimer = null;
let aiWorker = null;
let workerSeq = 0;
const workerPending = new Map();

// --- Accessible :user-invalid ARIA sync ---
const linkError = (field, shown) => {
  const errorId = field.dataset.error;
  if (!errorId) return;
  const ids = (field.getAttribute("aria-describedby") || "")
    .split(/\s+/)
    .filter((id) => id && id !== errorId);
  if (shown) ids.push(errorId);
  if (ids.length) field.setAttribute("aria-describedby", ids.join(" "));
  else field.removeAttribute("aria-describedby");
};

const errorAnnouncer = document.createElement("div");
errorAnnouncer.setAttribute("aria-live", "polite");
errorAnnouncer.classList.add("visually-hidden");
document.body.append(errorAnnouncer);
let announceTimer;
let announcedField;
const flaggedFields = new WeakSet();
const announcedFields = new WeakSet();

const spokenText = (node) => {
  const copy = node.cloneNode(true);
  copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
  copy.querySelectorAll('[role="img"][aria-label]').forEach((n) =>
    n.replaceWith(`${n.getAttribute("aria-label")}: `)
  );
  return copy.textContent.replace(/\s+/g, " ").trim();
};

const announceError = (field) => {
  const errorEl = document.getElementById(field.dataset.error);
  if (!errorEl) return;
  const label = field.labels?.[0] ? `${spokenText(field.labels[0])}: ` : "";
  clearTimeout(announceTimer);
  errorAnnouncer.textContent = "";
  announcedField = field;
  announceTimer = setTimeout(() => {
    errorAnnouncer.textContent = label + spokenText(errorEl);
  }, 400);
};

const syncAria = (field, announce = false) => {
  if (!field?.matches?.("input, select, textarea")) return;
  const invalid = field.matches(":user-invalid");
  if (invalid) {
    if (announce && !announcedFields.has(field)) {
      announceError(field);
      announcedFields.add(field);
    }
    field.setAttribute("aria-invalid", "true");
    linkError(field, true);
    flaggedFields.add(field);
  } else if (flaggedFields.has(field) || field.getAttribute("aria-invalid") !== "true") {
    field.setAttribute("aria-invalid", "false");
    linkError(field, false);
    flaggedFields.delete(field);
    announcedFields.delete(field);
    if (announcedField === field) {
      clearTimeout(announceTimer);
      errorAnnouncer.textContent = "";
    }
  }
};

document.querySelectorAll("input, select, textarea").forEach((field) => syncAria(field));
document.addEventListener("blur", (e) => syncAria(e.target, true), true);
document.addEventListener("input", (e) => {
  if (e.target.hasAttribute("aria-invalid")) syncAria(e.target);
});
document.addEventListener("change", (e) => syncAria(e.target, true), true);
document.addEventListener(
  "invalid",
  (e) => {
    announcedFields.add(e.target);
    syncAria(e.target);
  },
  true
);

// --- Utility helpers ---
function showStatus(message) {
  el.statusBanner.textContent = message;
  el.statusBanner.hidden = !message;
}

function setProgress(label, value, visible = true) {
  el.modelProgressWrap.hidden = !visible;
  if (visible) {
    el.modelProgressLabel.textContent = label;
    el.modelProgress.value = Math.max(0, Math.min(100, Number(value) || 0));
  }
}

function revokeObjectUrls() {
  for (const url of activeObjectUrls) {
    URL.revokeObjectURL(url);
  }
  activeObjectUrls = [];
}

function isBrowserMode() {
  return el.engineMode.value !== "backend";
}

async function fetchJsonWithDeadline(url, options = {}, timeoutMs = 15000) {
  try {
    const response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { detail: text };
    }
    if (!response.ok) {
      throw new Error(data?.detail || `HTTP ${response.status}`);
    }
    return data;
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s.`, { cause: err });
    }
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error("Request was cancelled.", { cause: err });
    }
    throw err;
  }
}

// --- Web Worker client (lazy, on-demand) ---
function getAiWorker() {
  if (aiWorker) return aiWorker;
  aiWorker = new Worker(new URL("./ai_worker.js", import.meta.url), { type: "module" });
  aiWorker.addEventListener("message", ({ data }) => {
    if (data?.type === "PROGRESS") {
      const fileName = data.file ? ` (${data.file.split("/").pop()})` : "";
      setProgress(`${data.stage}${fileName}: ${data.progress}%`, data.progress, true);
      return;
    }
    if (data?.type === "STATUS") {
      showStatus(data.message);
      return;
    }
    if (data?.id && workerPending.has(data.id)) {
      const pending = workerPending.get(data.id);
      workerPending.delete(data.id);
      if (data.type === "ERROR") pending.reject(new Error(data.message || "Worker error"));
      else pending.resolve(data);
    }
  });
  return aiWorker;
}

function callAiWorker(payload) {
  const id = ++workerSeq;
  const { promise, resolve, reject } = Promise.withResolvers();
  workerPending.set(id, { resolve, reject });
  getAiWorker().postMessage({ ...payload, id });
  return promise;
}

// --- Storage helpers (standalone mode) ---
async function getLocalMasterResume() {
  const stored = await chrome.storage.local.get(STORAGE_KEY_RESUME);
  if (stored[STORAGE_KEY_RESUME] && typeof stored[STORAGE_KEY_RESUME] === "object") {
    return stored[STORAGE_KEY_RESUME];
  }
  return structuredClone(DEFAULT_MASTER_RESUME);
}

async function appendLocalApplication(entry) {
  const stored = await chrome.storage.local.get(STORAGE_KEY_HISTORY);
  const existing = Array.isArray(stored[STORAGE_KEY_HISTORY]) ? stored[STORAGE_KEY_HISTORY] : [];
  const next = [entry, ...existing].slice(0, MAX_LOCAL_APPLICATIONS);
  await chrome.storage.local.set({ [STORAGE_KEY_HISTORY]: next });
}

async function updateLocalApplicationStatus(appId, status) {
  const stored = await chrome.storage.local.get(STORAGE_KEY_HISTORY);
  const existing = Array.isArray(stored[STORAGE_KEY_HISTORY]) ? stored[STORAGE_KEY_HISTORY] : [];
  const updated = existing
    .slice(0, MAX_LOCAL_APPLICATIONS)
    .map((row) => (row.id === appId ? { ...row, status } : row));
  await chrome.storage.local.set({ [STORAGE_KEY_HISTORY]: updated });
}

// --- Active tab & optional permission handling ---
async function refreshActiveTabState() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url) {
      activeTabState = { id: null, url: "", origin: "", permitted: false };
      return;
    }
    let origin = "";
    let permitted = false;
    try {
      const parsed = new URL(tab.url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        origin = parsed.origin;
        permitted = await chrome.permissions.contains({ origins: [`${origin}/*`] });
      }
    } catch {
      origin = "";
      permitted = false;
    }
    activeTabState = { id: tab.id, url: tab.url, origin, permitted };
  } catch {
    activeTabState = { id: null, url: "", origin: "", permitted: false };
  }
}

function requestOriginPermissionSync() {
  if (
    !activeTabState.origin ||
    activeTabState.permitted ||
    activeTabState.origin.startsWith("http://127.0.0.1") ||
    activeTabState.origin.startsWith("http://localhost")
  ) {
    return Promise.resolve(true);
  }
  return chrome.permissions.request({ origins: [`${activeTabState.origin}/*`] });
}

async function persistFormState() {
  await chrome.storage.local.set({
    [STORAGE_KEY_FORM]: {
      title: el.jobTitle.value,
      company: el.companyName.value,
      apply_type: el.applyType.value,
      source_site: el.sourceSite.value,
      recruiter_email: el.recruiterEmail.value,
      jd_text: el.jdText.value,
      url: currentListingUrl,
    },
  });
}

// --- Rendering helpers ---
function renderKeywordChips(container, keywords, chipClass) {
  if (!keywords || keywords.length === 0) {
    const empty = document.createElement("span");
    empty.className = "muted-item";
    empty.textContent = "None";
    container.replaceChildren(empty);
    return;
  }
  const chips = keywords.slice(0, 30).map((kw) => {
    const span = document.createElement("span");
    span.className = `chip ${chipClass}`;
    span.textContent = kw;
    return span;
  });
  container.replaceChildren(...chips);
}

function formatModeBadge(mode) {
  const map = {
    browser_webgpu_f16: "WebGPU FP16",
    browser_webgpu: "WebGPU",
    browser_wasm: "Browser WASM",
    ollama: "Ollama LLM",
    deterministic_fallback: "Deterministic",
  };
  return map[mode] || mode;
}

function renderTailorResult(data, blobUrls = null) {
  lastTailorResult = data;
  el.resultsSection.hidden = false;
  el.tailoringMode.textContent = formatModeBadge(data.tailoring_mode);

  el.atsBeforeTotal.textContent = `${data.ats_before.total.toFixed(1)}`;
  el.atsBeforeDetail.textContent = `Sem ${data.ats_before.semantic.toFixed(0)} | KW ${data.ats_before.keyword_coverage.toFixed(0)}%`;

  el.atsAfterTotal.textContent = `${data.ats_after.total.toFixed(1)}`;
  el.atsAfterDetail.textContent = `Sem ${data.ats_after.semantic.toFixed(0)} | KW ${data.ats_after.keyword_coverage.toFixed(0)}%`;

  if (data.warnings && data.warnings.length > 0) {
    el.warningsBox.textContent = data.warnings.join(" ");
    el.warningsBox.hidden = false;
  } else {
    el.warningsBox.textContent = "";
    el.warningsBox.hidden = true;
  }

  el.matchedCount.textContent = String(data.matched_keywords.length);
  el.missingCount.textContent = String(data.missing_keywords.length);
  renderKeywordChips(el.matchedKeywords, data.matched_keywords, "chip-matched");
  renderKeywordChips(el.missingKeywords, data.missing_keywords, "chip-missing");

  const rVer = data.resume_verification;
  const cVer = data.cover_letter_verification;
  const line1 = document.createElement("div");
  line1.textContent = `Resume: ${rVer.page_count}/${rVer.max_pages} pages ${rVer.within_page_limit ? "[OK]" : "[OVER]"} | Links: ${rVer.verified_links.length}/${rVer.expected_links.length} ${rVer.all_links_preserved ? "[OK]" : "[CHECK]"}`;
  const line2 = document.createElement("div");
  line2.textContent = `Cover Letter: ${cVer.page_count}/${cVer.max_pages} page ${cVer.within_page_limit ? "[OK]" : "[OVER]"} | Links: ${cVer.verified_links.length}/${cVer.expected_links.length}`;
  el.pdfVerification.replaceChildren(line1, line2);

  if (blobUrls) {
    el.resumePreviewLink.href = blobUrls.resumeUrl;
    el.resumeDownloadLink.href = blobUrls.resumeUrl;
    el.resumeDownloadLink.download = data.resume_pdf_filename;
    el.clPreviewLink.href = blobUrls.clUrl;
    el.clDownloadLink.href = blobUrls.clUrl;
    el.clDownloadLink.download = data.cover_letter_pdf_filename;
  } else if (data.resume_pdf_url) {
    el.resumePreviewLink.href = data.resume_pdf_url;
    el.resumeDownloadLink.href = `${data.resume_pdf_url}?download=1`;
    el.resumeDownloadLink.removeAttribute("download");
    el.clPreviewLink.href = data.cover_letter_pdf_url;
    el.clDownloadLink.href = `${data.cover_letter_pdf_url}?download=1`;
    el.clDownloadLink.removeAttribute("download");
  }
  el.draftResult.hidden = true;
}

function renderProfileInfo(profile, autoExpand = false) {
  const roleWord = profile.experience_count === 1 ? "role" : "roles";
  const linkWord = profile.links.length === 1 ? "link" : "links";
  if (profile.is_starter_template) {
    el.profileSummaryLine.textContent = "Master Resume: Starter Template (Upload Yours)";
    el.profileMeta.textContent =
      "Currently using the demo Alex Chen resume. Upload your original PDF, DOCX, TXT, or JSON below to replace it.";
    if (autoExpand) el.profileDetails.open = true;
  } else {
    el.profileSummaryLine.textContent = `Master Resume: ${profile.name} (${profile.experience_count} ${roleWord}, ${profile.links.length} ${linkWord})`;
    const linkLabels = profile.links.map((l) => l.label).join(", ") || "none detected";
    el.profileMeta.textContent = `${profile.email || "No email"} | ${profile.skills_count} skills | Links: ${linkLabels}`;
  }
}

function applyBackendHealthState(health) {
  if (healthPollTimer) {
    clearTimeout(healthPollTimer);
    healthPollTimer = null;
  }
  if (health.ollama_reachable && health.model_installed) {
    el.healthPill.textContent = "API + Ollama OK";
    el.healthPill.classList.add("pill-online");
  } else if (health.pull_in_progress) {
    const pct =
      typeof health.pull_percent === "number" ? ` ${Math.round(health.pull_percent)}%` : "";
    el.healthPill.textContent = `Pulling Model${pct}`;
    el.healthPill.classList.remove("pill-online");
    healthPollTimer = setTimeout(() => {
      void checkHealth();
    }, 3000);
  } else if (health.ollama_reachable) {
    el.healthPill.textContent = "Start Model";
    el.healthPill.classList.remove("pill-online");
  } else {
    el.healthPill.textContent = "Start Ollama";
    el.healthPill.classList.remove("pill-online");
  }
}

async function checkHealth() {
  if (healthPollTimer) {
    clearTimeout(healthPollTimer);
    healthPollTimer = null;
  }
  if (isBrowserMode()) {
    try {
      const caps = await callAiWorker({ type: "CHECK_CAPABILITIES" });
      el.healthPill.textContent = caps.hasWebGpu ? "Browser AI (WebGPU)" : "Browser AI (WASM)";
      el.healthPill.classList.add("pill-online");
    } catch {
      el.healthPill.textContent = "Browser AI Ready";
      el.healthPill.classList.add("pill-online");
    }
    return;
  }

  try {
    const health = await fetchJsonWithDeadline(`${API_BASE}/health`, {}, 3500);
    applyBackendHealthState(health);
  } catch {
    el.healthPill.textContent = "Backend Offline";
    el.healthPill.classList.remove("pill-online");
  }
}

async function loadMasterResumeProfile(autoExpand = false) {
  if (isBrowserMode()) {
    const resume = await getLocalMasterResume();
    renderProfileInfo(summarizeMasterResume(resume), autoExpand);
    return;
  }
  try {
    const profile = await fetchJsonWithDeadline(`${API_BASE}/master-resume`, {}, 5000);
    renderProfileInfo(profile, autoExpand);
  } catch {
    el.profileSummaryLine.textContent = "Master Resume: Backend Offline";
    el.profileMeta.textContent =
      "Switch AI Engine to In-Browser AI (Standalone), or launch JobCopilot.app.";
  }
}

async function loadApplications() {
  let rows = [];
  if (isBrowserMode()) {
    const stored = await chrome.storage.local.get(STORAGE_KEY_HISTORY);
    const all = Array.isArray(stored[STORAGE_KEY_HISTORY]) ? stored[STORAGE_KEY_HISTORY] : [];
    rows = all.slice(0, MAX_LOCAL_APPLICATIONS);
    if (all.length > MAX_LOCAL_APPLICATIONS) {
      await chrome.storage.local.set({ [STORAGE_KEY_HISTORY]: rows });
    }
  } else {
    try {
      rows = await fetchJsonWithDeadline(`${API_BASE}/applications?limit=${MAX_LOCAL_APPLICATIONS}`, {}, 5000);
    } catch {
      const li = document.createElement("li");
      li.className = "muted-item";
      li.textContent = "Backend offline. Switch to In-Browser AI or launch JobCopilot.app.";
      el.historyList.replaceChildren(li);
      return;
    }
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    const li = document.createElement("li");
    li.className = "muted-item";
    li.textContent = "No applications logged yet.";
    el.historyList.replaceChildren(li);
    return;
  }

  const items = rows.map((row) => {
    const li = document.createElement("li");
    li.className = "history-item";
    const title = document.createElement("div");
    title.className = "history-title";
    title.textContent = `${row.company} - ${row.role}`;
    const meta = document.createElement("div");
    meta.className = "history-meta";
    const dateLabel = String(row.created_at || "").slice(0, 10);
    meta.textContent = `${dateLabel} | ATS ${row.ats_before} -> ${row.ats_after} | ${row.status}`;
    li.append(title, meta);
    return li;
  });
  el.historyList.replaceChildren(...items);
}

async function runInActiveTab(fnName) {
  await refreshActiveTabState();
  if (!activeTabState.id) {
    throw new Error("No active browser tab found.");
  }
  await chrome.scripting.executeScript({
    target: { tabId: activeTabState.id },
    files: ["content.js"],
  });
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: activeTabState.id },
    func: async (name) => {
      const fn = globalThis[name];
      if (typeof fn !== "function") return null;
      return await fn();
    },
    args: [fnName],
  });
  return result;
}

// --- Event Listeners ---
el.engineMode.addEventListener("change", async () => {
  await chrome.storage.local.set({ [STORAGE_KEY_ENGINE]: el.engineMode.value });
  setProgress("", 0, false);
  await Promise.all([checkHealth(), loadMasterResumeProfile(false), loadApplications()]);
  showStatus(
    isBrowserMode()
      ? "Switched to In-Browser AI (Standalone - zero Ollama or backend required)."
      : "Switched to Local FastAPI + Ollama companion backend."
  );
});

el.healthPill.addEventListener("click", async () => {
  el.healthPill.disabled = true;
  try {
    if (isBrowserMode()) {
      showStatus("Warming in-browser AI models (first download caches locally in Chrome)...");
      setProgress("Initializing local AI runtime...", 5, true);
      const res = await callAiWorker({ type: "WARMUP_MODELS" });
      setProgress("Models cached and ready.", 100, false);
      showStatus(`In-browser AI models ready (${formatModeBadge(res.backend)}).`);
      await checkHealth();
    } else {
      showStatus("Checking backend and starting Ollama / local model if needed...");
      const health = await fetchJsonWithDeadline(
        `${API_BASE}/ollama/ensure`,
        { method: "POST" },
        15000
      );
      applyBackendHealthState(health);
      if (health.ollama_reachable && health.model_installed) {
        showStatus(`Ollama is running with ${health.configured_model}.`);
      } else if (health.pull_in_progress) {
        showStatus(`Downloading ${health.configured_model} in the background...`);
      } else if (health.last_error) {
        showStatus(`Ollama status: ${health.last_error}`);
      } else {
        showStatus("Backend online; Ollama is warming up.");
      }
    }
  } catch (err) {
    showStatus(`AI engine warning: ${err.message}`);
    setProgress("", 0, false);
  } finally {
    el.healthPill.disabled = false;
  }
});

el.uploadResumeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = el.resumeFileInput.files?.[0];
  if (!file) {
    syncAria(el.resumeFileInput, true);
    el.resumeFileInput.focus();
    showStatus("Select your original resume file (PDF, DOCX, TXT, MD, or JSON).");
    return;
  }

  el.uploadResumeBtn.disabled = true;
  showStatus(`Parsing "${file.name}" into your master resume profile...`);
  try {
    let profile;
    let parserMode;
    let warnings = [];

    if (isBrowserMode()) {
      const parsed = await parseResumeFile(file);
      await chrome.storage.local.set({ [STORAGE_KEY_RESUME]: parsed.resume });
      profile = summarizeMasterResume(parsed.resume);
      parserMode = parsed.parser_mode;
      warnings = parsed.warnings || [];
    } else {
      const formData = new FormData();
      formData.append("file", file);
      const result = await fetchJsonWithDeadline(
        `${API_BASE}/upload-resume`,
        { method: "POST", body: formData },
        120000
      );
      profile = result.profile;
      parserMode = result.parser_mode;
      warnings = result.warnings || [];
    }

    renderProfileInfo(profile, false);
    el.profileDetails.open = false;
    el.uploadResumeForm.reset();
    syncAria(el.resumeFileInput);
    const warnSuffix = warnings.length > 0 ? ` Note: ${warnings.join(" ")}` : "";
    showStatus(
      `Master resume updated for ${profile.name} (${parserMode}, ${profile.experience_count} roles, ${profile.links.length} links preserved).${warnSuffix}`
    );
  } catch (err) {
    showStatus(`Resume upload failed: ${err.message}`);
  } finally {
    el.uploadResumeBtn.disabled = false;
  }
});

el.extractBtn.addEventListener("click", () => {
  const permPromise = requestOriginPermissionSync();
  (async () => {
    el.extractBtn.disabled = true;
    try {
      const granted = await permPromise;
      if (!granted) {
        showStatus("Site permission denied. Paste the job description manually below.");
        return;
      }
      await refreshActiveTabState();
      showStatus("Reading active job listing...");
      const data = await runInActiveTab("__jobCopilotExtract");
      if (!data) {
        showStatus("Could not extract content from this tab.");
        return;
      }
      el.jobTitle.value = data.title || "";
      el.companyName.value = data.company || "";
      el.applyType.value = data.apply_type || "Unknown";
      el.sourceSite.value = data.site || "-";
      el.recruiterEmail.value = data.recruiter_email || "";
      el.jdText.value = data.jd_text || "";
      currentListingUrl = data.url || "";
      [el.jobTitle, el.companyName, el.recruiterEmail, el.jdText].forEach((f) => syncAria(f));
      await persistFormState();
      showStatus(
        `Extracted from ${data.site}. Apply type: ${data.apply_type}${data.recruiter_email ? ` | Email: ${data.recruiter_email}` : ""}.`
      );
    } catch (err) {
      showStatus(`Extraction failed: ${err.message}`);
    } finally {
      el.extractBtn.disabled = false;
    }
  })();
});

el.highlightBtn.addEventListener("click", () => {
  const permPromise = requestOriginPermissionSync();
  (async () => {
    el.highlightBtn.disabled = true;
    try {
      const granted = await permPromise;
      if (!granted) {
        showStatus("Site permission denied. Cannot highlight the Apply button on this page.");
        return;
      }
      const res = await runInActiveTab("__jobCopilotHighlightApply");
      showStatus(res?.message || "Could not inspect Apply button on this tab.");
    } catch (err) {
      showStatus(`Highlight failed: ${err.message}`);
    } finally {
      el.highlightBtn.disabled = false;
    }
  })();
});

el.tailorForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!el.tailorForm.checkValidity()) {
    const firstInvalid = el.tailorForm.querySelector(":invalid");
    if (firstInvalid) firstInvalid.focus();
    showStatus("Fix the highlighted fields before tailoring.");
    return;
  }

  el.tailorBtn.disabled = true;
  const title = el.jobTitle.value.trim();
  const company = el.companyName.value.trim();
  const jdText = el.jdText.value.trim();
  const recruiterEmail = el.recruiterEmail.value.trim();
  const applyType = el.applyType.value.trim() || "Unknown";
  const listingUrl = currentListingUrl || activeTabState.url || "";

  showStatus("Scoring JD and generating verified 2-page resume + 1-page cover letter...");
  try {
    await persistFormState();
    if (isBrowserMode()) {
      const masterResume = await getLocalMasterResume();
      const workerResp = await callAiWorker({
        type: "TAILOR_AND_SCORE",
        masterResume,
        jdText,
        title,
        company,
        url: listingUrl,
      });
      setProgress("", 0, false);

      const aiData = workerResp.data;
      const jdKeywords = [
        ...(aiData.matched_keywords || []),
        ...(aiData.missing_keywords || []),
      ];
      const [resumeOut, clOut] = await Promise.all([
        buildResumePdfBytes(aiData.tailored_resume, company, title, 2, {
          jdKeywords,
          jdText,
        }),
        buildCoverLetterPdfBytes(aiData.tailored_resume, company, title, aiData.cover_letter_text, 1),
      ]);

      revokeObjectUrls();
      const resumeBlob = new Blob([resumeOut.bytes], { type: "application/pdf" });
      const clBlob = new Blob([clOut.bytes], { type: "application/pdf" });
      const resumeUrl = URL.createObjectURL(resumeBlob);
      const clUrl = URL.createObjectURL(clBlob);
      activeObjectUrls = [resumeUrl, clUrl];
      lastStandaloneBlobs = {
        resumeBlob,
        resumeFilename: resumeOut.filename,
        clBlob,
        clFilename: clOut.filename,
      };

      const appId = Date.now();
      const resultPayload = {
        application_id: appId,
        company,
        title,
        tailoring_mode: aiData.tailoring_mode,
        warnings: aiData.warnings,
        ats_before: aiData.ats_before,
        ats_after: aiData.ats_after,
        matched_keywords: aiData.matched_keywords,
        missing_keywords: aiData.missing_keywords,
        newly_matched_keywords: aiData.newly_matched_keywords,
        tailored_summary: aiData.tailored_resume.summary || "",
        cover_letter_text: aiData.cover_letter_text,
        resume_pdf_filename: resumeOut.filename,
        cover_letter_pdf_filename: clOut.filename,
        resume_verification: resumeOut.verification,
        cover_letter_verification: clOut.verification,
        standalone: true,
      };

      await appendLocalApplication({
        id: appId,
        company,
        role: title,
        url: listingUrl,
        recruiter_email: recruiterEmail,
        apply_type: applyType,
        created_at: new Date().toISOString(),
        ats_before: aiData.ats_before.total,
        ats_after: aiData.ats_after.total,
        status: "tailored",
      });

      renderTailorResult(resultPayload, { resumeUrl, clUrl });
      await chrome.storage.local.set({ [STORAGE_KEY_RESULT]: resultPayload });
      await loadApplications();
      showStatus(
        `Done in-browser (${formatModeBadge(aiData.tailoring_mode)}). ATS ${aiData.ats_before.total.toFixed(1)} -> ${aiData.ats_after.total.toFixed(1)} (${resumeOut.verification.page_count}p resume, ${clOut.verification.page_count}p cover letter).`
      );
    } else {
      const data = await fetchJsonWithDeadline(
        `${API_BASE}/analyze-and-tailor`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jd_text: jdText,
            title,
            company,
            url: listingUrl,
            apply_type: applyType,
            recruiter_email: recruiterEmail,
          }),
        },
        180000
      );
      renderTailorResult(data);
      await chrome.storage.local.set({ [STORAGE_KEY_RESULT]: data });
      await loadApplications();
      showStatus(
        `Done. ATS ${data.ats_before.total.toFixed(1)} -> ${data.ats_after.total.toFixed(1)} (${data.resume_verification.page_count}p resume, ${data.cover_letter_verification.page_count}p cover letter).`
      );
    }
  } catch (err) {
    setProgress("", 0, false);
    showStatus(`Tailoring failed: ${err.message}`);
  } finally {
    el.tailorBtn.disabled = false;
  }
});

el.gmailDraftBtn.addEventListener("click", async () => {
  if (!lastTailorResult) {
    showStatus("Tailor the resume and cover letter first.");
    return;
  }
  el.gmailDraftBtn.disabled = true;
  try {
    const subject = `Application: ${el.jobTitle.value.trim()} - ${el.companyName.value.trim()}`;
    const recipient = el.recruiterEmail.value.trim();

    if (isBrowserMode() || lastTailorResult.standalone) {
      const draft = openGmailDraftWithDownloads({
        recipientEmail: recipient,
        subject,
        coverLetterBody: lastTailorResult.cover_letter_text,
        resumeBlob: lastStandaloneBlobs.resumeBlob,
        resumeFilename: lastStandaloneBlobs.resumeFilename || lastTailorResult.resume_pdf_filename,
        coverLetterBlob: lastStandaloneBlobs.clBlob,
        coverLetterFilename:
          lastStandaloneBlobs.clFilename || lastTailorResult.cover_letter_pdf_filename,
      });
      await updateLocalApplicationStatus(lastTailorResult.application_id, "gmail_compose_opened");
      el.draftUrlLink.href = draft.draft_url;
      el.draftResult.hidden = false;
      await loadApplications();
      showStatus(
        "Downloaded both PDFs and opened pre-filled Gmail Compose. Attach the two PDFs and review before sending."
      );
    } else {
      showStatus("Creating Gmail Draft via local OAuth backend...");
      try {
        const draft = await fetchJsonWithDeadline(
          `${API_BASE}/create-gmail-draft`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              recipient_email: recipient,
              subject,
              cover_letter_body: lastTailorResult.cover_letter_text,
              resume_pdf_filename: lastTailorResult.resume_pdf_filename,
              cover_letter_pdf_filename: lastTailorResult.cover_letter_pdf_filename,
              application_id: lastTailorResult.application_id,
            }),
          },
          90000
        );
        el.draftUrlLink.href = draft.draft_url;
        el.draftResult.hidden = false;
        await loadApplications();
        showStatus(`Gmail Draft created (${draft.draft_id || "ready"}). Review and send from Gmail Drafts.`);
      } catch (apiErr) {
        if (!/credentials\.json|OAuth2/i.test(String(apiErr?.message || ""))) {
          throw apiErr;
        }
        // Fallback cleanly when Google Cloud OAuth credentials.json is not configured:
        // download both backend-generated PDFs and open a pre-filled Gmail Compose tab.
        const [rResp, cResp] = await Promise.all([
          lastTailorResult.resume_pdf_url ? fetch(lastTailorResult.resume_pdf_url) : null,
          lastTailorResult.cover_letter_pdf_url ? fetch(lastTailorResult.cover_letter_pdf_url) : null,
        ]);
        const resumeBlob = rResp?.ok ? await rResp.blob() : null;
        const clBlob = cResp?.ok ? await cResp.blob() : null;
        const draft = openGmailDraftWithDownloads({
          recipientEmail: recipient,
          subject,
          coverLetterBody: lastTailorResult.cover_letter_text,
          resumeBlob,
          resumeFilename: lastTailorResult.resume_pdf_filename,
          coverLetterBlob: clBlob,
          coverLetterFilename: lastTailorResult.cover_letter_pdf_filename,
        });
        el.draftUrlLink.href = draft.draft_url;
        el.draftResult.hidden = false;
        showStatus(
          "Gmail OAuth credentials.json not configured — downloaded both PDFs and opened pre-filled Gmail Compose instead."
        );
      }
    }
  } catch (err) {
    showStatus(`Gmail Draft failed: ${err.message}`);
  } finally {
    el.gmailDraftBtn.disabled = false;
  }
});

el.refreshHistoryBtn.addEventListener("click", () => {
  void loadApplications();
});

[el.jobTitle, el.companyName, el.recruiterEmail, el.jdText].forEach((input) => {
  input.addEventListener("change", () => {
    void persistFormState();
  });
});

chrome.tabs.onActivated.addListener(() => {
  void refreshActiveTabState();
});
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.status === "complete") {
    void refreshActiveTabState();
  }
});

// --- Initialization ---
(async () => {
  const saved = await chrome.storage.local.get([
    STORAGE_KEY_ENGINE,
    STORAGE_KEY_FORM,
    STORAGE_KEY_RESULT,
  ]);
  el.engineMode.value = saved[STORAGE_KEY_ENGINE] === "backend" ? "backend" : "browser";

  const formState = saved[STORAGE_KEY_FORM];
  if (formState) {
    el.jobTitle.value = formState.title || "";
    el.companyName.value = formState.company || "";
    el.applyType.value = formState.apply_type || "Not extracted";
    el.sourceSite.value = formState.source_site || "-";
    el.recruiterEmail.value = formState.recruiter_email || "";
    el.jdText.value = formState.jd_text || "";
    currentListingUrl = formState.url || "";
  }
  if (saved[STORAGE_KEY_RESULT] && !saved[STORAGE_KEY_RESULT].standalone) {
    renderTailorResult(saved[STORAGE_KEY_RESULT]);
  }
  await Promise.all([
    refreshActiveTabState(),
    checkHealth(),
    loadMasterResumeProfile(true),
    loadApplications(),
  ]);
})();

// Dedicated module Web Worker running Transformers.js (ONNX Runtime Web) fully in-browser.
// Uses WebGPU (with shader-f16 check for q4f16) and gracefully falls back to single-threaded WASM.

import { env, pipeline } from "./vendor/transformers.js";
import {
  buildDeterministicCoverLetter,
  buildDeterministicSummary,
  chunkText,
  computeKeywordCoverage,
  detectCandidateCountry,
  detectTargetCountry,
  enforceResumeIntegrity,
  extractKeywords,
  lexicalSimilarityScore,
  reorderBulletsForJd,
  reorderSkillsForJd,
  resumeToPlainText,
} from "./standalone/skills_lexicon.js";

const EMBED_MODEL = "Xenova/all-MiniLM-L6-v2";
const LLM_MODEL = "HuggingFaceTB/SmolLM2-135M-Instruct";

const BENIGN_WARN_PATTERNS = [
  "Unable to determine content-length",
  "Unknown tokenizer class",
  "[W:onnxruntime",
  "onnxruntime:",
  "An error occurred while opening the browser cache",
  "Unable to add response to browser cache",
];

// Filter benign internal library warnings so Chrome's chrome://extensions Errors view stays clean.
const originalConsoleWarn = console.warn.bind(console);
console.warn = (...args) => {
  const combined = args
    .map((a) => (typeof a === "string" ? a : a?.message || String(a)))
    .join(" ");
  if (BENIGN_WARN_PATTERNS.some((pat) => combined.includes(pat))) {
    return;
  }
  originalConsoleWarn(...args);
};

function createIndexedDbModelCache() {
  const DB_NAME = "jobcopilot-onnx-cache";
  const STORE_NAME = "files";
  let dbPromise = null;

  const openDb = () => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          dbPromise = null;
          reject(req.error);
        };
      } catch (err) {
        dbPromise = null;
        reject(err);
      }
    });
    return dbPromise;
  };

  const toKey = (request) =>
    typeof request === "string" ? request : String(request?.url || request);

  return {
    async match(request) {
      try {
        const db = await openDb();
        const key = toKey(request);
        const record = await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readonly");
          const req = tx.objectStore(STORE_NAME).get(key);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        if (!record?.body) return undefined;
        const body =
          record.body instanceof Uint8Array
            ? record.body
            : new Uint8Array(record.body);
        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": record.contentType || "application/octet-stream",
            "Content-Length": String(body.byteLength),
          },
        });
      } catch {
        return undefined;
      }
    },
    async put(request, response) {
      try {
        const key = toKey(request);
        const bytes = new Uint8Array(await response.clone().arrayBuffer());
        const contentType =
          response.headers?.get("Content-Type") || "application/octet-stream";
        const db = await openDb();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).put(
            { body: bytes, contentType, updatedAt: Date.now() },
            key
          );
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } catch {
        // Swallow quota/IDB errors so inference still proceeds.
      }
    },
  };
}

env.allowLocalModels = false;
env.useBrowserCache = false;
if (typeof indexedDB !== "undefined") {
  env.useCustomCache = true;
  env.customCache = createIndexedDbModelCache();
}
const vendorBase = new URL("./vendor/", self.location.href).href;
if (env.backends?.onnx) {
  env.backends.onnx.logLevel = "error";
}
if (env.backends?.onnx?.wasm) {
  env.backends.onnx.wasm.wasmPaths = vendorBase;
  // Single-threaded WASM avoids requiring COOP/COEP SharedArrayBuffer headers inside MV3 extensions.
  env.backends.onnx.wasm.numThreads = 1;
}

let embedderPromise = null;
let llmPromise = null;
let llmBackendUsed = "wasm";
let taskQueue = Promise.resolve();

const MIN_WEBGPU_BUFFER_BYTES = 128 * 1024 * 1024;

async function detectGpuCapabilities() {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) {
    return { hasWebGpu: false, supportsF16: false };
  }
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { hasWebGpu: false, supportsF16: false };
    const limits = adapter.limits;
    const hasRequiredLimits =
      !limits ||
      (limits.maxBufferSize >= MIN_WEBGPU_BUFFER_BYTES &&
        limits.maxStorageBufferBindingSize >= MIN_WEBGPU_BUFFER_BYTES);
    if (!hasRequiredLimits) {
      return { hasWebGpu: false, supportsF16: false };
    }
    return { hasWebGpu: true, supportsF16: adapter.features.has("shader-f16") };
  } catch {
    return { hasWebGpu: false, supportsF16: false };
  }
}

function makeProgressCallback(stageLabel) {
  return (evt) => {
    if (!evt) return;
    if (evt.status === "progress" && typeof evt.progress === "number") {
      self.postMessage({
        type: "PROGRESS",
        stage: stageLabel,
        file: evt.file || "",
        progress: Math.round(evt.progress),
      });
    } else if (evt.status === "initiate") {
      self.postMessage({
        type: "PROGRESS",
        stage: stageLabel,
        file: evt.file || "",
        progress: 0,
      });
    }
  };
}

async function getEmbedder() {
  embedderPromise ??= pipeline("feature-extraction", EMBED_MODEL, {
    device: "wasm",
    dtype: "q8",
    progress_callback: makeProgressCallback("ATS Embeddings (MiniLM)"),
  }).catch((err) => {
    embedderPromise = null;
    throw err;
  });
  return await embedderPromise;
}

async function getLlmPipeline() {
  if (llmPromise) return await llmPromise;
  llmPromise = (async () => {
    const { hasWebGpu, supportsF16 } = await detectGpuCapabilities();
    if (hasWebGpu) {
      try {
        const pipe = await pipeline("text-generation", LLM_MODEL, {
          device: "webgpu",
          dtype: supportsF16 ? "q4f16" : "q4",
          progress_callback: makeProgressCallback("Local LLM (WebGPU)"),
        });
        llmBackendUsed = supportsF16 ? "browser_webgpu_f16" : "browser_webgpu";
        return pipe;
      } catch (err) {
        self.postMessage({
          type: "STATUS",
          message: `WebGPU unavailable (${err.message}); falling back to WASM.`,
        });
      }
    }
    const pipe = await pipeline("text-generation", LLM_MODEL, {
      device: "wasm",
      dtype: "q4",
      progress_callback: makeProgressCallback("Local LLM (WASM)"),
    });
    llmBackendUsed = "browser_wasm";
    return pipe;
  })().catch((err) => {
    llmPromise = null;
    throw err;
  });
  return await llmPromise;
}

function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

function meanNormalize(vectors) {
  const dim = vectors[0].length;
  const out = new Float32Array(dim);
  for (const v of vectors) {
    for (let i = 0; i < dim; i += 1) out[i] += v[i];
  }
  let norm = 0;
  for (let i = 0; i < dim; i += 1) {
    out[i] /= vectors.length;
    norm += out[i] * out[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i += 1) out[i] /= norm;
  return out;
}

async function computeSemanticScore(resumeText, jdText) {
  try {
    const embedder = await getEmbedder();
    const rChunks = chunkText(resumeText, 160, 30);
    const jChunks = chunkText(jdText, 160, 30);

    const encodeList = async (chunks) => {
      const vecs = [];
      for (const ch of chunks) {
        const res = await embedder(ch, { pooling: "mean", normalize: true });
        vecs.push(Array.from(res.data));
      }
      return vecs;
    };

    const [rVecs, jVecs] = await Promise.all([encodeList(rChunks), encodeList(jChunks)]);
    const rMean = meanNormalize(rVecs);
    const jMean = meanNormalize(jVecs);
    const docSim = dot(rMean, jMean);

    let topSum = 0;
    for (const jv of jVecs) {
      let best = -1;
      for (const rv of rVecs) {
        const s = dot(jv, rv);
        if (s > best) best = s;
      }
      topSum += best;
    }
    const topChunkSim = topSum / jVecs.length;
    const blended = 0.7 * docSim + 0.3 * topChunkSim;
    const scaled = ((blended - 0.15) / 0.7) * 100;
    return Math.round(Math.max(0, Math.min(100, scaled)) * 10) / 10;
  } catch {
    return lexicalSimilarityScore(resumeText, jdText);
  }
}

function extractJsonObject(raw) {
  let text = String(raw || "").trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  }
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return {};
  try {
    const obj = JSON.parse(match[0]);
    return obj && typeof obj === "object" ? obj : {};
  } catch {
    return {};
  }
}

async function runLlmTailor(masterResume, jdText, title, company, matchedKeywords, url = "") {
  let pipe = await getLlmPipeline();
  const candidateCountry = detectCandidateCountry(masterResume);
  const targetCountry = detectTargetCountry(jdText, title, company, url);
  const sponsorshipNote =
    candidateCountry &&
    targetCountry &&
    candidateCountry.toLowerCase().replace(/^the\s+/, "") !==
      targetCountry.toLowerCase().replace(/^the\s+/, "")
      ? ` In the cover letter, clearly mention that the candidate is currently based in ${candidateCountry} and needs visa sponsorship to relocate to ${targetCountry} upon receiving an offer.`
      : "";
  const messages = [
    {
      role: "system",
      content: `You are a concise engineering resume editor. Rewrite ONLY the summary and write a factual 3-paragraph cover letter (do not include a Dear salutation). Never invent numbers, employers, or degrees. No em-dashes or cliches.${sponsorshipNote} Reply strictly in JSON: {"summary":"...","cover_letter":"..."}`,
    },
    {
      role: "user",
      content: `Role: ${title}\nCompany: ${company}\nMatched skills: ${matchedKeywords.slice(0, 15).join(", ")}\nCandidate summary: ${masterResume.summary || ""}\nTop experience: ${(masterResume.experience?.[0]?.bullets || []).slice(0, 3).join(" ")}\nJD snippet: ${jdText.slice(0, 1200)}`,
    },
  ];

  let out;
  try {
    out = await pipe(messages, {
      max_new_tokens: 380,
      temperature: 0.2,
      do_sample: false,
    });
  } catch (err) {
    if (llmBackendUsed.startsWith("browser_webgpu")) {
      // Recreate with WASM fallback if WebGPU runtime inference fails.
      llmPromise = null;
      pipe = await pipeline("text-generation", LLM_MODEL, {
        device: "wasm",
        dtype: "q4",
        progress_callback: makeProgressCallback("Local LLM (WASM Fallback)"),
      });
      llmPromise = Promise.resolve(pipe);
      llmBackendUsed = "browser_wasm";
      out = await pipe(messages, {
        max_new_tokens: 380,
        temperature: 0.2,
        do_sample: false,
      });
    } else {
      throw err;
    }
  }

  const generated = out?.[0]?.generated_text;
  const content = Array.isArray(generated)
    ? String(generated.at(-1)?.content || "")
    : String(generated || "");
  return extractJsonObject(content);
}

async function handleTailorAndScore({ id, masterResume, jdText, title, company, url = "" }) {
  const jdKeywords = extractKeywords(jdText);
  const candidateCountry = detectCandidateCountry(masterResume);
  const targetCountry = detectTargetCountry(jdText, title, company, url);
  const beforeText = resumeToPlainText(masterResume);
  const kwBefore = computeKeywordCoverage(beforeText, jdKeywords);
  const semBefore = await computeSemanticScore(beforeText, jdText);
  const totalBefore =
    Math.round(Math.max(0, Math.min(100, 0.45 * semBefore + 0.55 * kwBefore.keyword_coverage)) * 10) /
    10;

  const warnings = [];
  let tailoredResume;
  let coverLetterText;
  let tailoringMode = "deterministic_fallback";

  try {
    const llmPayload = await runLlmTailor(
      masterResume,
      jdText,
      title,
      company,
      kwBefore.matched,
      url
    );
    const enforced = enforceResumeIntegrity(
      masterResume,
      llmPayload,
      jdKeywords,
      jdText,
      title,
      company,
      kwBefore.matched,
      url
    );
    tailoredResume = enforced.tailoredResume;
    coverLetterText = enforced.coverLetterText;
    warnings.push(...enforced.warnings);
    tailoringMode = llmBackendUsed;
  } catch (err) {
    warnings.push(
      `In-browser LLM unavailable (${err.message}). Applied deterministic keyword alignment and factual cover letter template.`
    );
    tailoredResume = structuredClone(masterResume);
    tailoredResume.summary = buildDeterministicSummary(masterResume, title, kwBefore.matched);
    tailoredResume.skills = reorderSkillsForJd(tailoredResume.skills || [], kwBefore.matched);
    for (const role of tailoredResume.experience || []) {
      role.bullets = reorderBulletsForJd(role.bullets || [], jdKeywords, jdText);
    }
    coverLetterText = buildDeterministicCoverLetter(
      masterResume,
      company,
      title,
      kwBefore.matched,
      candidateCountry,
      targetCountry
    );
  }

  const afterText = resumeToPlainText(tailoredResume);
  const kwAfter = computeKeywordCoverage(afterText, jdKeywords);
  const semAfter = await computeSemanticScore(afterText, jdText);
  const totalAfter =
    Math.round(Math.max(0, Math.min(100, 0.45 * semAfter + 0.55 * kwAfter.keyword_coverage)) * 10) /
    10;
  const newlyMatched = kwAfter.matched.filter((k) => !kwBefore.matched.includes(k));

  self.postMessage({
    type: "RESULT",
    id,
    data: {
      tailored_resume: tailoredResume,
      cover_letter_text: coverLetterText,
      tailoring_mode: tailoringMode,
      warnings,
      ats_before: {
        total: totalBefore,
        semantic: semBefore,
        keyword_coverage: kwBefore.keyword_coverage,
      },
      ats_after: {
        total: totalAfter,
        semantic: semAfter,
        keyword_coverage: kwAfter.keyword_coverage,
      },
      matched_keywords: kwAfter.matched,
      missing_keywords: kwAfter.missing,
      newly_matched_keywords: newlyMatched,
    },
  });
}

self.addEventListener("message", ({ data }) => {
  if (!data?.type) return;

  if (data.type === "CHECK_CAPABILITIES") {
    taskQueue = taskQueue.then(async () => {
      const caps = await detectGpuCapabilities();
      self.postMessage({ type: "CAPABILITIES", id: data.id, ...caps });
    });
    return;
  }

  if (data.type === "TAILOR_AND_SCORE") {
    taskQueue = taskQueue.then(async () => {
      try {
        await handleTailorAndScore(data);
      } catch (err) {
        self.postMessage({ type: "ERROR", id: data.id, message: err.message });
      }
    });
    return;
  }

  if (data.type === "WARMUP_MODELS") {
    taskQueue = taskQueue.then(async () => {
      try {
        await getEmbedder();
        await getLlmPipeline();
        self.postMessage({
          type: "WARMUP_DONE",
          id: data.id,
          backend: llmBackendUsed,
        });
      } catch (err) {
        self.postMessage({ type: "ERROR", id: data.id, message: err.message });
      }
    });
  }
});

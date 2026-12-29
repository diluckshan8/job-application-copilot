import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const vendorDir = path.join(rootDir, "extension", "vendor");
const shimPath = path.join(__dirname, "empty_shim.mjs");

const MAX_FILE_BYTES = 45 * 1024 * 1024; // Keep every vendored file comfortably under GitHub's 100 MB cap.

const PATCHED_READ_RESPONSE = `async function readResponse(response, progress_callback) {
    /* patched-iterative-readResponse */
    const contentEncoding = response.headers.get('Content-Encoding');
    const contentLength = !contentEncoding ? response.headers.get('Content-Length') : null;
    const total = contentLength ? parseInt(contentLength, 10) || 0 : 0;
    if (!response.body) {
        const buf = new Uint8Array(await response.arrayBuffer());
        if (typeof progress_callback === 'function') {
            progress_callback({ progress: 100, loaded: buf.byteLength, total: buf.byteLength });
        }
        return buf;
    }
    const reader = response.body.getReader();
    if (total > 0) {
        let buffer = new Uint8Array(total);
        let loaded = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const newLoaded = loaded + value.byteLength;
            if (newLoaded > buffer.byteLength) {
                const grown = new Uint8Array(Math.max(newLoaded, buffer.byteLength * 2));
                grown.set(buffer.subarray(0, loaded));
                buffer = grown;
            }
            buffer.set(value, loaded);
            loaded = newLoaded;
            if (typeof progress_callback === 'function') {
                progress_callback({ progress: Math.min(100, (loaded / total) * 100), loaded, total });
            }
        }
        return loaded === buffer.byteLength ? buffer : buffer.subarray(0, loaded);
    }
    const chunks = [];
    let loaded = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        if (typeof progress_callback === 'function') {
            progress_callback({ progress: 0, loaded, total: loaded });
        }
    }
    const out = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    if (typeof progress_callback === 'function') {
        progress_callback({ progress: 100, loaded, total: loaded });
    }
    return out;
}`;

function sanitizeVendorJsForMv3Csp(filename, code) {
  let out = code;
  // Replace globalThis polyfill calls to Function("return this")().
  out = out.replace(/\bFunction\(["']return this["']\)\(\)/g, "globalThis");

  if (filename === "jszip.js") {
    out = out.replace(
      /\bnew\s+Function\(""\+([A-Za-z_$][\w$]*)\)/g,
      '(()=>{throw new Error("String timer callbacks disabled under MV3 CSP")})'
    );
  }

  if (filename === "pdf.mjs" || filename === "pdf.worker.mjs") {
    out = out.replace(
      /function isEvalSupported\(\)\{try\{new Function\(""\);return!0\}catch\{return!1\}\}/g,
      "function isEvalSupported(){return!1}"
    );
    out = out.replace(
      /return\s+new\s+Function\("src","srcOffset","dest","destOffset",[A-Za-z_$][\w$]*\)/g,
      "return null"
    );
  }

  if (filename === "fontkit.js") {
    out = out.replace(
      /Function\("binder","return function \("\+a\.join\(","\)\+"\)\{ return binder\.apply\(this,arguments\); \}"\)\(i\)/g,
      "(function(){return i.apply(this,arguments)})"
    );
  }

  return out;
}

fs.rmSync(vendorDir, { recursive: true, force: true });
fs.mkdirSync(vendorDir, { recursive: true });

async function buildBundle(label, stdinContents, outfile, extraOptions = {}) {
  await esbuild.build({
    stdin: {
      contents: stdinContents,
      resolveDir: rootDir,
      loader: "js",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["chrome120"],
    minify: true,
    sourcemap: false,
    outfile,
    logLevel: "warning",
    ...extraOptions,
  });
  console.log(`Built ${label} -> ${path.relative(rootDir, outfile)}`);
}

// Use the official pure-browser unminified ESM build of @huggingface/transformers so stack traces
// stay readable (no 176 KB single-line dump) and patch readResponse to be iterative & warning-free.
const transformersWebSrc = path.join(
  rootDir,
  "node_modules",
  "@huggingface",
  "transformers",
  "dist",
  "transformers.web.js"
);
if (!fs.existsSync(transformersWebSrc)) {
  throw new Error(`Missing transformers.web.js: ${transformersWebSrc}`);
}
let transformersCode = fs.readFileSync(transformersWebSrc, "utf8");
transformersCode = transformersCode.replace(
  /async function readResponse\(response,\s*progress_callback\)\s*\{[\s\S]*?return buffer;\s*\}/,
  PATCHED_READ_RESPONSE
);
if (!transformersCode.includes("/* patched-iterative-readResponse */")) {
  throw new Error("Failed to patch readResponse in transformers.web.js");
}
const transformersOut = path.join(vendorDir, "transformers.js");
fs.writeFileSync(transformersOut, sanitizeVendorJsForMv3Csp("transformers.js", transformersCode));
console.log(`Patched & copied transformers.web.js -> ${path.relative(rootDir, transformersOut)}`);

await buildBundle(
  "pdf-lib",
  "export * from 'pdf-lib';",
  path.join(vendorDir, "pdf-lib.js")
);

const jszipOut = path.join(vendorDir, "jszip.js");
await buildBundle(
  "jszip",
  "import JSZip from 'jszip'; export default JSZip;",
  jszipOut
);
fs.writeFileSync(jszipOut, sanitizeVendorJsForMv3Csp("jszip.js", fs.readFileSync(jszipOut, "utf8")));

// Copy & sanitize @pdf-lib/fontkit so pdf-lib can embed genuine EB Garamond in-browser.
const fontkitSrc = path.join(rootDir, "node_modules", "@pdf-lib", "fontkit", "dist", "fontkit.es.min.js");
if (fs.existsSync(fontkitSrc)) {
  const fontkitOut = path.join(vendorDir, "fontkit.js");
  fs.writeFileSync(fontkitOut, sanitizeVendorJsForMv3Csp("fontkit.js", fs.readFileSync(fontkitSrc, "utf8")));
  console.log("Copied & sanitized fontkit.es.min.js -> extension/vendor/fontkit.js");
}

// Copy EB Garamond TTFs into extension/vendor/fonts/ so standalone mode matches Garamond CVs.
const srcFontsDir = path.join(rootDir, "backend", "templates", "fonts");
if (fs.existsSync(srcFontsDir)) {
  const dstFontsDir = path.join(vendorDir, "fonts");
  fs.mkdirSync(dstFontsDir, { recursive: true });
  for (const f of fs.readdirSync(srcFontsDir)) {
    if (f.endsWith(".ttf") || f === "OFL.txt") {
      fs.copyFileSync(path.join(srcFontsDir, f), path.join(dstFontsDir, f));
    }
  }
  console.log("Copied EB Garamond fonts -> extension/vendor/fonts/");
}

// Copy pdfjs-dist ESM runtime + worker.
const pdfjsBuildDir = path.join(rootDir, "node_modules", "pdfjs-dist", "build");
for (const [srcName, dstName] of [
  ["pdf.min.mjs", "pdf.mjs"],
  ["pdf.worker.min.mjs", "pdf.worker.mjs"],
]) {
  const src = path.join(pdfjsBuildDir, srcName);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing pdfjs-dist asset: ${src}`);
  }
  const dst = path.join(vendorDir, dstName);
  const sanitized = sanitizeVendorJsForMv3Csp(dstName, fs.readFileSync(src, "utf8"));
  fs.writeFileSync(dst, sanitized);
  console.log(`Copied & sanitized ${srcName} -> extension/vendor/${dstName}`);
}

// Copy minimal required ONNX Runtime Web WASM/MJS files for Transformers.js (single-threaded + JSEP WebGPU).
const candidateOrtDirs = [
  path.join(rootDir, "node_modules", "onnxruntime-web", "dist"),
  path.join(rootDir, "node_modules", "@huggingface", "transformers", "dist"),
];
const ortDir = candidateOrtDirs.find((dir) => fs.existsSync(dir));
if (!ortDir) {
  throw new Error("Could not locate onnxruntime-web or @huggingface/transformers dist directory.");
}

const wantedOrtFiles = [
  "ort-wasm-simd-threaded.jsep.wasm",
  "ort-wasm-simd-threaded.jsep.mjs",
  "ort-wasm-simd-threaded.wasm",
  "ort-wasm-simd-threaded.mjs",
];

let copiedOrtCount = 0;
let totalOrtBytes = 0;
for (const name of wantedOrtFiles) {
  const src = path.join(ortDir, name);
  if (!fs.existsSync(src)) continue;
  const stat = fs.statSync(src);
  // Skip adding secondary non-JSEP wasm if total vendor dir would exceed 55 MB.
  if (
    name === "ort-wasm-simd-threaded.wasm" &&
    totalOrtBytes + stat.size > 55 * 1024 * 1024
  ) {
    console.log(`Skipping optional ${name} (${(stat.size / 1024 / 1024).toFixed(2)} MB) to stay compact.`);
    continue;
  }
  if (stat.size > MAX_FILE_BYTES) {
    console.log(`WARNING: Skipping oversized ${name} (${(stat.size / 1024 / 1024).toFixed(2)} MB > 45 MB limit).`);
    continue;
  }
  const dst = path.join(vendorDir, name);
  if (name.endsWith(".mjs") || name.endsWith(".js")) {
    const sanitized = sanitizeVendorJsForMv3Csp(name, fs.readFileSync(src, "utf8"));
    fs.writeFileSync(dst, sanitized);
  } else {
    fs.copyFileSync(src, dst);
  }
  totalOrtBytes += stat.size;
  copiedOrtCount += 1;
  console.log(`Copied ${name} -> extension/vendor/${name}`);
}

if (copiedOrtCount === 0) {
  throw new Error(`No ONNX runtime WASM files were copied from ${ortDir}.`);
}

// Verify MV3 CSP cleanliness (zero eval / Function calls across all vendored JS/MJS files).
for (const entry of fs.readdirSync(vendorDir).sort()) {
  if (!entry.endsWith(".js") && !entry.endsWith(".mjs")) continue;
  const content = fs.readFileSync(path.join(vendorDir, entry), "utf8");
  if (/\beval\s*\(/.test(content)) {
    throw new Error(`MV3 CSP check failed: found eval( in extension/vendor/${entry}`);
  }
  if (/(?:new\s+)?\bFunction\s*\(/.test(content)) {
    throw new Error(`MV3 CSP check failed: found Function( in extension/vendor/${entry}`);
  }
}
console.log("MV3 CSP scan PASSED (zero eval / Function calls in extension/vendor/*.{js,mjs}).");

// Report final vendor sizes and verify every file < 45 MB.
console.log("\n=== Vendored Extension Assets ===");
let totalBytes = 0;
function walkVendor(dir, relPrefix = "") {
  for (const entry of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, entry);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      walkVendor(full, `${relPrefix}${entry}/`);
      continue;
    }
    const size = stat.size;
    totalBytes += size;
    const mb = (size / (1024 * 1024)).toFixed(2);
    console.log(`  ${(relPrefix + entry).padEnd(40)} ${mb.padStart(6)} MB`);
    if (size > MAX_FILE_BYTES) {
      throw new Error(`File ${relPrefix}${entry} exceeds 45 MB limit (${mb} MB).`);
    }
  }
}
walkVendor(vendorDir);
console.log(`Total extension/vendor size: ${(totalBytes / (1024 * 1024)).toFixed(2)} MB`);

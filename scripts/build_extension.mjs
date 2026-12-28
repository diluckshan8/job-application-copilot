import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const vendorDir = path.join(rootDir, "extension", "vendor");
const shimPath = path.join(__dirname, "empty_shim.mjs");

const MAX_FILE_BYTES = 45 * 1024 * 1024; // Keep every vendored file comfortably under GitHub's 100 MB cap.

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

await buildBundle(
  "transformers.js",
  "export * from '@huggingface/transformers';",
  path.join(vendorDir, "transformers.js"),
  {
    alias: {
      sharp: shimPath,
      "onnxruntime-node": shimPath,
      fs: shimPath,
      path: shimPath,
      url: shimPath,
    },
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  }
);

await buildBundle(
  "pdf-lib",
  "export * from 'pdf-lib';",
  path.join(vendorDir, "pdf-lib.js")
);

await buildBundle(
  "jszip",
  "import JSZip from 'jszip'; export default JSZip;",
  path.join(vendorDir, "jszip.js")
);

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
  fs.copyFileSync(src, path.join(vendorDir, dstName));
  console.log(`Copied ${srcName} -> extension/vendor/${dstName}`);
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
  fs.copyFileSync(src, path.join(vendorDir, name));
  totalOrtBytes += stat.size;
  copiedOrtCount += 1;
  console.log(`Copied ${name} -> extension/vendor/${name}`);
}

if (copiedOrtCount === 0) {
  throw new Error(`No ONNX runtime WASM files were copied from ${ortDir}.`);
}

// Report final vendor sizes and verify every file < 45 MB.
console.log("\n=== Vendored Extension Assets ===");
let totalBytes = 0;
for (const entry of fs.readdirSync(vendorDir).sort()) {
  const full = path.join(vendorDir, entry);
  const size = fs.statSync(full).size;
  totalBytes += size;
  const mb = (size / (1024 * 1024)).toFixed(2);
  console.log(`  ${entry.padEnd(40)} ${mb.padStart(6)} MB`);
  if (size > MAX_FILE_BYTES) {
    throw new Error(`File ${entry} exceeds 45 MB limit (${mb} MB).`);
  }
}
console.log(`Total extension/vendor size: ${(totalBytes / (1024 * 1024)).toFixed(2)} MB`);

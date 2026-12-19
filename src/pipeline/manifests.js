/**
 * Deterministic deploy-manifest scanner.
 *
 * Repo code alone cannot say what is externally reachable — ports, ingress
 * and service exposure live in deployment manifests. This module scans the
 * repo file list for compose/Dockerfile/k8s manifests and extracts exposed
 * port candidates, purely by regex, so the LLM can mark surface items as
 * "confirmed" instead of "candidate".
 */

import { readSourceFile } from './repo-read.js';

const MANIFEST_RE = /(^|\/)(docker-compose[^/]*\.ya?ml|[^/]*dockerfile[^/]*|[^/]*\.k8s\.ya?ml|[^/]*kubernetes[^/]*\.ya?ml|deploy[^/]*\.ya?ml)$/i;

/** File paths in the repo that look like deploy manifests. */
export function findManifestFiles(files) {
  return files.filter((f) => MANIFEST_RE.test(f) && f.length <= 60);
}

function extractPorts(text) {
  const ports = new Set();
  // compose: "8080:80" or ports: - "3000:3000"
  for (const m of text.matchAll(/"?(\d{2,5})\s*:\s*\d{2,5}"?/g)) {
    const host = Number(m[1]);
    if (host >= 1 && host <= 65535) ports.add(host);
  }
  // Dockerfile EXPOSE 3000
  for (const m of text.matchAll(/^\s*EXPOSE\s+(.+)$/gim)) {
    for (const p of m[1].split(/\s+/)) {
      const n = Number(p.replace(/\/.*$/, ''));
      if (Number.isInteger(n) && n >= 1 && n <= 65535) ports.add(n);
    }
  }
  // k8s containerPort / nodePort
  for (const m of text.matchAll(/(?:containerPort|nodePort)\s*:\s*(\d+)/g)) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 65535) ports.add(n);
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * Scan manifest files in the repo. Bounded by maxManifests / maxBytes.
 * @returns {{files: string[], exposedPorts: number[]}}
 */
export async function scanDeployManifests(repo, opts = {}) {
  const maxManifests = opts.maxManifests ?? 20;
  const maxBytes = opts.maxBytes ?? 32_768;
  const manifests = findManifestFiles(repo.files).slice(0, maxManifests);
  const allPorts = new Set();
  for (const f of manifests) {
    const content = await readSourceFile(repo, f);
    if (content == null) continue;
    for (const p of extractPorts(content.slice(0, maxBytes))) allPorts.add(p);
  }
  return { files: manifests, exposedPorts: [...allPorts].sort((a, b) => a - b) };
}

/** Render for the prompt. */
export function formatDeployManifests(scan) {
  if (!scan.files.length) return '';
  const lines = [
    'DEPLOY MANIFESTS (pre-computed by the tool from compose/Dockerfile/k8s files in the repo — use these to CONFIRM exposure; absence of a manifest means exposure is a candidate only):',
    `Manifest files found: ${scan.files.join(', ')}`,
  ];
  lines.push(scan.exposedPorts.length ? `Ports exposed by manifests: ${scan.exposedPorts.join(', ')}` : 'No explicit ports found in manifests');
  return lines.join('\n');
}

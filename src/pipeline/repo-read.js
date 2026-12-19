/**
 * Repository source resolver. Accepts a local path, file:// URI, or a remote
 * git URI (https://, http://, git://, ssh://, git@host:…).
 *
 * Remote URIs are cloned ONCE into a persistent cache directory (default
 * ~/.cache/gitdiagram-serve/repos, configurable via GITDIAGRAM_SERVE_REPOS_CACHE_DIR — the
 * Docker image sets /repos, a named volume) and reused across requests.
 * On each request the cache entry is checked against upstream: if the remote
 * has new commits, it is updated (git fetch + reset to the remote tip);
 * otherwise the existing checkout is used as-is.
 *
 * Local paths are used in place — never cloned, never modified.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const exec = promisify(execFile);
const MAX_README_BYTES = 750_000;
const MAX_README_PROMPT_BYTES = Number(process.env.GITDIAGRAM_SERVE_MAX_README_PROMPT_BYTES || 8_192);
export { MAX_README_PROMPT_BYTES };

// Persistent clone cache. Defaults to a user-writable dir for `npm start`;
// the Docker image/compose explicitly set GITDIAGRAM_SERVE_REPOS_CACHE_DIR=/repos (named volume).
import os from 'node:os';
const CACHE_DIR = process.env.GITDIAGRAM_SERVE_REPOS_CACHE_DIR || path.join(os.homedir(), '.cache', 'gitdiagram-serve', 'repos');
// Optional token for private https remotes: injected as https://x-access-token:<token>@host/…
const GIT_TOKEN = process.env.GITDIAGRAM_SERVE_GIT_TOKEN || '';
// Max age of a cached clone before a fetch is attempted on request (0 = always check)
const FETCH_INTERVAL_MS = Number(process.env.GITDIAGRAM_SERVE_REPOS_FETCH_INTERVAL_MS || 60_000);

function isRemoteUri(input) {
  return /^(https?|git|ssh):\/\//i.test(input) || /^git@[^:]+:/i.test(input);
}

function cacheKeyFor(uri) {
  return crypto.createHash('sha256').update(uri).digest('hex').slice(0, 16);
}

function displayNameFor(uri) {
  const clean = uri.replace(/\.git$/, '').replace(/^git@([^:]+):/, '$1/');
  const parts = clean.split('/');
  return parts[parts.length - 1] || 'repo';
}

function withToken(uri) {
  if (!GIT_TOKEN) return uri;
  if (/^https:\/\//i.test(uri)) return uri.replace(/^https:\/\//i, `https://x-access-token:${GIT_TOKEN}@`);
  return uri;
}

async function git(dir, args, opts = {}) {
  const { stdout } = await exec('git', dir ? ['-C', dir, ...args] : args, {
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
  return stdout;
}

async function remoteTip(dir, remoteUrl) {
  // Resolve the remote's default branch HEAD without touching the worktree.
  try {
    const ref = (await git(null, ['ls-remote', remoteUrl, 'HEAD'])).split('\t')[0].trim();
    return ref || null;
  } catch {
    return null;
  }
}

/**
 * Resolve a repo reference to a local working copy.
 * @param {string} ref - local path, file:// URI, or remote git URI
 * @returns {Promise<{path: string, head: string, branch: string, files: string[], readme: string|null, source: 'local'|'cache-fresh'|'cache-updated'|'cache-current', remoteUri: string|null}>}
 */
export async function resolveRepository(ref) {
  if (!ref || typeof ref !== 'string') {
    throw Object.assign(new Error('repo (string) is required'), { status: 400 });
  }

  // file:// URI or bare local path → use in place
  let localPath = ref;
  if (/^file:\/\//i.test(ref)) {
    localPath = ref.replace(/^file:\/\//i, '');
  }
  if (!isRemoteUri(ref)) {
    return readLocalRepo(path.resolve(localPath), 'local', null);
  }

  // Remote URI → persistent cache
  await fs.mkdir(CACHE_DIR, { recursive: true });
  const key = cacheKeyFor(ref);
  const dir = path.join(CACHE_DIR, `${displayNameFor(ref)}-${key}`);
  const metaFile = path.join(dir, '.gitdiagram-meta.json');
  const remoteUrl = withToken(ref);

  let meta = null;
  try { meta = JSON.parse(await fs.readFile(metaFile, 'utf8')); } catch { /* no meta yet */ }

  if (!meta?.cloned) {
    // First request for this URI — shallow clone
    await fs.rm(dir, { recursive: true, force: true });
    try {
      await git(null, ['clone', '--depth', '1', remoteUrl, dir]);
    } catch (err) {
      await fs.rm(dir, { recursive: true, force: true });
      throw Object.assign(new Error(`git clone failed for ${ref}: ${err.message}`), { status: 400 });
    }
    await fs.writeFile(metaFile, JSON.stringify({ cloned: true, uri: ref, lastFetch: Date.now() }));
    return readLocalRepo(dir, 'cache-fresh', ref);
  }

  // Existing cache entry — check upstream for changes if fetch interval elapsed
  const source = 'cache-current';
  const stale = Date.now() - (meta.lastFetch || 0) > FETCH_INTERVAL_MS;
  if (stale) {
    const tip = await remoteTip(dir, remoteUrl);
    const localHead = (await git(dir, ['rev-parse', 'HEAD']).catch(() => '')).trim();
    if (tip && tip !== localHead) {
      // New commits upstream — update the cached clone to the remote tip
      try {
        await git(dir, ['fetch', '--depth', '1', 'origin', 'HEAD']);
        await git(dir, ['reset', '--hard', 'FETCH_HEAD']);
        await git(dir, ['clean', '-fdq']);
        await fs.writeFile(metaFile, JSON.stringify({ cloned: true, uri: ref, lastFetch: Date.now(), updated: true }));
        return readLocalRepo(dir, 'cache-updated', ref);
      } catch (err) {
        // Fetch/reset failed (offline, auth) — fall back to the cached copy
        await fs.writeFile(metaFile, JSON.stringify({ ...meta, lastFetch: Date.now() }));
        return readLocalRepo(dir, source, ref);
      }
    }
    await fs.writeFile(metaFile, JSON.stringify({ ...meta, lastFetch: Date.now() }));
  }
  return readLocalRepo(dir, source, ref);
}

async function readLocalRepo(abs, source, remoteUri) {
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw Object.assign(new Error(`Repository path not found or not a directory: ${abs}`), { status: 400 });
  }

  let head = null, branch = null, files = [], commitDate = null, authors = [];
  try {
    head = (await git(abs, ['rev-parse', 'HEAD'])).trim();
    branch = (await git(abs, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    files = (await git(abs, ['ls-files'])).split('\n').filter(Boolean);
    commitDate = (await git(abs, ['log', '-1', '--format=%cI'])).trim() || null;
    authors = (await git(abs, ['log', '--format=%an', 'HEAD']))
      .split('\n').map((s) => s.trim()).filter(Boolean)
      .filter((v, i, a) => a.indexOf(v) === i);
  } catch {
    throw Object.assign(new Error(`Not a git repository (or git unavailable): ${abs}`), { status: 400 });
  }

  let readme = null;
  const readmePath = files.find((f) => /^readme(\.|$)/i.test(path.basename(f)));
  if (readmePath) {
    const buf = await fs.readFile(path.join(abs, readmePath)).catch(() => null);
    if (buf) readme = buf.subarray(0, MAX_README_BYTES).toString('utf8');
  }

  return { path: abs, head, branch, files, readme, commitDate, authors, source, remoteUri };
}

export async function readSourceFile(repo, filePath) {
  return fs.readFile(path.join(repo.path, filePath), 'utf8').catch(() => null);
}

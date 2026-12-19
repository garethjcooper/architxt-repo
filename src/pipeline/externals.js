/**
 * externals.js — external surface construction (kept from gds; OFK's plain
 * map does not produce these). Package externals from import facts, env-key
 * derived service labels, host nodes. Zero-edge externals are KEPT (unlike
 * old gds pruning) — they render in "Outside services".
 */

export function deriveInternalModules(files) {
  const mods = new Set();
  for (const f of files) {
    const base = f.split('/').pop();
    if (base === 'package.json' || base === 'pyproject.toml' || base === 'go.mod' || base === 'Cargo.toml') {
      const dir = f.split('/').slice(0, -1).join('/');
      if (dir) mods.add(dir.split('/').pop());
    }
  }
  return mods;
}

export function isInternalModule(pkg, internalModules) {
  if (!pkg || !internalModules) return false;
  const head = pkg.split('/')[0];
  return internalModules.has(head) || internalModules.has(pkg);
}

const ENV_SVC_KEY_RE = /^(?!.*__)[A-Z][A-Z0-9_]*(?:_(?:URL|URI|HOST|ENDPOINT|BASE_URL))$/i;

export function envServiceLabel(k, re = ENV_SVC_KEY_RE) {
  if (!re.test(k)) return null;
  return k.replace(/_(URL|URI|HOST|ENDPOINT|BASE_URL)$/i, '').split('_').map((w) => (w ? w[0] + w.slice(1).toLowerCase() : w)).join(' ');
}

function externalLabelForPackage(pkg, internalModules) {
  if (!pkg) return null;
  if (isInternalModule(pkg, internalModules)) return null;
  return pkg;
}

/**
 * Build external nodes from deterministic facts.
 * @returns array of { id, label, type: 'external service'|'service', path: null }
 */
export function buildExternalNodes(detFacts, envKeys = [], internalModules = null) {
  const out = [];
  const seen = new Set();
  const pkgs = [...new Set((detFacts?.external ?? []).map((e) => externalLabelForPackage(e.package, internalModules)).filter(Boolean))].sort();
  let n = 0;
  for (const p of pkgs) {
    if (seen.has(p)) continue;
    seen.add(p);
    out.push({ id: `x${++n}`, label: p, path: null, type: 'external service' });
  }
  for (const k of envKeys) {
    const label = envServiceLabel(k);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    out.push({ id: `x${++n}`, label, path: null, type: 'service' });
  }
  return out;
}

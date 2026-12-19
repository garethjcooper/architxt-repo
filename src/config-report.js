/**
 * Startup config report: lists every GITDIAGRAM_SERVE_* variable so operators
 * can see which knobs are active without reading the environment. Values of
 * credential-like variables (names containing KEY, TOKEN, SECRET, PASSWORD,
 * CREDENTIAL) are never printed — only whether they are set.
 */

const SENSITIVE = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;

export function resolveLogConfigEnabled(requested) {
  if (typeof requested === 'boolean') return requested;
  const raw = String(process.env.GITDIAGRAM_SERVE_LOG_CONFIG ?? '1').toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

/**
 * @param {Record<string, string|undefined>} env defaults to process.env
 * @returns {{key: string, value: string|null, sensitive: boolean}[]} sorted by key
 */
export function collectConfigReport(env = process.env) {
  return Object.keys(env)
    .filter((k) => k.startsWith('GITDIAGRAM_SERVE_'))
    .sort()
    .map((key) => {
      const raw = env[key];
      const sensitive = SENSITIVE.test(key);
      return {
        key,
        value: raw === undefined || raw === '' ? null : sensitive ? '<set>' : raw,
        sensitive,
      };
    });
}

export function formatConfigReport(env = process.env) {
  const rows = collectConfigReport(env);
  const lines = rows.map((r) => {
    const v = r.value === null ? '<unset>' : r.value;
    return `  ${r.key}=${v}`;
  });
  return `gitdiagram-serve config (${rows.length} vars):\n${lines.join('\n')}`;
}

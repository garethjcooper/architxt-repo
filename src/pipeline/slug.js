/**
 * Repo-slug node labeling.
 *
 * When enabled (default), every graph node's label is prefixed with a slug
 * derived from the repository name — e.g. node "API Server" in repo
 * "architxt" becomes "architxt:API Server". This gives downstream consumers
 * (architxt entity extraction, hindsight) a somewhat unique node identity
 * instead of bare component names that collide across repos.
 *
 * Config: env GITDIAGRAM_SERVE_SLUG_NODES (default on; any value other than
 * '0'/'false'/'off'/'no' enables it), overridable per request with
 * options.slugNodes (boolean).
 */

/** Derive a slug from a repo URI or local path: basename, lowercase, [a-z0-9-]. */
export function repoSlug(repo) {
  const raw = repo?.remoteUri || repo?.path || '';
  const base = String(raw).replace(/\.git$/i, '').replace(/\/+$/, '').split('/').pop() || 'repo';
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'repo';
}

/** True when node slugging is enabled for this request. */
export function resolveSlugNodes(requested) {
  if (typeof requested === 'boolean') return requested;
  const raw = String(process.env.GITDIAGRAM_SERVE_SLUG_NODES ?? '1').toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

/**
 * Return a graph copy with `slug:` prefixed onto every node label.
 * Node ids are left unchanged so edge references stay valid; compilers
 * render labels (table From/To, mermaid node labels) from `label`.
 */
export function applyNodeSlug(graph, slug) {
  if (!slug || !Array.isArray(graph?.nodes)) return graph;
  const prefix = `${slug}:`;
  return {
    ...graph,
    nodes: graph.nodes.map((n) =>
      n && typeof n.label === 'string' && !n.label.startsWith(prefix)
        ? { ...n, label: prefix + n.label }
        : n
    ),
  };
}

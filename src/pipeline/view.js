/**
 * view.js — ported from openflowkit's src/dsl/map/view.ts.
 * Which boxes are visible at a depth preset, and how file-level links
 * aggregate to arrows between them (LCA rule: an edge lives where two
 * boxes split, at their lowest common ancestor).
 */

import { compare } from './fold.js';

export const BUDGET = 300; // boxes visible at once

export function depthOf(model, id) {
  let d = 0;
  let at = id;
  while (at && at !== model.root) { d++; at = model.nodes[at]?.parent; }
  return d;
}

export function pathTo(model, id) {
  const out = [];
  let at = id;
  while (at) { out.unshift(at); if (at === model.root) break; at = model.nodes[at]?.parent; }
  return out;
}

/** Every box on screen for a set of open boxes, parents before children. */
export function visible(model, expanded) {
  const out = [];
  const walk = (id) => {
    for (const c of model.nodes[id].children) {
      out.push(c);
      if (expanded.has(c)) walk(c);
    }
  };
  walk(model.root);
  return out;
}

const canOpen = (model, id) => id !== model.root && model.nodes[id].kind !== 'more' && model.nodes[id].children.length > 0;

function openTo(model, depth) {
  const open = new Set();
  for (const id of Object.keys(model.nodes).sort(compare)) {
    if (canOpen(model, id) && depthOf(model, id) <= depth) open.add(id);
  }
  return open;
}

/**
 * Depth presets like OFK: overview opens nothing (top-level parts only, or top
 * level if <=3 parts), detailed opens one level, everything opens as deep as
 * the box budget allows. maxBlocks caps the top level.
 */
export function presets(model, maxBlocks = 12) {
  const kids = model.nodes[model.root].children;
  const topParts = kids.slice(0, Math.max(1, maxBlocks));
  // overview: top-level parts stay SHUT; <=3 parts opens one level so a small
  // repo does not land on two boxes
  const overview = kids.length <= 1 ? openTo(model, 1) : new Set();
  const detailed = new Set([...topParts, ...topParts.flatMap((k) => (model.nodes[k]?.children ?? []).filter((c) => canOpen(model, c)))]);
  let fit = 0;
  const deepest = Math.max(1, ...Object.keys(model.nodes).map((id) => depthOf(model, id)));
  for (let d = 1; d <= deepest; d++) {
    if (visible(model, openTo(model, d)).length > BUDGET) break;
    fit = d;
  }
  return { overview, detailed, everything: openTo(model, Math.max(fit, 1)), all: openTo(model, deepest) };
}

/** Nearest visible ancestor of a node. */
export function representative(model, expanded) {
  const shown = new Set(visible(model, expanded));
  const memo = new Map();
  const rep = (id) => {
    if (id === model.root || shown.has(id)) return id;
    let r = memo.get(id);
    if (r === undefined) { r = rep(model.nodes[id]?.parent ?? model.root); memo.set(id, r); }
    return r;
  };
  return rep;
}

/**
 * Aggregate file-level links to box-level edges. An edge between two reps is
 * placed at their lowest common ancestor; both directions merge; evidence and
 * counts accumulate.
 */
export function aggregate(model, expanded, layers) {
  const rep = representative(model, expanded);
  const paths = new Map();
  const pathOf = (id) => paths.get(id) ?? paths.set(id, pathTo(model, id)).get(id);
  const acc = new Map();
  for (const link of model.links) {
    if (layers && !layers.includes(link.kind)) continue;
    const pa = pathOf(rep(link.from));
    const pb = pathOf(rep(link.to));
    let k = 0;
    while (k < pa.length && k < pb.length && pa[k] === pb[k]) k++;
    if (k === 0 || k === pa.length || k === pb.length) continue; // same box or one holds the other
    const [x, y] = [pa[k], pb[k]];
    const forward = x < y;
    const [lo, hi] = forward ? [x, y] : [y, x];
    const key = `${lo}>${hi}:${link.kind}`;
    let e = acc.get(key);
    if (!e) acc.set(key, (e = { lo, hi, parent: pa[k - 1], kind: link.kind, fwd: 0, back: 0, evidence: [], links: [] }));
    if (forward) e.fwd++; else e.back++;
    if (e.evidence.length < 80 && link.evidence[0]) e.evidence.push(link.evidence[0]);
    e.links.push(link);
  }
  const edges = [...acc.entries()].sort(([a], [b]) => compare(a, b)).map(([key, e]) => {
    const loToHi = e.fwd >= e.back;
    return {
      key, kind: e.kind, parent: e.parent,
      from: loToHi ? e.lo : e.hi, to: loToHi ? e.hi : e.lo,
      count: e.fwd + e.back, forward: Math.max(e.fwd, e.back), reverse: Math.min(e.fwd, e.back),
      both: e.fwd > 0 && e.back > 0, evidence: loToHi ? e.evidence : [...e.evidence].reverse(),
    };
  });
  return { edges, rep };
}

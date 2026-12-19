/**
 * edgeBudget (ported from openflowkit's src/dsl/map/edgeBudget.ts).
 * Per container: keep the transitive reduction of the sibling graph first
 * (A->C is implied when A->B->C exists), then strongest by count, up to a
 * budget; the rest are marked minor, NOT removed.
 */

import { compare } from './fold.js';

const FLOOR = 6;
const PER_SIBLING = 1.5;

export const edgeCap = (siblings) => Math.max(FLOOR, Math.ceil(PER_SIBLING * siblings));

function reaches(out, from, to, skip) {
  const seen = new Set([from]);
  const stack = [from];
  while (stack.length) {
    for (const e of out.get(stack.pop()) ?? []) {
      if (e === skip || seen.has(e.to)) continue;
      if (e.to === to) return true;
      seen.add(e.to);
      stack.push(e.to);
    }
  }
  return false;
}

/** Same edges, same order, with minor:true on those over their container's budget. */
export function budgetEdges(model, edges) {
  const byParent = new Map();
  for (const e of edges) byParent.set(e.parent, [...(byParent.get(e.parent) ?? []), e]);
  const minor = new Set();
  for (const [parent, group] of byParent) {
    const cap = edgeCap(model.nodes[parent]?.children.length ?? group.length);
    if (group.length <= cap) continue;
    const out = new Map();
    for (const e of group) out.set(e.from, [...(out.get(e.from) ?? []), e]);
    const strongest = (a, b) => b.count - a.count || compare(a.key, b.key);
    const core = group.filter((e) => !reaches(out, e.from, e.to, e)).sort(strongest);
    const rest = group.filter((e) => !core.includes(e)).sort(strongest);
    for (const e of [...core, ...rest].slice(cap)) minor.add(e);
  }
  return edges.map((e) => (minor.has(e) ? { ...e, minor: true } : e));
}

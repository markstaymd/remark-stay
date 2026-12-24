// Lint + diff + resolve over an mdast tree. Pure glue: every verdict comes from
// the string core's block-level functions (lintBlocks / lintDiffBlocks /
// buildAnchorsFromBlocks / resolveOverBlocks); this module only segments the
// tree into blocks (via extractBlocks) and hands them over. That single-sources
// the algorithms with the string core, so the adapter cannot drift from the spec.

import {
  lintBlocks,
  lintDiffBlocks,
  adoptedIds,
  buildAnchorsFromBlocks,
  resolveOverBlocks,
  sortFindings,
  bodyHash,
} from "markstay";
import { extractBlocks, clampedStartLine, BYTE_ORDER_MARK } from "./attach.js";
import { frontmatterSpan } from "./frontmatter.js";

/**
 * Well-formedness + intra-document findings over a tree (SPEC.md §7/§8/§10).
 * Returns { blocks, findings } with findings in detection order; sort with the
 * core's sortFindings for the canonical order. Findings are identical to the
 * string core's `lintDocument` on the §5.2-agreeing subset.
 */
export function lintTree(tree, source, opts = {}) {
  const blocks = extractBlocks(tree, source, opts);
  return { blocks, findings: lintBlocks(blocks) };
}

/** Content blocks only (index >= 0), the input the diff/resolve cores expect. */
function contentBlocks(tree, source, opts) {
  return extractBlocks(tree, source, opts).filter((b) => b.index >= 0);
}

/**
 * Regeneration diff between two trees (SPEC.md §11): DROPPED / DUPLICATED /
 * RELOCATED / NEW / HASH_DRIFT, identical to the string core's `lintDiff` on the
 * agreeing subset. `before`/`after` are { tree, source }.
 */
export function diffTrees(before, after, opts = {}) {
  const beforeBlocks = extractBlocks(before.tree, before.source, opts);
  const afterBlocks = extractBlocks(after.tree, after.source, opts);
  return lintDiffBlocks(beforeBlocks, afterBlocks, {
    adopted: (gone) =>
      adoptedIds(before.source, after.source, gone, {
        segmentBefore: nodeChunks(beforeBlocks, before.source),
        segmentAfter: nodeChunks(afterBlocks, after.source),
      }),
  });
}

/**
 * The tree's content blocks as [startLine, chunkText] spans over the core's
 * normalized text, so SPEC.md §16's (v1.10) in-place adoption test reads the
 * block this adapter selects, as it does for the string core's chunks. Line
 * numbers survive the core's CRLF normalization and frontmatter blanking. A
 * node straddling the frontmatter's closing fence starts where `extractBlocks`
 * clamps it, after the metadata, and the block holding a leading byte-order mark
 * starts on the mark's line.
 */
function nodeChunks(blocks, source) {
  const fm = frontmatterSpan(source);
  const marked = source.startsWith(BYTE_ORDER_MARK);
  return (text) => {
    const lines = text.split("\n");
    return blocks
      .filter((b) => b.index >= 0 && b.node)
      .map((b) => {
        const { start } = b.node.position;
        const { end } = b.nodes[b.nodes.length - 1].position;
        let first = start.line;
        if (marked && b.index === 0) first = 1;
        else if (fm && start.offset < fm.endOffset) first = clampedStartLine(source, fm, b.node);
        return [first, lines.slice(first - 1, end.line).join("\n")];
      });
  };
}

/**
 * Build §9 anchors from a baseline tree (full-body hash + quote selector per
 * marked block), for the §9.1 resolve ladder.
 */
export function anchorsFromTree(tree, source, opts = {}) {
  return buildAnchorsFromBlocks(contentBlocks(tree, source, opts));
}

/**
 * Resolve baseline anchors against an edited tree via the §9.1 ladder
 * (MARKER -> HASH -> QUOTE -> DETACHED). `opts` may carry threshold/margin; the
 * rest is passed to extractBlocks (e.g. mdx).
 */
export function resolveTree(anchors, tree, source, opts = {}) {
  const { threshold, margin, ...rest } = opts;
  return resolveOverBlocks(anchors, contentBlocks(tree, source, rest), { threshold, margin });
}

export { sortFindings, bodyHash };

// mdast attachment: turn an mdast tree into the same content-block list the
// string core's `parseDocument` produces, but segmented by the CommonMark block
// tree (SPEC.md §5.2) instead of by blank lines. This is the only genuinely new
// logic in the adapter; everything downstream (lint, hash, diff, resolve) reuses
// the core's pure functions over these blocks.
//
// Node -> block mapping is §5.1 for free: a `list`, `code` fence, `blockquote`,
// or `table` is a single mdast node, so a trailing marker binds the whole
// construct regardless of internal blank lines. A marker-shaped comment *inside*
// a fence is part of the `code` node's literal `value`, not a separate `html`
// node, so it is correctly NOT treated as a marker (the intended §5.2 divergence
// from the raw-scan string core). Two shapes are the exception, where a parser's nodes
// are not §5.2's blocks: a run of link reference definitions (`definitionRun`) and a
// GFM table directly under prose (`tableBelow`).

import { visit } from "unist-util-visit";
// asciiTrim is the core's single ASCII-whitespace trim (SPEC.md §5/§8); importing
// it (rather than re-deriving) keeps the block `content` byte-identical to the
// string core's `asciiTrim(stripMarkers(chunk))`.
import { findMarkers, stripMarkers, asciiTrim } from "markstay";
import { frontmatterSpan } from "./frontmatter.js";

const span = (node) => [node.position.start.offset, node.position.end.offset];

// CRLF / lone CR -> LF, matching the string core's whole-document normalization
// (parseDocument). The mdast offsets index the original (possibly CRLF) source,
// so the slice is converted afterwards to keep `content` byte-identical.
const toLF = (s) => s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

// Two top-level nodes are in the same blank-line "chunk" when no fully blank line
// separates them, i.e. the next node starts on the line right after the previous
// node ends. A gap of >= 2 lines means at least one blank line between them.
const BLANK_GAP = 2;

const BYTE_ORDER_MARK = "\uFEFF";

/**
 * The document `tree` was parsed from: `source` after one leading byte-order mark,
 * which is not part of it (SPEC.md §5.7, v1.13). micromark drops one before it parses
 * and counts every offset from after it, so the tree's offsets index what this
 * returns. That holds as well when the caller parsed text whose mark was already gone
 * (a decoder that strips it) and passes the original here, and when neither has one.
 * Line numbers are the same either way.
 *
 * A second mark is text. Parsing bytes that open with two loses both, one to the
 * decoder and one to micromark, so line 1 can open a fence, a heading or frontmatter
 * the document does not have, and no offset repairs that. The root ends where the
 * parsed text does, which is how such a tree is told apart, and it is refused.
 */
export function documentText(tree, source) {
  if (!source.startsWith(BYTE_ORDER_MARK)) return source;
  const text = source.slice(1);
  if (text.startsWith(BYTE_ORDER_MARK) && tree.position?.end.offset === text.length - 1) {
    throw new TypeError(
      "remark-stay: the source opens with two byte-order marks and the tree was parsed " +
        "without either, so it is the tree of a different document (SPEC.md §5.7). A " +
        "decoder drops one and the parser another: parse a string that still has both, " +
        "not bytes"
    );
  }
  return text;
}

// ASCII whitespace incl. newlines, the core's `asciiTrim` set (SPEC.md §5/§8).
const ASCII_WS = /[ \t\n\r\f\v]/;
// A §5 blank line.
const isBlankLine = (line) => /^[ \t\f\v]*$/.test(line);

/** Slice [start, end) of source with the given absolute spans cut out. */
function sliceCut(source, start, end, spans) {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  let out = "";
  let cur = start;
  for (const [s, e] of sorted) {
    if (s > cur) out += source.slice(cur, s);
    cur = Math.max(cur, e);
  }
  out += source.slice(cur, end);
  return out;
}

/**
 * Core markers found in `text`, each paired with its absolute source offset
 * (`baseOffset` + the match's index within `text`). Used for raw-text nodes
 * (`html` blocks) whose markers live in the node's value string rather than as
 * child nodes.
 */
function markersWithOffsets(text, baseOffset, lineOffset) {
  const out = [];
  let cursor = 0;
  for (const mk of findMarkers(text, lineOffset)) {
    const idx = text.indexOf(mk.raw, cursor);
    cursor = idx + mk.raw.length;
    out.push({ mk, off: baseOffset + (idx < 0 ? 0 : idx) });
  }
  return out;
}

/**
 * Markers carried as inline child nodes of a content block (e.g. a trailing
 * `<!-- stay:x -->` that mdast represents as the paragraph's last `html` child,
 * or an `mdxTextExpression`). The container node itself is skipped. A
 * marker-shaped comment inside an `inlineCode`/`code` descendant is literal text,
 * not a child marker node, so it is correctly ignored. Returns [{ mk, off, span }].
 */
function inlineMarkerEntries(node, mdx) {
  const out = [];
  visit(node, (n) => {
    if (n === node || !n.position) return;
    if (n.type === "html") {
      for (const mk of findMarkers(n.value, n.position.start.line - 1)) {
        out.push({ mk, off: n.position.start.offset, span: span(n) });
      }
    } else if (mdx && (n.type === "mdxFlowExpression" || n.type === "mdxTextExpression")) {
      for (const mk of findMarkers(`{${n.value}}`, n.position.start.line - 1)) {
        out.push({ mk, off: n.position.start.offset, span: span(n) });
      }
    }
  });
  return out;
}

/**
 * Where top-level node `children[i]` starts, as `{ offset, line }` like a position's own
 * `start`, once text that is not the node's is cut off its front. Two things can put it
 * there, and in both the content need not begin on the very next line, so the lines
 * skipped getting to it are counted, as the string core reports the first NON-BLANK one:
 *
 *  - the frontmatter span `fm`, whose closing fence a node can straddle. A fenced code
 *    block opened inside the payload swallows that fence and runs past a blank line;
 *  - the node above. micromark parses link reference definitions out of the paragraph
 *    they open, and when a setext underline then turns the rest into a heading, it gives
 *    the heading the position the paragraph had, definitions included.
 */
export function nodeStart(children, i, source, fm) {
  const { start, end } = children[i].position;
  // Only a node above that lies inside this one, so a tree a transform reordered is
  // left as it is.
  const above = children[i - 1]?.position;
  const covered = above && above.start.offset >= start.offset && above.end.offset < end.offset;
  let cut = covered ? above.end : null;
  if (fm && fm.endOffset > (cut ?? start).offset) cut = { offset: fm.endOffset, line: fm.endLine + 1 };
  if (!cut) return start;
  let offset = cut.offset;
  while (offset < end.offset && ASCII_WS.test(source[offset])) offset++;
  const breaks = source.slice(cut.offset, offset).match(/\r\n|\r|\n/g);
  return { offset, line: cut.line + (breaks ? breaks.length : 0) };
}

/**
 * The table node `next` when it continues the block `node` opens, else null.
 * CommonMark has no tables, so prose with a GFM table on the next line is one
 * paragraph (SPEC.md §5.6: an extension AST maps the table back to the §5 block).
 * A parser with tables on (`remark-gfm`) splits the two, and this undoes the split.
 */
function tableBelow(node, next) {
  const joins =
    node.type === "paragraph" &&
    next?.type === "table" &&
    next.position &&
    next.position.start.line - node.position.end.line < BLANK_GAP;
  return joins ? next : null;
}

/**
 * The definition run `children[i]` opens (SPEC.md §5.2, v1.13), as the nodes it covers:
 * top-level definitions, each on the line after the previous one ends or separated from
 * it only by non-blank lines of marker text, with the marker nodes between them. A run
 * is one block. mdast has a node for each definition, where other CommonMark parsers
 * have none, so this joins them.
 *
 * The lines between two definitions are read from the source, because a blank line ends
 * the run even inside a marker's quoted value, where no node shows it.
 */
function definitionRun(children, i, source, mdx) {
  let last = i;
  for (let j = i + 1; j < children.length && children[j].position; j++) {
    const { type, position } = children[j];
    if (type === "definition") {
      const end = children[last].position.end.offset;
      if (position.start.offset < end) break; // a transform reordered them
      const gap = source.slice(end, position.start.offset);
      // Less the end of the one definition's line and the start of the other's.
      const between = toLF(gap).split("\n").slice(1, -1);
      if (between.some(isBlankLine) || asciiTrim(stripMarkers(gap)) !== "") break;
      last = j;
    } else if (type !== "html" && !(mdx && type === "mdxFlowExpression")) break;
  }
  return children.slice(i, last + 1);
}

/** `classify` for a definition run: one block, holding the text and markers of it all. */
function classifyRun(nodes, source, mdx, from) {
  const entries = [];
  let content = "";
  let cur = from.offset;
  for (const node of nodes) {
    if (node.type !== "definition") {
      entries.push(...classify(node, source, mdx).entries);
      continue;
    }
    // A marker-shaped title is the definition's own text and stays.
    const { start, end } = node.position;
    content += stripMarkers(source.slice(cur, start.offset));
    content += source.slice(Math.max(cur, start.offset), end.offset);
    cur = end.offset;
  }
  return { nodes, startLine: from.line, markerOnly: false, content: asciiTrim(toLF(content)), entries };
}

/**
 * Classify a top-level node into { nodes, markerOnly, content, entries }, where
 * `entries` are [{ mk, off }] in source order and `markerOnly` is true when the
 * node is nothing but marker(s) (so it attaches to a neighbour rather than being
 * its own block). The four cases mirror the string core's per-chunk logic:
 *
 *  - `code` fence: literal text. No marker detection (marker-in-fence is ignored,
 *    the intended §5.2 divergence); content is the raw slice.
 *  - `html` block: raw text whose embedded `<!-- stay:... -->` comments ARE real
 *    markers (raw-scan, like the string core). A `<div>...</div>` that also holds
 *    a marker is a CONTENT block carrying that marker, not an orphan.
 *  - `mdxFlowExpression`: a whole `{...}` expression; a stay marker makes it
 *    marker-only, anything else is inert content.
 *  - everything else (paragraph, heading, list, blockquote, table, ...): markers
 *    are inline child nodes, cut by node identity so marker-shaped text inside an
 *    inline-code descendant is left in the body.
 *
 * `table` is the node `tableBelow` found: the item then runs to the table's end and
 * carries the markers of both nodes. `from` is where the node's own text starts, which
 * is not always where its position does (`nodeStart`). A `definition` goes through
 * `classifyRun`.
 */
function classify(node, source, mdx, from = node.position.start, table = null) {
  const nodes = table ? [node, table] : [node];
  const e = nodes[nodes.length - 1].position.end.offset;
  const { offset: s, line: startLine } = from;
  const raw = source.slice(s, e);

  if (node.type === "code" || node.type === "inlineCode") {
    return { nodes, startLine, markerOnly: false, content: asciiTrim(toLF(raw)), entries: [] };
  }

  if (node.type === "html") {
    const entries = markersWithOffsets(raw, s, startLine - 1);
    const body = stripMarkers(raw);
    const markerOnly = asciiTrim(body) === "" && entries.length > 0;
    return { nodes, startLine, markerOnly, content: asciiTrim(toLF(body)), entries };
  }

  if (mdx && (node.type === "mdxFlowExpression" || node.type === "mdxTextExpression")) {
    const ms = findMarkers(`{${node.value}}`, startLine - 1);
    if (ms.length) return { nodes, startLine, markerOnly: true, content: "", entries: ms.map((mk) => ({ mk, off: s })) };
    return { nodes, startLine, markerOnly: false, content: asciiTrim(toLF(raw)), entries: [] };
  }

  const inline = nodes.flatMap((n) => inlineMarkerEntries(n, mdx)).filter((x) => x.off >= s);
  const content = asciiTrim(toLF(sliceCut(source, s, e, inline.map((x) => x.span))));
  return { nodes, startLine, markerOnly: false, content, entries: inline.map((x) => ({ mk: x.mk, off: x.off })) };
}

/**
 * Segment an mdast tree into content blocks with attached markers (SPEC.md §5.2
 * tree attachment). `source` is the original Markdown the tree was parsed from;
 * its offsets drive source-slice body extraction (§8), so pass the exact string
 * given to the parser. A leading byte-order mark is not part of the document (§5.7) and
 * may be in both, in neither, or in either one alone: offsets are read as counting from
 * after it, as remark's do. A tree whose offsets count the mark is not supported.
 *
 * Returns block objects shaped like the string core's `parseDocument` output, so
 * the core's `lintBlocks` / `lintDiffBlocks` / anchor + resolve functions consume
 * them unchanged:
 *   { content, markers: [coreMarker], line, index, node, nodes }
 * where `index` is the 0-based content-block index and -1 marks an orphan marker
 * chunk. `nodes` is every top-level node the block covers, in order, and `node` the
 * first of them: two for a paragraph with a GFM table on the next line, every
 * definition of a run of them and the marker nodes in between, one for any other content
 * block, none for an orphan.
 * `content` is the block body with marker spans removed and ASCII-trimmed,
 * byte-identical to the string core's `content` on the §5.2-agreeing subset.
 *
 * Throws if a top-level node lacks `position`: source-slice hashing (§8) needs
 * offsets, so a positionless (post-transform / synthetic) node cannot be hashed
 * or sliced and silently dropping it would hide real stays. Run remark-stay at
 * annotate time, right after the parser, before transforms strip positions. Throws as
 * well for a tree that lost two byte-order marks (`documentText`).
 */
export function extractBlocks(tree, source, opts = {}) {
  const { mdx = false } = opts;

  // 0. Leading YAML frontmatter is metadata, not content (SPEC.md §5), so it is
  //    excluded before anything is classified. The string core blanks the span; a
  //    tree adapter cannot rewrite the source it was handed, so it drops the nodes
  //    that lie inside the span instead. Doing it by SOURCE span rather than by node
  //    type is what keeps the adapter agreeing with itself with and without
  //    `remark-frontmatter` loaded (one `yaml` node vs a thematicBreak plus a setext
  //    heading), and agreeing with the string core either way.
  //    Line 1 is read after a leading byte-order mark, and every offset below indexes
  //    `text`, which has none.
  const text = documentText(tree, source);
  const fm = frontmatterSpan(text);

  // 1. Classify each top-level child, then reconstruct blank-line chunks: a
  //    maximal run of nodes with no blank line between consecutive nodes (mirrors
  //    the string core's `segmentBlankLine`, but on tree nodes so §5.2 constructs
  //    stay whole).
  const chunks = [];
  let cur = null;
  let prevEnd = null;
  for (let i = 0; i < tree.children.length; i++) {
    const node = tree.children[i];
    if (!node.position) {
      throw new TypeError(
        `remark-stay: node of type "${node.type}" has no position; ` +
          `run remark-stay directly after the parser (positions are required for ` +
          `source-slice hashing, §8) and before transforms that strip them`
      );
    }
    // Entirely inside the frontmatter: not a block at all.
    if (fm && node.position.end.offset <= fm.endOffset) continue;
    // Straddling the closing fence (`...` as the closer, with content on the next
    // line, parses as one paragraph): keep the content half, cut the metadata half.
    // Dropping the whole node here would silently destroy real content, which is
    // the failure mode this rule is written to avoid everywhere else. A setext heading
    // directly under definitions loses them the same way: they are the block above.
    const from = nodeStart(tree.children, i, text, fm);
    const item =
      node.type === "definition"
        ? classifyRun(definitionRun(tree.children, i, text, mdx), text, mdx, from)
        : classify(node, text, mdx, from, tableBelow(node, tree.children[i + 1]));
    i += item.nodes.length - 1;
    if (!cur || item.startLine - prevEnd >= BLANK_GAP) {
      cur = { startLine: item.startLine, items: [] };
      chunks.push(cur);
    }
    cur.items.push(item);
    prevEnd = item.nodes[item.nodes.length - 1].position.end.line;
  }

  // 2. Build blocks chunk by chunk. Within a chunk a marker binds the content
  //    node it shares the chunk with: leading markers bind the following content
  //    (a marker on its own line directly above a paragraph), later markers bind
  //    the preceding content (trailing / marker-only-line). A chunk with no
  //    content node is a marker-only chunk: it binds the previous content block,
  //    or is an orphan with none (§5).
  const blocks = [];
  let cidx = 0;
  let prevContent = null;

  for (const chunk of chunks) {
    let lastInChunk = null; // most recent content block created in this chunk
    let anyContent = false;
    const pending = []; // leading markers awaiting the chunk's next content node

    for (const item of chunk.items) {
      if (item.markerOnly) {
        if (lastInChunk) lastInChunk.m.push(...item.entries);
        else pending.push(...item.entries);
        continue;
      }
      anyContent = true;
      const block = {
        content: item.content,
        // The chunk's first content block takes the chunk start line (which may be
        // a leading marker's line), matching the string core's chunk-start line.
        line: lastInChunk ? item.startLine : chunk.startLine,
        index: cidx++,
        node: item.nodes[0],
        nodes: item.nodes,
        m: [...pending.splice(0), ...item.entries],
      };
      blocks.push(block);
      lastInChunk = block;
      prevContent = block;
    }

    if (!anyContent) {
      if (prevContent) prevContent.m.push(...pending);
      else blocks.push({ content: "", line: chunk.startLine, index: -1, node: null, nodes: [], m: [...pending] });
    }
  }

  // 3. Finalize marker order (document order by source offset) and shed the
  //    internal accumulator.
  for (const b of blocks) {
    b.markers = b.m.sort((x, y) => x.off - y.off).map((x) => x.mk);
    delete b.m;
  }
  return blocks;
}

/**
 * Public attachment view (SPEC.md §5.2): one entry per bound marker plus orphans.
 * Built from `extractBlocks`, so it shares the exact attachment semantics the
 * lint/diff/resolve paths use.
 * Returns [{ id, hash, malformed, blockNode, blockNodes, markerLine, orphan }].
 */
export function attach(tree, source, opts = {}) {
  const stays = [];
  for (const b of extractBlocks(tree, source, opts)) {
    const orphan = b.index === -1;
    for (const mk of b.markers) {
      if (mk.hasSubhash) continue;
      stays.push({
        id: mk.id,
        hash: mk.hash,
        malformed: mk.malformed,
        blockNode: orphan ? null : b.node,
        blockNodes: b.nodes,
        markerLine: mk.line,
        orphan,
      });
    }
  }
  return stays;
}

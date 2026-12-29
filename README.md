# remark-stay , mdast/remark adapter for markstay

[![npm](https://img.shields.io/npm/v/remark-stay)](https://www.npmjs.com/package/remark-stay)
[![bundle size](https://img.shields.io/bundlephobia/minzip/remark-stay)](https://bundlephobia.com/package/remark-stay)
[![tests](https://img.shields.io/github/actions/workflow/status/markstaymd/remark-stay/test.yml?label=tests)](https://github.com/markstaymd/remark-stay/actions/workflows/test.yml)
[![spec](https://img.shields.io/badge/spec-v1.13-blue)](https://markstay.org)
![License](https://img.shields.io/npm/l/remark-stay)

The **integration surface** for [markstay](https://markstay.org) in the
JavaScript Markdown/MDX pipeline ecosystem. The parser-free core (the
[`markstay`](https://www.npmjs.com/package/markstay) package) validates the spec
at the string level; this adapter drops markstay into the pipelines where the use
cases live (MDX, Astro, Next, Docusaurus, AI doc-editing), where the unit of work
is an mdast tree, not raw text.

It is the **third gated implementation** of the [markstay spec](https://markstay.org)
(v1.13), after the Python reference and the zero-dependency JS core. It does not
fork the algorithms: every hash, ratio, lint code, and resolution verdict comes
from the core's pure functions (the `markstay` package); this package adds only
the mdast glue.

**Child-block identity (§§5.5-5.6) is not implemented here.** Version 1.3 lets a
direct list item carry its own stay under the reserved `subhash` key, and version 1.6
does the same for a table body row. Section 16 makes segmenting and resolving children
**optional**, but its block non-attribution rule is mandatory. This package preserves a
marker carrying the exact `subhash` key as lexical source and never reports it as the
containing block's stay, even when the value is invalid; a custom key such as
`x-subhash` remains ordinary block metadata. The Python reference implements the child
sections themselves.

**Write-safety scope (§3.4).** This adapter has no marker-writing API. The
`annotate` mode records existing stays in `file.data.stay`; it does not insert,
move, or rewrite marker comments in the tree or Markdown source. `serializeHash`
serializes an existing node only to compute a drift digest. Neither list-item
carriers (§5.5) nor table-row carriers (§5.6) can be written here, so §3.4's
carrier refusals are unreachable. Adding a Markdown serializer to the pipeline
does not turn this plugin into a marker writer.

## Install

```sh
npm install remark-stay
```

Pulls in `markstay` (the core) plus `unified` / `remark-parse` /
`unist-util-visit` / `mdast-util-to-markdown`. `remark-mdx` is optional (only
needed to detect markers in MDX expression nodes). Requires Node >= 22.

## Three structural wins from working on the tree

- **mdast is SPEC §5.2 almost for free.** A `list`, `code` fence, or `blockquote` is one
  node regardless of internal blank lines, so the whole-block attachment the
  string core's blank-line segmenter splits (loose lists, blank-line fences) is
  just "the marker binds the preceding block node." No separate segmenter. Two shapes
  need their nodes joined, a run of definitions and a table directly under prose, and each
  has a section below.
- **A marker-shaped comment inside a fence is correctly ignored.** It is part of
  the `code` node's literal value, not a separate `html` node, so the tree never
  mistakes it for a marker. SPEC.md §3.3 (v1.5) makes that the rule for every
  reader, and the string core reaches it from a line-based fence mask; the tree
  had it for free from the start.
- **Intra-pipeline §11: a transform that drops a stay is caught.** Inside a
  unified pipeline a later transform can mutate or remove a node carrying a stay.
  Snapshot the §9 anchors at parse time (source-slice hashes are only valid then),
  run the §11 diff + §9.1 resolve against the re-parsed pipeline output, and a
  silently dropped stay surfaces as `DROPPED_ID` while a moved one keeps its
  identity. The string core, with no pipeline visibility, structurally can't offer
  this. See `examples/transform-safety.mjs` (runnable; exits non-zero on a drop).

## Leading YAML frontmatter, and why it does not need `remark-frontmatter`

Leading YAML frontmatter is document metadata, not a block (SPEC.md §5.3): it is
never a block, never stamped, and never hashed, so a metadata-only edit
(`status: draft` -> `status: done`) does not read as a content edit.

The string core blanks the span before segmenting. An adapter is handed a tree
someone else parsed and cannot rewrite the source, so `frontmatter.js` computes the
same span in **source offsets** and drops the nodes inside it. Recognizing the span
from the source rather than from a node type is what makes the adapter agree with
itself with and without `remark-frontmatter` in the pipeline: with the plugin the
metadata is one `yaml` node, without it the same bytes are a `thematicBreak` plus a
setext `heading`, and both fall inside the same span. **No peer dependency on
`remark-frontmatter`, and no behaviour change when it is present.**

The recognition rule is the core's, verbatim, and it is conservative because `---`
is also a thematic break and a setext underline. A span counts only when line 1 is
exactly `---`, a later line is exactly `---` or `...`, the payload between them is
non-empty with no blank line, and at least one payload line is unambiguously YAML (a
`key:` or a `- item`). A YAML *comment* does not count, since `# x` is also an ATX
heading. "Unambiguously YAML" is judged with ASCII whitespace, as everywhere else in
the spec (§8/§9): the runtimes' own Unicode whitespace sets disagree with each other,
and a rule that DELETES a span must not vary by implementation. The conditions
confine the ambiguity rather than removing it: a blank-free payload that reads as
YAML is *also* ordinary Markdown, whether it is a sequence (`---` / `- Keep this` /
`---`, a list between two thematic breaks) or a mapping (`---` / `title: v` / `---`,
a setext heading under one). Frontmatter wins in both, as it does in every mainstream
site generator; outside that shape everything fails towards "ordinary Markdown".

Two consequences worth knowing:

- **A node straddling the closing fence keeps its content half.** `...` is a legal
  YAML end marker but not a setext underline, so `---` / `title: t` / `...` /
  `Body.` parses as one paragraph that starts inside the metadata and ends outside
  it. The adapter trims the metadata half rather than dropping the node, because
  dropping it would silently destroy `Body.`
- **`remark-frontmatter` is more permissive than §5.** It accepts a payload
  containing a blank line, which §5 rejects (that rejection is what stops two
  thematic breaks around a paragraph from swallowing the paragraph). With the plugin
  loaded, such a span arrives as one `yaml` node and the adapter treats it as an
  ordinary content block: nothing is lost, but the segmentation differs from the
  string core there, as it does for any node the parser groups differently. Pinned
  by a test rather than left to be discovered.

## A leading byte-order mark

One U+FEFF at the very start of a document is not part of it (SPEC.md §5.7, v1.13), so
a document and the same document behind a mark have the same blocks, lines, hashes and
findings. remark drops that mark too and counts offsets from after it. A second mark,
and a U+FEFF anywhere else, is ordinary text.

- **Pass `source` with or without the mark.** The tree may come from either as well;
  its offsets are the same. A tree whose offsets count the mark is not supported: remark
  never makes one, and code that shifts positions by one to work around the mark has to
  stop doing so.
- **Bytes that open with two marks are refused** with a `TypeError`, in the plugin and in
  every function that takes a tree. A `VFile` holding bytes drops one mark when it decodes
  them and remark drops the other, so the tree is parsed from a document with neither
  mark, where line 1 can open a fence or a heading that is not there. Parse a
  string that still has both. In the plugin, `source` is `file.value`, with bytes (a
  `Buffer` or any `Uint8Array`) decoded as UTF-8 and the marks kept.
- **Migration:** a stay on a first block that was hashed with the mark in it drifts once,
  and a restamp clears it. Lint first: where the mark was all of that block's text, or
  stood in front of frontmatter, the block is gone and its stay usually becomes an
  orphan.

## Link reference definitions

CommonMark reads `[label]: /url` as a definition and renders nothing for it, but it is
content, and a run of them is one block (SPEC.md §5.2, v1.13). mdast has a `definition`
node for each, so the adapter joins top-level definitions that follow each other with
nothing between them but lines of marker text. A marker under or inside the run
identifies all of it. So does one directly above it, as for any block here, where the
Python reference's tree mode reports that marker as an orphan. A blank line, any other
comment or a paragraph ends the run, and a definition inside a list or a blockquote
belongs to that node.

- **`node` is the first definition and `nodes` lists the whole run**, the marker nodes
  inside it included, as `nodes` does for a table under prose.
- **A setext heading directly under a run is a block of its own**, and its line and hash
  start after the definitions. The parser gives that heading node a position that starts at
  the first of them, so code that slices the source by `node.position` gets them too.
- **Appending a definition under a run's marker widens what the stay names**, and is
  reported as `HASH_DRIFT`.
- **A marker-shaped title is text.** In `[a]: /u "<!-- stay:x -->"` the string core's line
  scan reads a live marker and this adapter reads a title.
- **remark decides what is a definition**, so a marker indented four spaces under one, or
  an MDX-form marker there without `mdx`, opens a paragraph that takes the next definition
  with it, where another CommonMark parser may read on.
- **Migration:** a stay that named one definition names its whole run, and drifts once if
  that changes its text. So does a stay on a setext heading directly under definitions,
  which no longer covers them.

## GFM tables, with `remark-gfm` in the pipeline

CommonMark has no tables, so prose with a table on the very next line is one
paragraph, and one block. `remark-gfm` parses it as a `paragraph` and a `table`.
SPEC.md §5.6 says a table node does not change which block is selected, so the
adapter joins the two again: a marker under the table identifies the prose and the
table together, and outside the limits below the hash is the one a parse without the
plugin gives. A table with a blank line above it is its own block either way.

- **A joined block has two nodes.** `node` (and `blockNode` from `attach`, and
  `blockType` in `file.data.stay`) is the paragraph, where the block starts. `nodes`
  (`blockNodes`) lists both, so code that changes the whole block should read that.
  `serializeHash(blockNode)` covers the paragraph alone.
- **A line touching the table from below can still split the block.** CommonMark
  keeps such a line in the same block; `remark-gfm` ends the table there and makes the
  line a node of its own. A `---`, an indented line, a list starting at `2.`,
  a lone inline HTML tag, or an unquoted line under a quoted table all do it, and a
  marker below then binds to that last node alone. A blank line after the table avoids
  it.
- **A line of `=` inside a table goes the other way.** CommonMark ends a heading there
  and `remark-gfm` reads a table row, so two blocks come out as one.
- **Which comments are markers follows the plugin's inline parsing.** A `|` or a row's
  end cuts whatever inline syntax runs across it, in any table, joined or not. In
  `` | `a | <!-- stay:x -->` | `` the comment is code to CommonMark and a live marker
  with `remark-gfm`; in `| <!-- stay:x quote="a|b" --> |` it is a marker to CommonMark
  and plain text with the plugin. Outside tables, an autolink literal that runs into a
  code span's opening backtick exposes a comment in the span the same way.
- **Footnote definitions are not mapped back.** CommonMark has none: `[^1]: A note.` is
  a paragraph and an indented second paragraph under it is indented code, where
  `remark-gfm` makes them one node.

To get the §5.2 blocks in every one of these cases, pass the named exports a tree
parsed without `remark-gfm`. `tree-vectors.test.js` pins the join and each limit.

## Layout

```
src/
  attach.js     §5.2 tree attachment: mdast -> the core's content-block list
                (the only genuinely new logic), + the public `attach` view
  lint.js       lint / diff / resolve over the tree, each delegating to the
                core's block-level functions (single-sourced algorithms)
  serialize.js  drift-only serialize hash (NON-normative; see below)
  plugin.js     the unified plugin (vfile messages, file.data.stay, options)
  frontmatter.js  §5 leading-frontmatter span, by source offsets (see below)
  index.js      public API
test/
  parity.test.js        the shared corpus (conformance/) through the tree,
                        asserting tree == string core on the §5.2-agreeing subset
  tree-vectors.test.js  the §5.2-only tier (conformance/tree/) + the two
                        intended divergences + the byte-order mark, definition
                        runs, and the GFM table join and its limits
  plugin.test.js        plugin behaviour (annotate / lint / baseline / fail / mdx)
  transform-safety.test.js  intra-pipeline §11: a dropped stay is caught and
                            fatal under `fail`; a survivor still resolves
examples/
  transform-safety.mjs  runnable transform-safety demo (see structural wins above)
```

## Public API

Default export: the `remarkStay` unified plugin.

```js
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkStay from "remark-stay";
import { VFile } from "vfile";

const proc = unified()
  .use(remarkParse)
  .use(remarkStay, { mode: "both", mdx: false, baseline: priorSource, fail: false });

const file = new VFile({ value: markdown });
await proc.run(proc.parse(markdown), file); // .run(), not .process(); inspecting needs no stringifier

file.data.stay; // { stays: [{ id, hash, drift, line, blockType }], findings, diff?, resolutions? }
file.messages;  // MALFORMED_MARKER / ORPHAN_MARKER / DUPLICATE_ID / HASH_DRIFT / DROPPED_ID / RELOCATED_ID ...
```

> Use `.run()` to inspect `file.data.stay`. To serialize the pipeline's Markdown,
> add `.use(remarkStringify)` and call `.process()`. The annotation remains in
> `file.data.stay`; annotate mode does not add marker comments to the Markdown.

Options: `mode` (`'lint' | 'annotate' | 'both'`, default `both`), `mdx` (detect
`{/* stay: */}` expression nodes; needs `remark-mdx` upstream), `baseline` (a
prior Markdown string or `{ tree, source }`, runs the §11 diff + §9.1 ladder),
`fail` (mark error-level findings fatal to gate a build).

Named exports (tree building blocks; each takes `(tree, source)` where `source`
is the exact Markdown the tree was parsed from):

`attach`, `extractBlocks`, `lintTree`, `diffTrees`, `anchorsFromTree`,
`resolveTree`, `serializeHash`, `sortFindings`, `bodyHash`.

## Hashing: source-slice is normative, serialize is drift-only

Two ways to get a block's body from the tree:

- **Source-slice (normative):** slice the original source by the node's
  `position` offsets, cut the marker spans, hash with the core's `bodyHash`. This
  is **byte-identical to the string core's digest** on the §5.2-agreeing subset ,
  the cross-implementation §8 parity guarantee. SPEC.md §3.3 (v1.5) made the two
  agree on a fence and §3.5 (v1.12) on a closed inline span, so marker-shaped text
  in either is left in the body by both. One exception is a span §3.5's scan
  stops short of or leaves live (a `|` in it, `{=html}` after it, a `<` or open `[`
  before it): the tree reads code there and the string core a marker. Both
  behaviours are pinned in `conformance/`. A marker in a link title is another: text
  here, a marker to the string core. Used for annotate/lint.
- **Serialize (`serializeHash`, drift-only):** after a transform mutates the tree
  (positions stale), re-serialize the node and hash that. remark's serializer
  normalizes syntax (setext -> ATX headings, fence info, bullet style), so this is
  **not** the cross-impl digest , only a "did this block drift in the pipeline?"
  signal. Never use it for conformance.

## Running the tests

Requires Node >= 22.

```sh
npm install
node --test          # or: npm test
```

> Pass no path argument: `node --test` auto-discovers `test/*.test.js` (a bare
> directory arg is not expanded on Node 22).

`remark-gfm` is a **devDependency**: the tree tier runs every vector with and
without it. The published package does not depend on it.

`remark-frontmatter` is a **devDependency**, used by two tests: one proves the
frontmatter span is recognized identically with and without the plugin, the other
pins the documented corner where the plugin's more permissive rule keeps a span §5
rejects. Both skip when it is absent, so the suite passes either way and the
published package still depends on it in no form.

In this working copy `markstay` resolves to `file:../js`, so the adapter is tested
against the local core rather than the last published one , which is the point of
keeping the two side by side. The published package depends on a released `markstay`
range instead.

## Conformance: the third sentinel

`parity.test.js` feeds the shared corpus (`conformance/`, `spec/` + `gen/`)
through the tree adapter and asserts its blocks, findings, hashes, diffs,
anchors, and resolutions equal the string core's on the §5.2-agreeing subset
(MDX vectors go through the `remark-mdx` pipeline). It joins the Python
reference and the JS core
([`markstay`](https://github.com/markstaymd/markstay-core)) as the third
cross-impl regression sentinel: any change that breaks agreement fails one of the
three.

**This is a category-routed parity harness, not a full corpus runner**, and the
difference is asserted rather than left to whatever the loader happens to pick
up. It routes the categories whose comparison is tree-shaped and leaves marker
grammar, hashing, minting, staged check and the write path to the local core and
the four full runners:

| category | records | skipped | why it routes here |
|----------|--------:|--------:|--------------------|
| parse    | 109 | 38 | blocks, and the same records again for source-slice hash parity |
| lint     | 28 |  1 | findings, in order |
| diff     | 80 |  1 | §11 regeneration diff |
| anchors  |  4 |  0 | §9 selector STORAGE, which no resolution can see |
| resolve  | 59 |  0 | the §9.1 ladder |

280 unique core records. `anchors` earns its place for the reason the string
runners give it one: a producer that stored whole neighbour blocks, or that
anchored a `subhash` marker, resolves identically to a conforming one on every
resolve vector, because both sides window and filter at match time. Only the
storage comparison catches it.

The optional `rows` and `items` profiles (SPEC.md §5.6 table-row identity, §5.5
list-item recovery) are not routed here and this adapter does not advertise them: §16 keeps child segmentation optional and
only the Python reference implements it.

A corpus vector is skipped there when it holds a **thematic break touching
content** (`---` / `Title` / `---` and friends), which is outside §5's stated
agreement subset for a reason that has nothing to do with lists or fences:
blank-line segmentation cannot see that the `---` is its own block. Those vectors
exist to pin the guards on the frontmatter rule across the three string
implementations, so the skip is by predicate, not by a list of names that would go
stale. A recognized frontmatter span is cut before the predicate runs, since both
segmenters skip it and therefore do agree on it.

The **§5.2-only tier** (`conformance/tree/`) is run by every tool with a §5.2
segmenter: this adapter and the Python reference's tree mode, which reach the same
blocks from two different parsers. The runners of the core corpus would fail it by
design. It pins both segmenters and their relationship on the cases where the tree adds
value, and here the tree side is checked twice, with and without `remark-gfm` loaded:

| vector | relation | what it pins |
|--------|----------|--------------|
| loose-list-one-block        | diverges | tree binds the whole loose list; baseline splits per item |
| blank-line-fence-one-block  | diverges | tree keeps the fence whole; baseline splits at the blank line |
| marker-in-fence-ignored     | agrees   | neither segmenter reads a comment inside a fenced code block as a marker (§3.3) |
| marker-in-inline-code-ignored | agrees | neither segmenter reads a comment inside a closed inline `` `code` `` span as a marker (§3.5) |
| blockquote-internal-blank   | agrees   | a `>`-prefixed line isn't blank, so §5.2 adds nothing here |
| frontmatter-skipped         | agrees   | leading YAML metadata is not a block in either segmenter |
| frontmatter-dots-closer-straddle | agrees | a node straddling a `...` closer keeps its content half |
| frontmatter-marker-after-fence-is-an-orphan | agrees | a pre-existing frontmatter marker fails loudly, not silently |
| leading-thematic-break-not-frontmatter | agrees | a blank line in the payload means it was never frontmatter |
| setext-heading-under-leading-break | diverges | not frontmatter either; they then split for the ordinary §5-vs-§5.2 reason |
| byte-order-mark-keeps-every-stay | agrees | a leading U+FEFF is in no block, and every stay is still read (§5.7) |
| table-glued-to-a-paragraph-is-one-block | agrees | prose with a table on the next line is one block, with or without `remark-gfm` (§5.6) |
| definition-single-is-a-block | agrees | a link reference definition is content, and takes the marker under it |
| definition-run-of-two-is-one-block | agrees | definitions on consecutive lines are one block |
| definition-run-continues-across-a-marker | agrees | a marker between two binds to the whole run |
| definition-run-continues-across-a-two-line-marker | agrees | so does one with a line ending in a quoted value |
| definition-run-ends-at-a-blank-line-inside-a-marker | diverges | a blank line ends the run even there |
| definition-run-ends-at-a-comment-that-is-not-a-marker | diverges | such a comment is a block of its own |
| definition-glued-to-a-paragraph-below | diverges | two blocks; the baseline reads one |
| definition-glued-above-a-setext-heading | diverges | the heading's block starts under the definition |
| definition-glued-under-a-heading | diverges | the definition takes the marker, not the heading |
| definition-runs-with-a-blank-line-between-are-two | agrees | each run has its own stay |
| definition-inside-a-quote-belongs-to-the-quote | diverges | it is no part of the run above it |
| definition-inside-a-list-belongs-to-the-list | diverges | the list stays one block |
| definition-with-a-repeated-label-is-in-the-run | agrees | it defines nothing and is still a definition |
| definition-with-a-title-on-the-next-line | agrees | a definition runs to the end of its title |
| definition-line-with-a-marker-on-it-is-a-paragraph | diverges | a marker on the definition's own line destroys it |

The intended divergence from the string core (source-slice vs serialize hash) also
has a dedicated assertion in `tree-vectors.test.js`, which pins the fenced case as
an *agreement* too, alongside regressions for the mixed-HTML-block case and the
positionless-node guard. A marker-shaped string in a closed inline code span is
content to both segmenters (§3.5). Where §3.5's line scan stops short of a span a
CommonMark parser would close (a span followed by `{=html}` or holding a `|`, a
backtick inside a marker, a `<` before the span, a reference definition or a link
label left open, an HTML block), the string core can read a marker the tree reads
as code, and around an HTML block the two draw different blocks. Those shared
vectors carry `relation: "diverges"`, and the harness verifies each one, for
`parse` by blocks and for `lint` by findings, where a marked vector also pins the
tree's own findings as `treeFindings`.

## License

MIT

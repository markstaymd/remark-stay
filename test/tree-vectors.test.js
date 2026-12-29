// The §5.2 tree-only conformance tier (conformance/tree/) plus the two intended
// divergences from the string core. Every tool with a §5.2 segmenter runs it: this
// adapter and the Python reference's tree mode. The vectors deliberately differ from
// blank-line segmentation, so the runners of the core corpus (spec/ + gen/) never see
// them. Each vector pins both segmenters and their relationship, so a regression in
// either is caught.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";

import { bodyHash, lintDiff, lintDocument, stamp } from "markstay";
import { extractBlocks, attach } from "../src/attach.js";
import { anchorsFromTree, diffTrees, lintTree, resolveTree } from "../src/lint.js";
import { serializeHash } from "../src/serialize.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const TREE_DIR = resolve(HERE, "../conformance/tree");
const proc = unified().use(remarkParse);
const withGfm = unified().use(remarkParse).use(remarkGfm);

const blockShape = (b) => ({
  content: b.content,
  index: b.index,
  ids: b.markers.map((m) => m.id),
  line: b.line,
  orphan: b.index === -1,
});

function treeVectorFiles() {
  return readdirSync(TREE_DIR)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => JSON.parse(readFileSync(join(TREE_DIR, n), "utf8")));
}

const files = treeVectorFiles();
assert.ok(files.length > 0, "no §5.2 vectors found under conformance/tree/");

for (const data of files) {
  test(`tree:${data.category}`, async (t) => {
    for (const v of data.vectors) {
      await t.test(`${v.name} (${v.relation})`, () => {
        const treeBlocks = extractBlocks(proc.parse(v.doc), v.doc).map(blockShape);
        const gfmBlocks = extractBlocks(withGfm.parse(v.doc), v.doc).map(blockShape);
        const stringBlocks = lintDocument(v.doc).blocks.map(blockShape);

        // The tree adapter must produce the pinned §5.2 segmentation.
        assert.deepEqual(treeBlocks, v.treeBlocks, "tree blocks");
        // GFM tables in the parser do not change which block is selected (§5.6).
        assert.deepEqual(gfmBlocks, v.treeBlocks, "tree blocks with remark-gfm loaded");
        // The blank-line baseline must produce the pinned (divergent or agreeing)
        // segmentation, so the relationship is characterized, not assumed.
        assert.deepEqual(stringBlocks, v.stringBlocks, "string-core blocks");

        const same = JSON.stringify(treeBlocks) === JSON.stringify(stringBlocks);
        if (v.relation === "diverges") assert.ok(!same, "expected the two segmenters to diverge");
        else assert.ok(same, "expected the two segmenters to agree");
      });
    }
  });
}

// --- Agreement (was divergence 1 until v1.5): a marker-shaped comment inside a
//     fence is not a stay, under either segmenter. The tree got this for free
//     (the comment is part of the `code` node's literal value); SPEC.md §3.3 now
//     requires it of the string core too, from a line-based fence mask.
test("agreement: marker inside a fence yields no stay, in both views", () => {
  const doc = "```\n<!-- stay:x -->\n```\n";
  assert.deepEqual(attach(proc.parse(doc), doc), [], "no stays in a fence");
  assert.deepEqual(
    lintDocument(doc).blocks.flatMap((b) => b.markers.map((m) => m.id)),
    [],
    "string core honours §3.3"
  );
});

// --- Regression: an HTML block that mixes content and a marker is a content
//     block carrying that marker, not an orphan (mdast merges them into one
//     `html` node; a naive "any html node with a marker is marker-only" drops the
//     content). Must agree with the string core on this agreeing-subset case.
test("mixed html block: content + marker is a content block, matches the string core", () => {
  for (const doc of ["<div>hello</div>\n<!-- stay:x -->\n", "<div><!-- stay:x --></div>\n"]) {
    const shape = (b) => ({ content: b.content, index: b.index, ids: b.markers.map((m) => m.id) });
    const tree = extractBlocks(proc.parse(doc), doc).map(shape);
    const string = lintDocument(doc).blocks.map(shape);
    assert.deepEqual(tree, string, `mixed html: ${JSON.stringify(doc)}`);
    assert.equal(tree[0].index, 0, "is a content block, not an orphan");
    assert.deepEqual(tree[0].ids, ["x"], "carries the marker");
  }
});

// --- Regression: a positionless node fails closed (source-slice hashing needs
//     offsets; silently dropping it would hide stays).
test("positionless node throws (fail closed)", () => {
  const tree = { type: "root", children: [{ type: "paragraph", children: [] }] }; // no position
  assert.throws(() => extractBlocks(tree, "whatever"), /has no position/);
});

// --- Intended divergence 2: source-slice (normative) vs serialize (drift-only).
test("divergence: serialize hash differs from source-slice hash; source-slice matches the core", () => {
  // remark renormalizes a setext heading to ATX on serialize, so the serialize
  // hash drifts from the source-slice hash. The source-slice hash is the one that
  // equals the string core's digest (cross-impl parity), which is why it is
  // normative and serialize is drift-only.
  const doc = "Title\n=====\n";
  const node = proc.parse(doc).children[0];
  const slice = doc.slice(node.position.start.offset, node.position.end.offset);

  const sourceSlice = bodyHash(slice);
  const serialized = serializeHash(node);
  assert.notEqual(sourceSlice, serialized, "serialize must drift from source-slice here");

  // Source-slice equals the string core's hash of the same body (the §8 parity
  // guarantee); serialize does not.
  const coreHash = bodyHash(lintDocument(doc).blocks[0].content);
  assert.equal(sourceSlice, coreHash, "source-slice hash equals the string core");
  assert.notEqual(serialized, coreHash, "serialize hash is not the cross-impl digest");
});

// --- serializeHash strips markers (§8): an inline-trailing marker that toMarkdown
//     re-emits must not change the digest vs the marker-free body.
test("serializeHash strips inline markers (§8 body, not the raw serialization)", () => {
  const doc = "Body text. <!-- stay:x -->\n";
  const para = proc.parse(doc).children[0];
  assert.equal(serializeHash(para), bodyHash("Body text."), "marker excluded from the hash");
});

// --- leading YAML frontmatter (SPEC.md §5) is excluded by SOURCE span ---------
//
// The adapter must not depend on `remark-frontmatter` being in the pipeline: with
// it, the metadata is one `yaml` node; without it, the same bytes are a
// thematicBreak plus a setext heading. Both fall inside the same source span, so
// both are dropped and the two pipelines agree with each other and with the string
// core. `remark-frontmatter` is a devDependency here and the test skips without it,
// so the published package needs no peer dependency on it.

const frontmatterPlugin = await import("remark-frontmatter").then(
  (m) => m.default,
  () => null
);

test("frontmatter: the same blocks with and without remark-frontmatter", { skip: !frontmatterPlugin && "remark-frontmatter not installed" }, () => {
  const withFm = unified().use(remarkParse).use(frontmatterPlugin, ["yaml"]);
  for (const doc of [
    "---\nstatus: active\nowner: tim\n---\n\n# Heading\n\nBody para.\n",
    "---\ntitle: t\n---\n# Heading\n\nBody.\n",
    "---\ntitle: t\n...\nBody.\n", // `...` closer: the plugin does not match, we do
    "---\nkey: v\n---\n<!-- stay:x -->\n\nBody.\n",
  ]) {
    const plain = extractBlocks(proc.parse(doc), doc).map(blockShape);
    const plugged = extractBlocks(withFm.parse(doc), doc).map(blockShape);
    const string = lintDocument(doc).blocks.map(blockShape);
    assert.deepEqual(plugged, plain, `plugin-independent: ${JSON.stringify(doc)}`);
    assert.deepEqual(plain, string, `matches the string core: ${JSON.stringify(doc)}`);
  }
});

test("frontmatter: a span only remark-frontmatter accepts stays a content block", { skip: !frontmatterPlugin && "remark-frontmatter not installed" }, () => {
  // The documented corner. `remark-frontmatter` is more permissive than SPEC.md §5:
  // it accepts a payload containing a blank line, which the conservative rule
  // rejects (that rule is what stops two thematic breaks around a paragraph from
  // swallowing the paragraph). With the plugin loaded such a span parses as one
  // `yaml` node, and since it is not a frontmatter span by §5 the adapter keeps it
  // as an ordinary content block. Nothing is lost; the segmentation differs from
  // the string core, exactly as it does for any other node the parser groups
  // differently. Pinned so the behaviour is characterized rather than discovered.
  const doc = "---\n\nIntro paragraph.\n\n---\n\nBody.\n";
  const withFm = unified().use(remarkParse).use(frontmatterPlugin, ["yaml"]);
  const plugged = extractBlocks(withFm.parse(doc), doc).map(blockShape);
  const string = lintDocument(doc).blocks.map(blockShape);

  assert.equal(plugged.length, 2, "the plugin folds the whole span into one yaml node");
  assert.ok(plugged[0].content.includes("Intro paragraph."), "content is kept, not dropped");
  assert.notDeepEqual(plugged, string, "and it therefore differs from the string core");
});

test("frontmatter: a fence opened in the payload straddles past a blank line", () => {
  // Found by external review. A code fence opened INSIDE the payload is not closed
  // by the `---`, so the code node runs past the closing fence AND past the blank
  // line after it (fences do not end at blank lines). The surviving content then
  // does not start on `endLine + 1`, and a clamp that assumed it did reported the
  // blank line's number. The string core blanks lines 1-5 and reports `# H` at
  // line 7; the adapter must say 7 too.
  const doc = "---\nkey: v\n```\ncode\n---\n\n# H\n";
  const tree = extractBlocks(proc.parse(doc), doc).map(blockShape);
  const string = lintDocument(doc).blocks.map(blockShape);
  assert.deepEqual(tree, string, "clamped line matches the string core");
  assert.equal(tree.length, 1);
  assert.equal(tree[0].content, "# H");
  assert.equal(tree[0].line, 7);
});

test("frontmatter: blank lines after the closing fence are counted once, for block and marker", () => {
  const lines = (blocks) => blocks.map((b) => [b.content, b.line, b.markers.map((m) => m.line)]);
  for (const doc of [
    "---\nkey: v\n```\ncode\n---\n\n\n# H\n",
    "---\nkey: v\n<!--\n...\n\n\n<!-- stay:x -->\n",
    "---\nkey: v\n<!--\n...\n\n\nText. <!-- stay:x -->\n",
  ]) {
    const blocks = extractBlocks(proc.parse(doc), doc);
    assert.deepEqual(lines(blocks), lines(lintDocument(doc).blocks), JSON.stringify(doc));
  }
});

test("frontmatter: a straddling node keeps the half after the closing fence", () => {
  // Regression guard for the clamp: dropping the whole node would silently destroy
  // `Body.`, which is the failure mode the §5 rule is written to avoid.
  const doc = "---\ntitle: t\n...\nBody.\n";
  const blocks = extractBlocks(proc.parse(doc), doc);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].content, "Body.");
  assert.equal(blocks[0].line, 4);
});

// --- A leading byte-order mark (SPEC.md §5.7, v1.13) --------------------------
//
// It is not part of the document. micromark drops one and counts offsets from after it,
// and the string core sets one aside, so the core is the oracle here.

const BOM = "\uFEFF";
const treeShape = (doc, parsed = doc) => extractBlocks(proc.parse(parsed), doc).map(blockShape);
const coreShape = (doc) => lintDocument(doc).blocks.map(blockShape);

test("byte-order mark: a stamped document verifies, and no hash covers the mark", () => {
  const doc = BOM + "Prose one.\n\nProse two.\n";
  const stamped = stamp(doc).text;
  assert.ok(stamped.startsWith(BOM));
  const { blocks, findings } = lintTree(proc.parse(stamped), stamped);
  assert.deepEqual(findings, []);
  assert.equal(blocks.flatMap((b) => b.markers).length, 2);
  assert.equal(blocks[0].markers[0].hash, bodyHash("Prose one.", 12));

  const anchors = anchorsFromTree(proc.parse(stamped), stamped);
  const verdicts = Object.values(resolveTree(anchors, proc.parse(doc), doc));
  assert.deepEqual(verdicts.map((v) => [v.method, v.target]), [["hash", 0], ["hash", 1]]);
});

test("byte-order mark: the blocks match the string core", () => {
  for (const body of [
    "One\r\ntwo. <!-- stay:a -->\r\n\r\nThree.\r\n<!-- stay:b -->\r\n",
    "One\rtwo. <!-- stay:a -->\r\rThree.\r<!-- stay:b -->\r",
    "# H <!-- stay:h -->\n\n- a\n- b\n<!-- stay:l -->\n",
    "<div>x</div>\n<!-- stay:d -->\n",
    "   Indented. <!-- stay:a -->\n",
    "    code\n\nText.\n",
    "\n# H\n\nText.\n",
    "[a]: /u\n[b]: /v\n<!-- stay:d -->\n",
    "```\n<!-- stay:q -->\n```\n<!-- stay:f -->\n",
    "---\ntitle: t\n---\n<!-- stay:x -->\n\nBody.\n",
    "---\r\ntitle: t\r\n...\r\nBody. <!-- stay:x -->\r\n",
    // Nothing but the mark is no block, and a marker with no content is an orphan.
    "",
    "\n\nText.\n",
    "<!-- stay:a -->\nText.\n",
    "<!-- stay:a -->\n\nText.\n",
    "\n\n<!-- stay:a -->\n\nText.\n",
    // Only one mark is set aside, and what the second hides stays hidden.
    BOM + "Text. <!-- stay:a -->\n",
    BOM + "```\nText.\n<!-- stay:a -->\n",
  ]) {
    const doc = BOM + body;
    assert.deepEqual(treeShape(doc), coreShape(doc), JSON.stringify(doc));
    if (!body.startsWith(BOM)) assert.deepEqual(treeShape(doc), treeShape(body), JSON.stringify(doc));
  }
});

test("byte-order mark: a U+FEFF that is not at the start is ordinary text", () => {
  for (const doc of [
    `One.\n\n${BOM}Two. <!-- stay:b -->\n\nThree. <!-- stay:c -->\n`,
    `\n${BOM}One. <!-- stay:a -->\n`,
    `On${BOM}e. <!-- stay:a -->\n`,
  ]) {
    assert.deepEqual(treeShape(doc), coreShape(doc), JSON.stringify(doc));
    assert.ok(treeShape(doc).some((b) => b.content.includes(BOM)));
  }
});

test("byte-order mark: the tree may come from text without it", () => {
  const bare = "# H\n<!-- stay:h -->\n\nText. <!-- stay:t -->\n";
  const marked = BOM + bare;
  const expected = coreShape(bare);
  assert.deepEqual(treeShape(bare), expected, "no mark anywhere");
  assert.deepEqual(treeShape(bare, marked), expected, "parsed with, sliced without");
  assert.deepEqual(treeShape(marked, bare), expected, "parsed without, sliced with");
  assert.deepEqual(treeShape(marked), expected);
  assert.deepEqual(treeShape(BOM + marked), coreShape(BOM + marked), "two marks, as a string");
});

test("byte-order mark: a tree that lost two marks is refused", () => {
  // A decoder drops one and the parser another. The tree then has a fence on line 1,
  // and `x` in it, where the document has a paragraph and `x` is its stay.
  const doc = `${BOM}${BOM}\`\`\`\nText.\n<!-- stay:x -->\n`;
  const decoded = doc.slice(1);
  assert.deepEqual(treeShape(doc).map((b) => b.ids), [["x"]]);
  const snap = { tree: proc.parse(decoded), source: doc };
  assert.equal(snap.tree.children[0].type, "code");
  for (const read of [
    () => extractBlocks(snap.tree, doc),
    () => attach(snap.tree, doc),
    () => lintTree(snap.tree, doc),
    () => anchorsFromTree(snap.tree, doc),
    () => resolveTree([], snap.tree, doc),
    () => diffTrees(snap, { tree: proc.parse(doc), source: doc }),
    () => diffTrees({ tree: proc.parse(doc), source: doc }, snap),
  ]) {
    assert.throws(read, (e) => e instanceof TypeError && /two byte-order marks/.test(e.message));
  }
  // The marks alone, and marks that open text of any shape, are told apart the same way.
  for (const tail of ["", "\n", "Text.", "Text.\r\n\r\n", "\t- a\0\n"]) {
    const twice = BOM + BOM + tail;
    assert.throws(() => treeShape(twice, BOM + tail), TypeError, JSON.stringify(tail));
    assert.deepEqual(treeShape(twice), coreShape(twice), JSON.stringify(tail));
  }
});

test("byte-order mark: the diff reads the first block as the string core does", () => {
  const snap = (source) => ({ tree: proc.parse(source), source });
  const row = (f) => [f.level, f.code, f.id];
  for (const list of [
    "- a <!-- stay:A -->\n",
    "\n- a <!-- stay:A -->\n",
    "Intro.\n\n- a <!-- stay:A -->\n",
    // The list is the content half of a node that straddles the frontmatter.
    "---\nk: v\n...\n2. a <!-- stay:A -->\n",
  ]) {
    for (const [b, a] of [["", ""], [BOM, BOM], [BOM, ""], ["", BOM]]) {
      const before = b + list;
      const after = a + list.replace("stay:A ", "stay:A subhash=sha256:aa ");
      const got = diffTrees(snap(before), snap(after)).map(row);
      assert.deepEqual(got, [["warn", "ADOPTED_ID", "A"]], JSON.stringify([before, after]));
      assert.deepEqual(got, lintDiff(before, after).map(row));
    }
  }
});

// --- Link reference definitions (SPEC.md §5.2, v1.13) -------------------------
//
// A run of them is one block. The tree tier pins the shapes every parser reads alike;
// these are the ones only this adapter or only this parser has.

const withMdx = unified().use(remarkParse).use(remarkMdx);
const rows = (blocks) => blocks.map((b) => [b.content, b.line, b.markers.map((m) => m.id)]);
const defRows = (doc, p = proc, opts = {}) => rows(extractBlocks(p.parse(doc), doc, opts));

test("definitions: a run names every node it covers, the marker nodes inside it included", () => {
  const doc = "[a]: /u\n<!-- stay:in -->\n[b]: /v\n<!-- stay:after -->\n\nProse.\n";
  const tree = proc.parse(doc);
  const [a, inside, b, after, prose] = tree.children;
  assert.deepEqual([a, inside, b, after, prose].map((n) => n.type), [
    "definition", "html", "definition", "html", "paragraph",
  ]);
  const [run, rest] = extractBlocks(tree, doc);
  assert.equal(run.node, a, "a node of the caller's own tree, not a copy");
  assert.deepEqual(run.nodes, [a, inside, b]);
  assert.deepEqual(rest.nodes, [prose]);
  assert.deepEqual(attach(tree, doc).map((s) => [s.id, s.blockNode, s.markerLine]), [
    ["in", a, 2],
    ["after", a, 4],
  ]);
});

test("definitions: line endings, indentation and marker layout do not end a run", () => {
  for (const lf of [
    "[a]: /u\n[b]: /v\n<!-- stay:d -->\n",
    "[a]: /u  \n   [b]: /v\n<!-- stay:d -->\n",
    "[a]: /u\n  <!-- stay:d -->  \n[b]: /v\n",
    "[a]: /u\n<!-- stay:d --><!-- stay:e -->\n<!-- stay:f -->\n[b]: /v\n",
    "<!-- stay:d -->\n[a]: /u\n[b]: /v\n",
    "---\nk: v\n---\n[a]: /u\n[b]: /v\n<!-- stay:d -->\n",
  ]) {
    for (const doc of [lf, lf.replace(/\n/g, "\r\n"), lf.replace(/\n/g, "\r")]) {
      assert.deepEqual(treeShape(doc), coreShape(doc), JSON.stringify(doc));
      assert.equal(treeShape(doc).length, 1, JSON.stringify(doc));
    }
  }
});

test("definitions: a line that is not all marker text ends the run", () => {
  for (const line of ["<!-- stay:d --> x", "<!-- stay:d=1 -->", "<!-- note --><!-- stay:d -->", "<b>"]) {
    const doc = `[a]: /u\n${line}\n\n[b]: /v\n`;
    assert.equal(treeShape(doc).filter((b) => b.content.startsWith("[")).length, 2, line);
    const glued = `[a]: /u\n${line}\n[b]: /v\n`;
    assert.equal(treeShape(glued)[0].content, "[a]: /u", line);
  }
  // Two marker lines with a blank one between them, and one marker holding one.
  for (const between of ["<!-- stay:d -->\n\n<!-- stay:e -->", '<!-- stay:d n="1\n \n2" -->']) {
    assert.equal(treeShape(`[a]: /u\n${between}\n[b]: /v\n`).length, 2, between);
  }
});

test("definitions: a marker inside a title is text of the definition", () => {
  // The string core's line scan reads the same titles as live markers.
  const one = '[a]: /u "<!-- stay:x -->"\n<!-- stay:t -->\n';
  assert.deepEqual(defRows(one), [['[a]: /u "<!-- stay:x -->"', 1, ["t"]]]);
  assert.deepEqual(rows(lintDocument(one).blocks), [['[a]: /u ""', 1, ["x", "t"]]]);

  const next = '[a]: /u\n"<!-- stay:x -->"\n<!-- stay:t -->\n[b]: /v\n';
  assert.deepEqual(defRows(next), [['[a]: /u\n"<!-- stay:x -->"\n\n[b]: /v', 1, ["t"]]]);
  assert.deepEqual(rows(lintDocument(next).blocks), [['[a]: /u\n""\n\n[b]: /v', 1, ["x", "t"]]]);
});

test("a marker inside a link title is text here and live to the line scan (SPEC.md §5.4)", () => {
  const link = 'See [a](/u "<!-- stay:x -->").\n<!-- stay:t -->\n';
  assert.deepEqual(defRows(link), [['See [a](/u "<!-- stay:x -->").', 1, ["t"]]]);
  assert.deepEqual(rows(lintDocument(link).blocks), [['See [a](/u "").', 1, ["x", "t"]]]);
});

test("definitions: an MDX marker continues a run only where it is a marker", () => {
  const doc = "[a]: /u\n{/* stay:d */}\n[b]: /v\n";
  const on = { mdx: true };
  assert.deepEqual(defRows(doc, withMdx, on), [["[a]: /u\n\n[b]: /v", 1, ["d"]]]);
  assert.deepEqual(defRows(doc, withMdx, on), rows(lintDocument(doc).blocks));

  // `mdx` off, with the plugin loaded: an expression this adapter was told not to read.
  assert.deepEqual(defRows(doc, withMdx), [
    ["[a]: /u", 1, []], ["{/* stay:d */}", 2, []], ["[b]: /v", 3, []],
  ]);
  // Without it, the line opens a paragraph, and a definition cannot interrupt one.
  assert.deepEqual(defRows(doc), [["[a]: /u", 1, []], ["{/* stay:d */}\n[b]: /v", 2, []]]);

  assert.equal(defRows('[a]: /u\n{/* stay:d n="1\n\n2" */}\n[b]: /v\n', withMdx, on).length, 2);
  assert.equal(defRows("[a]: /u\n{/* note */}\n[b]: /v\n", withMdx, on).length, 3);
});

test("definitions: a marker indented four spaces under one opens a paragraph", () => {
  // Indented code cannot follow a definition directly, because the line may still be
  // its title. It is not, so the line and the definition below it are one paragraph.
  const doc = "[a]: /u\n    <!-- stay:d -->\n[b]: /v\n";
  assert.deepEqual(proc.parse(doc).children.map((n) => n.type), ["definition", "paragraph"]);
  assert.deepEqual(defRows(doc), [["[a]: /u", 1, []], ["[b]: /v", 2, ["d"]]]);
});

test("definitions: one appended under a run's marker widens the stay, and is reported", () => {
  const before = `[a]: /u\n<!-- stay:d hash=sha256:${bodyHash("[a]: /u", 12)} -->\n`;
  const after = `${before}[b]: /v\n`;
  const snap = (source) => ({ tree: proc.parse(source), source });
  assert.deepEqual(lintTree(proc.parse(before), before).findings, []);
  assert.deepEqual(defRows(after), [["[a]: /u\n\n[b]: /v", 1, ["d"]]]);
  const codes = (findings) => findings.map((f) => [f.level, f.code, f.id]);
  assert.deepEqual(codes(diffTrees(snap(before), snap(after))), [["warn", "HASH_DRIFT", "d"]]);
  assert.deepEqual(codes(lintTree(proc.parse(after), after).findings), [["warn", "HASH_DRIFT", "d"]]);
});

test("definitions: a setext heading directly under a run starts after it", () => {
  // micromark gives such a heading the position of the paragraph the definitions were
  // read out of, so the node says line 1 for every document here.
  const title = "[a]: /u\n'one\ntwo'";
  for (const [run, heading, line] of [
    ["[a]: /u", "Title\n---", 2],
    ["[a]: /u", "Title\n===", 2],
    ["[a]: /u", "Two\nlines.\n---", 2],
    ["[a]: /u", "\\[b]: /v\n---", 2],
    ["[a]: /u\n[b]: /v\n[a]: /w", "Title\n---", 4],
    [title, "Title\n---", 4],
    [`${title}\n[b]:\n/v`, "'unclosed\n---", 6],
  ]) {
    const node = proc.parse(`${run}\n${heading}\n`).children.at(-1);
    assert.deepEqual([node.type, node.position.start.line], ["heading", 1]);
    for (const [head, before] of [
      ["", []],
      ["---\nk: v\n---\n", []],
      ["---\nk: v\n...\n\n", []],
      ["Prose.\n\n", [["Prose.", 1, []]]],
    ]) {
      const down = head.split("\n").length - 1;
      const lf = `${head}${run}\n  ${heading} \n<!-- stay:h -->\n\nEnd.\n`;
      const last = line + down + heading.split("\n").length + 2;
      const want = [...before, [run, 1 + down, []], [heading, line + down, ["h"]], ["End.", last, []]];
      for (const eol of ["\n", "\r\n", "\r"]) {
        for (const mark of ["", BOM]) {
          const doc = mark + lf.replace(/\n/g, eol);
          assert.deepEqual(defRows(doc), want, JSON.stringify(doc));
          const [stay] = attach(proc.parse(doc), doc);
          assert.deepEqual([stay.id, stay.blockNode.type, stay.blockNodes.length], ["h", "heading", 1]);
        }
      }
    }
  }
});

test("definitions: a heading under a run keeps its own stay, hash and drift", () => {
  const hash = (body) => bodyHash(body, 12);
  const doc = (def, title) =>
    `${def}\n${title} <!-- stay:in hash=sha256:${hash("Title\n---")} -->\n---\n` +
    `<!-- stay:under hash=sha256:${hash("Title\n---")} -->\n`;
  const snap = (source) => ({ tree: proc.parse(source), source });
  const codes = (findings) => findings.map((f) => [f.code, f.id]);
  const one = snap(doc("[a]: /u", "Title"));
  assert.deepEqual(lintTree(one.tree, one.source).findings, []);
  // An edit to the definition is no edit to the heading.
  const other = snap(doc("[a]: /elsewhere", "Title"));
  assert.deepEqual(diffTrees(one, other), []);
  const edited = snap(doc("[a]: /u", "Other"));
  assert.deepEqual(codes(diffTrees(one, edited)), [["HASH_DRIFT", "in"], ["HASH_DRIFT", "under"]]);
  // §16's adoption test reads the block from the same line: `2.` opens it here.
  const item = "[a]: /u\n2. x <!-- stay:A -->\n---\n";
  const child = item.replace("stay:A ", "stay:A subhash=sha256:aa ");
  assert.deepEqual(codes(diffTrees(snap(item), snap(child))), [["ADOPTED_ID", "A"]]);
  // The serialized hash is of the node alone, and never held the definition.
  const [def, heading] = one.tree.children;
  assert.equal(serializeHash(heading), bodyHash("## Title"));
  assert.equal(serializeHash(def), bodyHash("[a]: /u"));
});

test("definitions: a tree a transform reordered is not cut by the node above", () => {
  const doc = "One.\n\nTwo.\n\n[a]: /u\n";
  const tree = proc.parse(doc);
  tree.children.reverse();
  assert.deepEqual(extractBlocks(tree, doc).map((b) => b.content), ["[a]: /u", "Two.", "One."]);
});

test("definitions: two that a transform reordered are not joined", () => {
  for (const gap of ["\n", "\n\n"]) {
    const doc = `[a]: /u${gap}[b]: /v\n`;
    const tree = proc.parse(doc);
    tree.children.reverse();
    assert.deepEqual(extractBlocks(tree, doc).map((b) => b.content), ["[b]: /v", "[a]: /u"]);
  }
});

test("definitions: a node without a position still throws, wherever it is in a run", () => {
  const doc = "[a]: /u\n<!-- stay:d -->\n[b]: /v\n";
  for (const i of [0, 1, 2]) {
    const tree = proc.parse(doc);
    delete tree.children[i].position;
    assert.throws(() => extractBlocks(tree, doc), /has no position/);
  }
});

// --- GFM tables (SPEC.md §5.6): a table node is not a third segmenter ---------
//
// CommonMark has no tables, so the oracle for a tree parsed with `remark-gfm` is the
// tree parsed without it.

test("gfm: a table directly under prose gives the blocks a parse without tables gives", () => {
  const table = "| h |\n|---|\n| c |";
  for (const lf of [
    `Prose.\n${table}\n<!-- stay:t -->\n`,
    `Prose. <!-- stay:p -->\n${table}\n<!-- stay:t -->\n`,
    `Prose.\n| h |\n|---|\n| c <!-- stay:t --> |\n\nNext.\n`,
    `Prose.\n| h |\n|---|\n| c <!-- stay:r subhash=sha256:ab --> |\n<!-- stay:t -->\n`,
    `<!-- stay:lead -->\nProse.\n${table}\n\n<!-- stay:t -->\n\nNext.\n`,
    `Prose.\n${table}\n<!-- stay:t -->\nNext.\n`, // the marker is below the table, not above Next
    `# Heading\nProse,\ntwo lines.\n${table}\n# After\n`,
    `Prose.\n\n${table}\n<!-- stay:t -->\n`, // a blank line keeps the table its own block
    `<!-- stay:o -->\n${table}\n`, // so does a marker line, which is no paragraph
    `# Heading\n${table}\n<!-- stay:t -->\n`, // and a heading
    `> Quote.\n${table}\n<!-- stay:t -->\n`, // lazy: the quote holds the table's lines
    `- item\n${table}\n<!-- stay:t -->\n`,
    `---\ntitle: t\n...\nProse.\n${table}\n<!-- stay:t -->\n`, // straddles the frontmatter
  ]) {
    for (const doc of [lf, lf.replace(/\n/g, "\r\n")]) {
      const plain = extractBlocks(proc.parse(doc), doc).map(blockShape);
      const gfm = extractBlocks(withGfm.parse(doc), doc).map(blockShape);
      assert.deepEqual(gfm, plain, JSON.stringify(doc));
    }
  }
});

test("gfm: a joined block names both of its nodes, the paragraph first", () => {
  const doc = "Prose.\n| h |\n|---|\n| c |\n<!-- stay:t -->\n\nNext.\n<!-- stay:n -->\n";
  const tree = withGfm.parse(doc);
  const [prose, table, , next] = tree.children;
  const [joined, single] = attach(tree, doc);
  assert.equal(joined.blockNode, prose, "a node of the caller's own tree, not a copy");
  assert.deepEqual(joined.blockNodes, [prose, table]);
  assert.equal(single.blockNode, next);
  assert.deepEqual(single.blockNodes, [next]);

  const orphan = "<!-- stay:o -->\n";
  assert.deepEqual(attach(withGfm.parse(orphan), orphan)[0].blockNodes, []);
});

test("gfm: the join holds under MDX", () => {
  const doc = "Prose. {/* stay:p */}\n| h |\n|---|\n| c |\n\n{/* stay:t */}\n";
  const opts = { mdx: true };
  const plain = extractBlocks(unified().use(remarkParse).use(remarkMdx).parse(doc), doc, opts);
  const gfm = extractBlocks(unified().use(remarkParse).use(remarkGfm).use(remarkMdx).parse(doc), doc, opts);
  assert.deepEqual(gfm.map(blockShape), plain.map(blockShape));
  assert.deepEqual(gfm.map(blockShape)[0].ids, ["p", "t"]);
});

test("gfm: the diff reads a joined block to the table's end", () => {
  // §16's in-place adoption test looks the marker up in the block that holds its
  // line, which here is a table row under prose. (That test refuses a row led by `|`.)
  const before = "---\ntitle: v\n...\n2. item\nh | i\n--|--\nc | d <!-- stay:A -->\n";
  const after = before.replace("stay:A ", "stay:A subhash=sha256:aa ");
  const codes = (p) =>
    diffTrees({ tree: p.parse(before), source: before }, { tree: p.parse(after), source: after }).map(
      (f) => [f.level, f.code, f.id]
    );
  assert.deepEqual(codes(proc), [["warn", "ADOPTED_ID", "A"]]);
  assert.deepEqual(codes(withGfm), codes(proc));
});

test("gfm: a line touching a table from below can still split the block", () => {
  // The documented limits, here and in the two tests below. Pinned so that a change is
  // a decision: only a parse without the plugin settles them.
  const table = "| h |\n|---|\n| c |\n";
  for (const [doc, nodes] of [
    [`${table}---\n<!-- stay:t -->\n`, ["table", "thematicBreak"]],
    [`${table}    indented\n<!-- stay:t -->\n`, ["table", "code"]],
    [`${table}2. two\n<!-- stay:t -->\n`, ["table", "list"]],
    [`${table}<b>\n<!-- stay:t -->\n`, ["table", "html"]],
    ["> | h |\n> |---|\n> | c |\nlazy\n<!-- stay:t -->\n", ["blockquote", "paragraph"]],
  ]) {
    const plain = extractBlocks(proc.parse(doc), doc).map(blockShape);
    assert.deepEqual(plain.map((b) => b.ids), [["t"]], `without: ${JSON.stringify(doc)}`);
    const split = extractBlocks(withGfm.parse(doc), doc);
    assert.deepEqual(split.map((b) => b.node.type), nodes, `with: ${JSON.stringify(doc)}`);
    assert.deepEqual(split.map(blockShape).map((b) => b.ids), [[], ["t"]], "binds to the last node");
  }
});

test("gfm: a setext underline in a table and a footnote definition hold two blocks as one", () => {
  for (const doc of ["| h |\n|---|\n===\n| c |\n", "[^1]: A note.\n\n    More.\n"]) {
    assert.equal(extractBlocks(proc.parse(doc), doc).length, 2, `without: ${JSON.stringify(doc)}`);
    assert.equal(extractBlocks(withGfm.parse(doc), doc).length, 1, `with: ${JSON.stringify(doc)}`);
  }
});

test("gfm: inline syntax cut by a cell or row edge changes which comments are markers", () => {
  // Marker recognition, not segmentation: GFM splits rows and cells before it reads
  // inline syntax, so this holds for a table on its own as well.
  const head = "| h | i |\n|---|---|\n";
  const ids = (p, doc) => extractBlocks(p.parse(doc), doc).map((b) => b.markers.map((m) => m.id));
  for (const [tail, plain, gfm] of [
    ["| `a | <!-- stay:x -->` |\n", ["t"], ["x", "t"]],
    ["| `a |\n| <!-- stay:x -->` |\n", ["t"], ["x", "t"]],
    ['| <!-- stay:x quote="a|b" --> |\n', ["x", "t"], ["t"]],
    ['| <!-- stay:x quote="a\nb" --> |\n', ["x", "t"], ["t"]],
  ]) {
    for (const prose of ["", "Prose.\n"]) {
      const doc = `${prose}${head}${tail}<!-- stay:t -->\n`;
      assert.deepEqual(ids(proc, doc), [plain], `without: ${JSON.stringify(doc)}`);
      assert.deepEqual(ids(withGfm, doc), [gfm], `with: ${JSON.stringify(doc)}`);
    }
  }
  const link = "See www.example.com/`<!-- stay:x -->`\n<!-- stay:t -->\n";
  assert.deepEqual([ids(proc, link), ids(withGfm, link)], [[["t"]], [["x", "t"]]]);
});

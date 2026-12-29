// remarkStay plugin behaviour: annotate (file.data.stay), lint (vfile messages),
// the §11 baseline diff, fail-gating, and the MDX profile. Transforms are driven
// with `.run()` so no stringifier dependency is needed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkMdx from "remark-mdx";
import { VFile } from "vfile";
import { bodyHash } from "markstay";

import remarkStay from "../src/plugin.js";

/** Run remarkStay over `md` and return the populated vfile. */
async function runStay(md, options = {}, plugins = []) {
  let proc = unified().use(remarkParse);
  for (const p of plugins) proc = proc.use(p);
  proc = proc.use(remarkStay, options);
  const file = new VFile({ value: md });
  const tree = proc.parse(file);
  await proc.run(tree, file);
  return file;
}

const codes = (file) => file.messages.map((m) => m.ruleId);

test("annotate: file.data.stay lists stays with block type and line", async () => {
  const file = await runStay("A para.\n<!-- stay:a -->\n\n```\ncode\n```\n<!-- stay:c -->\n", {
    mode: "annotate",
  });
  assert.equal(file.messages.length, 0, "annotate mode emits no messages");
  const { stays } = file.data.stay;
  assert.deepEqual(
    stays.map((s) => ({ id: s.id, blockType: s.blockType, drift: s.drift })),
    [
      { id: "a", blockType: "paragraph", drift: false },
      { id: "c", blockType: "code", drift: false },
    ]
  );
});

test("annotate: child markers stay lexical but are not container stays", async () => {
  const file = await runStay(
    "- child <!-- stay:child subhash=bogus -->\n" +
      "<!-- stay:parent -->\n\n" +
      "Extension. <!-- stay:extension x-subhash=sha256:abcd -->\n",
    { mode: "annotate" }
  );
  assert.deepEqual(
    file.data.stay.stays.map((stay) => stay.id),
    ["parent", "extension"]
  );
});

test("lint: malformed / orphan / duplicate surface as messages with lines", async () => {
  const file = await runStay("<!-- stay:loose -->\n\nReal.\n<!-- stay:loose -->\n", { mode: "lint" });
  // loose is an orphan at the top, then a duplicate on the real block.
  assert.ok(codes(file).includes("ORPHAN_MARKER"));
  assert.ok(codes(file).includes("DUPLICATE_ID"));
  const orphan = file.messages.find((m) => m.ruleId === "ORPHAN_MARKER");
  assert.equal(orphan.line, 1);
  assert.equal(orphan.source, "remark-stay");
});

test("lint: hash drift is a warning, not fatal", async () => {
  const file = await runStay("Edited body.\n<!-- stay:x hash=sha256:dead -->\n", { mode: "lint" });
  const drift = file.messages.find((m) => m.ruleId === "HASH_DRIFT");
  assert.ok(drift, "expected HASH_DRIFT");
  assert.equal(drift.fatal, false);
});

test("baseline: a dropped id is reported via the §11 diff", async () => {
  const before = "Keep me.\n<!-- stay:keep -->\n\nDrop me.\n<!-- stay:gone -->\n";
  const after = "Keep me.\n<!-- stay:keep -->\n\nDrop me.\n"; // gone's marker removed
  const file = await runStay(after, { mode: "both", baseline: before });
  assert.ok(codes(file).includes("DROPPED_ID"), "expected DROPPED_ID");
  const dropped = file.data.stay.diff.find((f) => f.code === "DROPPED_ID");
  assert.equal(dropped.id, "gone");
  // keep survived: its marker is still attached (resolve tier 1).
  assert.equal(file.data.stay.resolutions.keep.method, "marker");
});

test("fail: error-level findings become fatal when fail:true", async () => {
  const fatalFile = await runStay("<!-- stay:orphan -->\n", { mode: "lint", fail: true });
  const orphan = fatalFile.messages.find((m) => m.ruleId === "ORPHAN_MARKER");
  assert.equal(orphan.fatal, true);

  const softFile = await runStay("<!-- stay:orphan -->\n", { mode: "lint", fail: false });
  assert.equal(softFile.messages.find((m) => m.ruleId === "ORPHAN_MARKER").fatal, false);
});

test("mdx: comment-expression markers are detected with remark-mdx + mdx:true", async () => {
  const file = await runStay(
    "An MDX block.\n{/* stay:mdx1 hash=sha256:abcd */}\n",
    { mode: "both", mdx: true },
    [remarkMdx]
  );
  assert.deepEqual(
    file.data.stay.stays.map((s) => s.id),
    ["mdx1"]
  );
  // body "An MDX block." does not hash to abcd -> drift.
  assert.ok(codes(file).includes("HASH_DRIFT"));
});

test("mdx off: an MDX marker is invisible (plain text, no node)", async () => {
  const file = await runStay("An MDX block.\n{/* stay:mdx1 */}\n", { mode: "both", mdx: false });
  assert.equal(file.data.stay.stays.length, 0);
});

test("a document that opens with a byte-order mark keeps its stays, as text or as bytes", async () => {
  const md = "\uFEFFOne. <!-- stay:a -->\n\nTwo.\n<!-- stay:b -->\n";
  // A vfile decodes bytes for the parser without the mark; `file.value` still has it.
  for (const [text, bytes] of [[md], [md, true], ["\uFEFF" + md]]) {
    const file = await runStay(bytes ? Buffer.from(text) : text, { baseline: text });
    assert.deepEqual(file.data.stay.stays.map((s) => s.id), ["a", "b"]);
    assert.deepEqual(file.data.stay.findings, []);
    assert.deepEqual(
      Object.values(file.data.stay.resolutions).map((r) => [r.method, r.target]),
      [["marker", 0], ["marker", 1]]
    );
  }
});

test("bytes that open with two byte-order marks are refused, not read as another document", async () => {
  // The decoder drops one mark and the parser the other, so the tree has a fence on
  // line 1 that the document, whose second mark is text, does not.
  const md = "\uFEFF\uFEFF```\nText.\n<!-- stay:x -->\n";
  assert.deepEqual((await runStay(md)).data.stay.stays.map((s) => s.id), ["x"]);
  for (const [form, value] of Object.entries(byteForms(Buffer.from(md)))) {
    await assert.rejects(
      runStay(value),
      (e) => e instanceof TypeError && /two byte-order marks/.test(e.message),
      form
    );
  }
});

/** `buffer` as the byte forms a vfile may hold: itself, a plain Uint8Array, a view at an offset. */
function byteForms(buffer) {
  const padded = new Uint8Array(buffer.length + 5).fill(0x23);
  padded.set(buffer, 3);
  return {
    Buffer: buffer,
    Uint8Array: Uint8Array.from(buffer),
    "Uint8Array view": padded.subarray(3, 3 + buffer.length),
  };
}

test("bytes read as the same document as text, whichever byte type holds them", async () => {
  const report = (file) => ({ stay: file.data.stay, messages: file.messages.map(String) });
  for (const mark of ["", "\uFEFF"]) {
    // The stored hash covers the multi-byte text, so losing any of it is drift.
    const one = "Caf\u00E9 \u65E5\u672C \u{1F600}.";
    const md =
      `${mark}${one} <!-- stay:a hash=sha256:${bodyHash(one)} -->\n\n` +
      "Two.\n<!-- stay:b hash=sha256:dead -->\n";
    const text = await runStay(md, { baseline: md });
    assert.deepEqual(text.data.stay.stays.map((s) => [s.id, s.drift]), [["a", false], ["b", true]]);
    assert.deepEqual(codes(text), ["HASH_DRIFT"]);
    for (const [form, value] of Object.entries(byteForms(Buffer.from(md)))) {
      const file = await runStay(value, { baseline: md });
      assert.deepEqual(report(file), report(text), `${form}, ${mark.length} mark(s)`);
    }
  }
});

test("invalid UTF-8 reads the same from every byte type", async () => {
  // A stray 0xFF and a truncated three-byte sequence, ahead of a second stay.
  const one = Buffer.concat([Buffer.from("Bad "), Buffer.from([0xff, 0xe2, 0x82]), Buffer.from(" text.")]);
  const hash = bodyHash(one.toString());
  const bytes = Buffer.concat([one, Buffer.from(` <!-- stay:a hash=sha256:${hash} -->\n\nTwo.\n<!-- stay:b -->\n`)]);
  const text = await runStay(bytes.toString());
  assert.deepEqual(text.data.stay.stays.map((s) => s.id), ["a", "b"]);
  assert.deepEqual(text.data.stay.findings, []);
  for (const [form, value] of Object.entries(byteForms(bytes))) {
    assert.deepEqual((await runStay(value)).data.stay, text.data.stay, form);
  }
});

test("a file with no value, or no bytes, has no stays", async () => {
  for (const value of [undefined, "", new Uint8Array()]) {
    const file = await runStay(value);
    assert.deepEqual(file.data.stay, { stays: [], findings: [] });
    assert.deepEqual(file.messages, []);
  }
});

test("unknown mode throws (no silent no-op)", async () => {
  await assert.rejects(runStay("x\n<!-- stay:a -->\n", { mode: "report" }), /unknown mode/);
});

// SPEC.md §16 (v1.10) reads the block this adapter selects. A node straddling
// the frontmatter's closing fence (`...` as the closer, content on the next
// line, parsed as one paragraph) starts where extractBlocks clamps it, so the
// item line is the block's opening line and the adoption is kept, under every
// line ending.
test("an in-place adoption under straddling frontmatter is kept", async () => {
  const { diffTrees } = await import("../src/lint.js");
  const parse = (source) => ({ tree: unified().use(remarkParse).parse(source), source });
  for (const nl of ["\n", "\r\n", "\r"]) {
    const before = ["---", "title: v", "...", "2. item <!-- stay:A -->", ""].join(nl);
    const after = before.replace("stay:A ", "stay:A subhash=sha256:aa ");
    const codes = diffTrees(parse(before), parse(after)).map((f) => [f.level, f.code, f.id]);
    assert.deepEqual(codes, [["warn", "ADOPTED_ID", "A"]], JSON.stringify(nl));
  }
});

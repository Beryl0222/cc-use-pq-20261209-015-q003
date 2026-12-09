import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256, type TapeEvent } from "../src/ingress/delimited.js";
import { EnvelopeReader, pack, type Operation } from "../src/ingress/envelope.js";
import {
  LengthFrameDecoder,
  encodeLengthRow,
  packLength,
  sniffWireFormat,
} from "../src/ingress/segments.js";
import { makeReview, issue, replay, verify } from "../src/receipt/release.js";
import { bindReceipt } from "../src/book/lineage.js";
import { stable } from "../src/book/stable.js";
import { amber, bid, feed, head, parse, terms } from "./fixtures.js";

function readLength(raw: Buffer, sizes: number[]): TapeEvent[] {
  const out: TapeEvent[] = [];
  const decoder = new LengthFrameDecoder(event => out.push(event));
  for (let read = 0, c = 0; read < raw.length; c++) {
    const end = read + sizes[c % sizes.length]!;
    decoder.push(raw.subarray(read, end));
    read = end;
  }
  decoder.finish();
  return out;
}

function logical(op: Operation): unknown[] {
  return op.type === "bid"
    ? [op.type, op.bidId, op.revision, op.tranche, op.units, op.rate, op.at, op.note]
    : [op.type, op.bidId, op.revision, op.at, op.note];
}

test("length segments own their field lengths and every byte/line cut gives the same events", () => {
  const tricky = encodeLengthRow(["BID", "号甲", '引号"与;分号\n第二行', ""], "\r\n");
  const end = encodeLengthRow(["END", "1", "证据"], "\n");
  const input = Buffer.concat([Buffer.from("LSEG/1\r\n", "ascii"), tricky, end]);
  const whole = readLength(input, [input.length]);
  assert.equal(whole.length, 2);
  for (let cut = 1; cut < input.length; cut++) {
    assert.deepEqual(readLength(input, [cut, input.length]), whole, "cut at " + cut);
  }
  assert.deepEqual(readLength(input, [1]), whole);
  assert.deepEqual(whole.map(event => event.kind === "row" ? event.columns : null), [
    ["BID", "号甲", '引号"与;分号\n第二行', ""],
    ["END", "1", "证据"],
  ]);
  assert.deepEqual(whole.map(event => event.span), [
    { from: 8, to: 8 + tricky.length, sha256: sha256(tricky) },
    { from: 8 + tricky.length, to: input.length, sha256: sha256(end) },
  ]);
});

test("sniffer waits through a cut CRLF banner and distinguishes the two wire families", () => {
  assert.equal(sniffWireFormat(Buffer.from("LSEG/1")), "pending");
  assert.equal(sniffWireFormat(Buffer.from("LSEG/1\r")), "pending");
  assert.equal(sniffWireFormat(Buffer.from("LSEG/1\n")), "length");
  assert.equal(sniffWireFormat(Buffer.from("LSEG/1\r\n")), "length");
  assert.equal(sniffWireFormat(Buffer.from("OPEN;1;demo;Amber;D")), "semicolon");
  assert.equal(sniffWireFormat(Buffer.alloc(0)), "pending");
});

test("length and semicolon encodings of one envelope decode to identical logical operations", () => {
  const oldBytes = pack(head("Amber", "Dual"), amber, "\n");
  const newBytes = packLength(head("Amber", "Dual"), amber, "\r\n");
  const oldEnv = parse("AlphaOld", oldBytes, [1]);
  const newEnv = parse("BetaNew", newBytes, [1, 3, 7]);
  assert.equal(oldEnv.format, "semicolon");
  assert.equal(newEnv.format, "length");
  assert.equal(oldEnv.complete, true);
  assert.equal(newEnv.complete, true);
  assert.deepEqual(newEnv.faults, []);
  assert.deepEqual(oldEnv.records.map(logical), newEnv.records.map(logical));
  assert.equal(newEnv.digest, sha256(newBytes));
  for (const record of newEnv.records) {
    assert.equal(record.source.sha256,
      sha256(newBytes.subarray(record.source.from, record.source.to)));
    assert.ok(record.source.to - record.source.from <= 16_384);
  }
  // The length footer digest binds the length-framed detail bytes.
  const marker = Buffer.from("64:");
  const tampered = Buffer.from(newBytes);
  const at = tampered.lastIndexOf(marker);
  assert.ok(at > 0);
  tampered[at + 3] = tampered[at + 3] === 48 ? 49 : 48;
  const tamperedEnv = parse("BetaNew", tampered, [1]);
  assert.equal(tamperedEnv.complete, false);
  assert.deepEqual(tamperedEnv.faults.map(fault => fault.code), ["body_digest"]);
});

test("same valid modification in both formats is one representation set with one signing origin", () => {
  const rows = [
    bid("d", 1, "Short", 45, 50, 70, "同一份备注"),
    bid("d", 2, "Short", 40, 50, 80),
  ];
  const oldBytes = pack(head("Amber", "DualEnv"), rows, "\n");
  const newBytes = packLength(head("Amber", "DualEnv"), rows, "\r\n");
  const oldEnv = parse("AlphaOld", oldBytes, [1]);
  const newEnv = parse("BetaNew", newBytes, [1]);

  const reversed = makeReview(terms, [newEnv, oldEnv]);
  const ordered = makeReview(terms, [oldEnv, newEnv]);
  assert.deepEqual(reversed, ordered);
  assert.equal(reversed.ready, true);
  const byLabel = new Map(reversed.book.envelopes.map(row => [row.file, row]));
  assert.deepEqual([...byLabel.values()].map(row => [row.file, row.format, row.state, row.representation, row.copyOf]), [
    ["AlphaOld", "semicolon", "accepted", "primary", null],
    ["BetaNew", "length", "duplicate", "format_copy", "AlphaOld"],
  ]);
  assert.equal(byLabel.get("AlphaOld")!.semanticSha256, byLabel.get("BetaNew")!.semanticSha256);
  assert.notEqual(oldEnv.digest, newEnv.digest);
  assert.equal(reversed.book.active.length, 1);
  assert.deepEqual([reversed.book.active[0]!.id, reversed.book.active[0]!.revision,
    reversed.book.active[0]!.units, reversed.book.active[0]!.source.file],
  ["d", 2, 40, "AlphaOld"]);
  assert.deepEqual(reversed.book.decisions.map(d => [d.revision, d.status, d.cause, d.source.file]), [
    [1, "applied", "placed", "AlphaOld"],
    [2, "applied", "replaced", "AlphaOld"],
  ]);
  const group = reversed.lineage.groups[0]!;
  assert.equal(group.unified, true);
  assert.deepEqual(group.relationships.map(rel => [rel.a, rel.b, rel.kind]), [
    ["AlphaOld", "BetaNew", "format_transcode_equivalent"],
  ]);
  const quote = reversed.lineage.quotes.find(q => q.bid === "d")!;
  assert.equal(quote.signing!.label, "AlphaOld");
  assert.equal(quote.signing!.fate, "signing_active");
  assert.deepEqual(quote.occurrences.map(o => [o.label, o.revision, o.fate]), [
    ["AlphaOld", 1, "applied"],
    ["BetaNew", 1, "deduped_copy"],
    ["AlphaOld", 2, "signing_active"],
    ["BetaNew", 2, "deduped_copy"],
  ]);
});

test("mixed-format replay is identical at every read width on disk", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tender-dual-width-"));
  try {
    const rows = [bid("w", 1, "Short", 30, 55, 71)];
    const oldPath = join(directory, "old.tape");
    const newPath = join(directory, "new.tape");
    await writeFile(oldPath, pack(head("Birch", "Mix"), rows));
    await writeFile(newPath, packLength(head("Birch", "Mix"), rows));
    const inputs = [{ file: "OldB", path: oldPath }, { file: "NewL", path: newPath }];
    const views = await Promise.all([1, 2, 7, 64, 4096].map(width =>
      replay(terms, inputs, width).then(review => sha256(stable(review)))));
    assert.ok(views.every(view => view === views[0]));
    const review = await replay(terms, inputs, 1);
    assert.equal(review.ready, true);
    // Label order is the deterministic primary tie-break: "NewL" sorts before "OldB".
    assert.equal(review.book.active[0]!.source.file, "NewL");
    assert.equal(review.lineage.groups[0]!.relationships[0]!.kind,
      "format_transcode_equivalent");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a bid-affecting field changed in one format quarantines both and blocks issuance", () => {
  const same = [bid("q", 1, "Short", 45, 50, 70)];
  const changedUnits = [bid("q", 1, "Short", 46, 50, 70)];
  const changedRate = [bid("q", 1, "Short", 45, 51, 70)];
  const oldEnv = parse("OldQ", pack(head("Amber", "Q"), same), [1]);
  const newEnv = parse("NewQ", packLength(head("Amber", "Q"), changedUnits), [1]);
  const review = makeReview(terms, [newEnv, oldEnv]);
  assert.equal(review.ready, false);
  assert.deepEqual(review.book.envelopes.map(row => row.state), ["conflicted", "conflicted"]);
  assert.deepEqual(review.book.decisions, []);
  assert.equal(review.lineage.pendingVerification, true);
  const group = review.lineage.groups[0]!;
  assert.equal(group.pendingVerification, true);
  assert.deepEqual(group.divergentFields, ["units"]);
  assert.equal(group.relationships[0]!.kind, "semantic_divergence");
  assert.throws(() => issue(review), /incomplete/);

  // A rate change is likewise bid-affecting and quarantines the pair.
  const rateEnv = parse("RateQ", packLength(head("Amber", "Q"), changedRate), [1]);
  const rateReview = makeReview(terms, [oldEnv, rateEnv]);
  assert.equal(rateReview.ready, false);
  assert.deepEqual(rateReview.lineage.groups[0]!.divergentFields, ["rate"]);

  // A note-only divergence is still a different received content and stays pending.
  const noteChanged = [bid("q", 1, "Short", 45, 50, 70, "不同备注")];
  const noteEnv = parse("NoteQ", packLength(head("Amber", "Q"), noteChanged), [1]);
  const noteReview = makeReview(terms, [oldEnv, noteEnv]);
  assert.equal(noteReview.ready, false);
  assert.deepEqual(noteReview.book.envelopes.map(row => row.state).sort(), ["conflicted", "conflicted"]);
});

test("a truncated length frame is incomplete and never updates the book", () => {
  const rows = [bid("t", 1, "Short", 12, 60, 90)];
  const full = packLength(head("Cedar", "Cut"), rows);
  const cut = parse("CutL", full.subarray(0, full.length - 6), [1]);
  assert.equal(cut.complete, false);
  assert.ok(cut.faults.some(fault => ["unfinished_frame", "unfinished_line", "bad_frame_header"].includes(fault.code)));
  const birch = parse("Birch", feed("b", "Birch", [bid("b", 1, "Short", 45, 65, 86)]), [1]);
  const review = makeReview(terms, [cut, birch]);
  assert.equal(review.ready, false);
  assert.deepEqual(review.book.active.map(row => row.dealer), ["Birch"]);
  assert.throws(() => issue(review), /incomplete/);
});

test("old-only customers keep the original verify entry and exact result", () => {
  const old = parse("OldOnly", pack(head("Amber", "Legacy"), [
    bid("legacy", 1, "Short", 45, 50, 70),
  ]), [7]);
  const review = makeReview(terms, [old]);
  assert.equal(review.ready, true);
  const receipt = issue(review);
  assert.equal(receipt.inputs[0]!.format, "semicolon");
  assert.deepEqual(verify(review, receipt), { valid: true, differences: [] });
});

test("receipt binding pins the signing original and treats a later format copy as relationship only", () => {
  const rows = [bid("audit", 1, "Short", 45, 50, 70), bid("audit", 2, "Short", 40, 50, 80)];
  const oldBytes = pack(head("Amber", "Audit"), rows);
  const newBytes = packLength(head("Amber", "Audit"), rows);
  const oldEnv = parse("AlphaAudit", oldBytes, [1]);
  const newEnv = parse("BetaAudit", newBytes, [1]);

  const oldReview = makeReview(terms, [oldEnv]);
  const receipt = issue(oldReview);

  const mixedReview = makeReview(terms, [oldEnv, newEnv]);
  const binding = bindReceipt(mixedReview.lineage, receipt);
  assert.ok(binding);
  assert.equal(binding!.receiptShaValid, true);
  assert.equal(binding!.originReplacementProven, false);
  assert.equal(binding!.inputs[0]!.status, "matches");
  assert.equal(binding!.inputs[0]!.receiptFormat, "semicolon");
  assert.equal(binding!.evidence[0]!.status, "matches");
  assert.deepEqual(binding!.equivalentOtherFormatCopies, [
    { label: "BetaAudit", format: "length", copyOf: "AlphaAudit" },
  ]);
  assert.match(binding!.conclusion, /不能证明签发原件被替换/);
  assert.equal(bindReceipt(mixedReview.lineage, { not: "receipt" }), null);

  // If the exact receipt-bound bytes change, replacement is proven — the other format
  // copy being present and equivalent does not mask that.
  const tampered = Buffer.from(oldBytes);
  tampered[tampered.indexOf(Buffer.from(";40;50;80;")) + 1] = 57;
  const tamperedEnv = parse("AlphaAudit", tampered, [1]);
  const tamperedReview = makeReview(terms, [tamperedEnv, newEnv]);
  const tamperedBinding = bindReceipt(tamperedReview.lineage, receipt);
  assert.equal(tamperedBinding!.originReplacementProven, true);
  assert.equal(tamperedBinding!.inputs[0]!.status, "changed");
});

test("EnvelopeReader accepts length bytes pushed through the reader API in one-byte calls", () => {
  const bytes = packLength(head("Elm", "Byte"), [bid("e", 1, "Long", 8, 70, 120)]);
  const reader = new EnvelopeReader("ElmLabel");
  for (let i = 0; i < bytes.length; i++) {
    reader.push(bytes.subarray(i, i + 1));
  }
  const env = reader.finish();
  assert.equal(env.format, "length");
  assert.equal(env.complete, true);
  assert.equal(env.records.length, 1);
  assert.equal(env.records[0]!.source.file, "ElmLabel");
});

import assert from "node:assert/strict";
import test from "node:test";
import { encodeRow, MAX_COLUMNS, MAX_ROW_BYTES, sha256, TapeDecoder, type TapeEvent } from "../src/ingress/delimited.js";
import { EnvelopeReader, pack } from "../src/ingress/envelope.js";
import { amber, bid, drop, feed, head, parse } from "./fixtures.js";

function read(raw: Buffer, sizes: number[]): TapeEvent[] {
  const out: TapeEvent[] = [];
  const parser = new TapeDecoder(event => out.push(event));
  for (let read = 0, c = 0; read < raw.length; c++) {
    const end = read + sizes[c % sizes.length];
    parser.push(raw.subarray(read, end));
    read = end;
  }
  parser.finish();
  return out;
}

test("quoted delimiters, escaped quote, multilingual characters and CRLF across every cut", () => {
  const first = encodeRow(["BID", "号甲", '引号"与;分号\n第二行'], "\r\n");
  const second = encodeRow(["END", "", "证据"]);
  const input = Buffer.concat([first, second]);
  const whole = read(input, [input.length]);
  assert.equal(whole.length, 2);
  for (let cut = 1; cut < input.length; cut++) {
    assert.deepEqual(read(input, [cut, input.length]), whole);
  }
  assert.deepEqual(read(input, [1]), whole);
  assert.deepEqual(whole.map(row => row.span), [
    { from: 0, to: first.length, sha256: sha256(first) },
    { from: first.length, to: input.length, sha256: sha256(second) },
  ]);
  assert.deepEqual(whole.map(row => row.kind === "row" ? row.columns : []),
    [["BID", "号甲", '引号"与;分号\n第二行'], ["END", "", "证据"]]);
});

test("ordinary empty fields, quoted empty fields and trailing separator are distinct from absent rows", () => {
  const stream = Buffer.from('a;;"";\r\n\nx;""\n');
  const data = read(stream, [2, 1, 4]);
  assert.deepEqual(data.map(row => row.kind === "row" && row.columns), [
    ["a", "", "", ""],
    [""],
    ["x", ""],
  ]);
  assert.deepEqual(read(Buffer.alloc(0), [8]), []);
});

test("malformed quotes, bare carriage returns, and bad UTF-8 are classified without swallowing next line", () => {
  const corrupt = Buffer.concat([
    Buffer.from('x"i;y\n"z"x;h\nline\rnext\n'),
    Buffer.from([0xc3, 0x28, 10]),
    Buffer.from("good;end\n"),
  ]);
  const result = read(corrupt, [1, 3]);
  assert.deepEqual(result.map(row => row.kind === "fault" ? row.code : row.columns), [
    "quote_in_plain_field", "after_quote", "bare_cr", "invalid_utf8", ["good", "end"],
  ]);
  for (const item of result) {
    assert.equal(item.span.sha256, sha256(corrupt.subarray(item.span.from, item.span.to)));
  }
});

test("overlong records report the entire discarded byte span and resume on the next row", () => {
  const wide = Buffer.concat([Buffer.alloc(MAX_ROW_BYTES + 135, 120), Buffer.from("\n")]);
  const correct = encodeRow(["ok"]);
  const encoded = Buffer.concat([wide, correct]);
  const report = read(encoded, [511, 1024, 4]);
  assert.equal(report.length, 2);
  assert.deepEqual(report[0], { kind: "fault", code: "row_too_long",
    span: { from: 0, to: wide.length, sha256: sha256(wide) } });
  assert.equal(report[1].kind, "row");
  assert.equal(report[1].span.from, wide.length);
  assert.deepEqual(read(encoded, [8192]), report);
});

test("row and column limits accept the exact limit and refuse larger inputs", () => {
  const many = Buffer.from(Array.from({ length: MAX_COLUMNS + 1 }, () => "x").join(";") + "\n");
  assert.equal(read(many, [1])[0].kind === "fault" && (read(many, [1])[0] as { code: string }).code, "too_many_columns");
  const exactly = encodeRow(["x".repeat(MAX_ROW_BYTES - 1)]);
  assert.equal(exactly.length, MAX_ROW_BYTES);
  assert.equal(read(exactly, [3, 7])[0].kind, "row");
  assert.throws(() => encodeRow(["x".repeat(MAX_ROW_BYTES)]), /byte limit/);
  assert.throws(() => encodeRow([]), /columns/);
});

test("end distinguishes unterminated quotes from fully spelled rows without a boundary", () => {
  const partial = read(Buffer.from('"报价;\r\n'), [1]);
  const noBoundary = read(Buffer.from("END;0;fixed\r"), [2]);
  assert.deepEqual(partial.map(row => row.kind === "fault" && row.code), ["unclosed_quote"]);
  assert.deepEqual(noBoundary.map(row => row.kind === "fault" && row.code), ["unfinished_line"]);
  assert.equal(noBoundary[0].span.to, 12);
});

test("source digest, raw row, logical operation and footer count stay separate", () => {
  const data = pack(head(), amber, "\r\n");
  const one = parse("amber", data, [1]);
  assert.deepEqual(one, parse("amber", data, [data.length]));
  assert.equal(one.digest, sha256(data));
  assert.equal(one.bytes, data.length);
  assert.equal(one.complete, true);
  assert.equal(one.records.length, 3);
  const row = one.records[0];
  assert.equal(row.note, '初报;备注"甲"\n二行');
  assert.equal(row.source.file, "amber");
  assert.equal(row.source.sha256, sha256(data.subarray(row.source.from, row.source.to)));
  assert.deepEqual(one.faults, []);
});

test("a syntactically complete changed record fails the original footer hash", () => {
  const original = feed("amber", "Amber", [bid("a", 1, "Short", 10, 50, 70)]);
  const changed = Buffer.from(original.toString().replace(";10;50;", ";20;50;"));
  const output = parse("amber", changed, [1]);
  assert.equal(output.records[0].type, "bid");
  assert.equal(output.complete, false);
  assert.deepEqual(output.faults.map(row => row.code), ["body_digest"]);
  assert.notEqual(output.digest, sha256(original));
});

test("a wrong footer, trailing operation, or absent footer each keeps the envelope uncommitted", () => {
  const original = feed("amber", "Amber", [bid("a", 1, "Short", 2, 50, 70)]);
  const altered = Buffer.from(original.toString().replace("END;1;", "END;2;"));
  const unclosed = original.subarray(0, original.indexOf(Buffer.from("END;")));
  const padded = Buffer.concat([original, encodeRow(drop("a", 2, 71))]);
  assert.equal(parse("amber", altered).faults[0].code, "body_count");
  assert.equal(parse("amber", unclosed).faults.at(-1)?.code, "missing_end");
  const trail = parse("amber", padded);
  assert.equal(trail.faults[0].code, "after_end");
  assert.equal(trail.records.length, 1);
  assert.equal(trail.complete, false);
});

test("operation validation holds when footer is internally consistent", () => {
  const wrongSchema = [
    ["BID", "a", "01", "Short", "3", "40", "60", ""],
    ["BID", "a", "2", "Short", "0", "40", "60", ""],
    ["X", "a"],
  ];
  const result = parse("f", feed("f", "Amber", wrongSchema), [1]);
  assert.equal(result.records.length, 0);
  assert.deepEqual(result.faults.map(fault => fault.code), ["operation", "operation", "operation"]);
  assert.ok(result.faults.every(fault => Boolean(fault.source?.sha256)));
});

test("an empty sealed envelope is valid, closure is idempotent, and more writes are rejected", () => {
  const reader = new EnvelopeReader("empty");
  reader.push(pack(head(), []));
  const first = reader.finish();
  assert.equal(first.complete, true);
  assert.equal(first.records.length, 0);
  assert.strictEqual(reader.finish(), first);
  assert.throws(() => reader.push(Buffer.alloc(0)), /already closed/);
});

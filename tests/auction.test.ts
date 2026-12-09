import assert from "node:assert/strict";
import test from "node:test";
import { compareReviews } from "../src/auction/compare.js";
import { parseConfirmations, compareConfirmations } from "../src/auction/confirm.js";
import { simulatedCredits } from "../src/auction/settlement.js";
import { parseTerms } from "../src/book/catalog.js";
import { makeReview, issue, verify, stable } from "../src/receipt/release.js";
import { sha256 } from "../src/ingress/delimited.js";
import { amber, birch, cedar, bid, drop, feed, parse, terms } from "./fixtures.js";

const input = (label: string, dealer: string, rows: string[][], name = "Batch") =>
  parse(label, feed(label, dealer, rows, name));
const ordinary = () => [input("a", "Amber", amber), input("b", "Birch", birch), input("c", "Cedar", cedar)];

test("catalogue rejects duplicate choices, inverted constraints and undeclared tranche access", () => {
  const known = terms.tranches[0];
  const a = terms.dealers[0];
  assert.throws(() => parseTerms({ ...terms, tranches: [known, known] }), /duplicated tranche/);
  assert.throws(() => parseTerms({ ...terms, tranches: [{ ...known, closesAt: known.opensAt }] }), /closesAt/);
  assert.throws(() => parseTerms({ ...terms, dealers: [{ ...a, tranches: ["Absent"] }] }), /unknown tranche/);
  assert.throws(() => parseTerms({ ...terms, dealers: [{ ...a, limit: 0 }] }), /dealer limit/);
  assert.deepEqual(parseTerms({ ...terms, dealers: terms.dealers.slice().reverse() }), terms);
});

test("each tenure clears independently and the marginal group divides remaining units", () => {
  const view = makeReview(terms, ordinary());
  const [long, short] = view.tranches;
  assert.equal(view.ready, true);
  assert.deepEqual([long.tranche, long.demand, long.awards, long.remaining, long.cutoff, long.status],
    ["Long", 12, 12, 28, 90, "underfilled"]);
  assert.deepEqual([short.tranche, short.demand, short.awards, short.remaining, short.cutoff, short.status],
    ["Short", 130, 100, 0, 65, "filled"]);
  assert.deepEqual(short.levels.map(level => level.order.map(row => [row.bid, row.awarded, row.stage])),
    [[["a", 40, "full"]], [["b", 30, "edge"], ["c", 30, "edge"]]]);
  assert.equal(view.settlement.totals.active, 142);
  assert.equal(view.settlement.totals.units, 112);
  assert.equal(view.settlement.totals.unsold, 28);
  assert.equal(view.settlement.totals.credits, "1120758");
  assert.deepEqual(view, makeReview(terms, ordinary().reverse()));
});

test("equal remainder is decided by receipt time and then by participant, with exact arithmetic", () => {
  const updated = { ...terms, tranches: terms.tranches.map(t => t.key === "Short" ? { ...t, supply: 2 } : t) };
  const view = makeReview(updated, [
    input("b", "Birch", [bid("B", 1, "Short", 5, 91, 70)]),
    input("c", "Cedar", [bid("C", 1, "Short", 5, 91, 65)]),
    input("a", "Amber", [bid("A", 1, "Short", 5, 91, 70)]),
    input("e", "Elm", [bid("E", 1, "Short", 100, 100, 55)]),
  ]);
  assert.deepEqual(view.tranches[1].levels.map(level => level.order.map(o => [o.bid, o.awarded])),
    [[["C", 1], ["A", 1], ["B", 0]], [["E", 0]]]);
  assert.equal(simulatedCredits(100_000_000, 100_000), BigInt("2000000000000"));
  assert.equal(simulatedCredits(5, 3), BigInt(50002));
});

test("a rejected replacement cannot release the old volume or advance its revision", () => {
  const view = makeReview(terms, [input("a", "Amber", [
    bid("a", 1, "Short", 95, 49, 50),
    bid("b", 1, "Long", 48, 55, 70),
    bid("a", 2, "Short", 103, 49, 90),
    bid("a", 2, "Long", 90, 49, 100),
    bid("a", 2, "Short", 90, 50, 110),
  ])]);
  assert.deepEqual(view.book.decisions.map(row => row.cause),
    ["placed", "placed", "dealer_limit", "tranche_changed", "replaced"]);
  const row = view.book.active.find(bid => bid.id === "a")!;
  assert.deepEqual([row.units, row.revision], [90, 2]);
  assert.equal(view.book.decisions.at(-1)!.supersedes!.from, view.book.decisions[0].source.from);
  assert.equal(view.settlement.dealers.find(d => d.dealer === "Amber")!.headroom, 12);
});

test("different accepted files can withdraw and restore an ID with contiguous revisions", () => {
  const base = input("p", "Amber", [bid("a", 1, "Short", 80, 50, 50)], "initial");
  const second = input("w", "Amber", [drop("a", 2, 60)], "withdrawal");
  const third = input("r", "Amber", [bid("a", 3, "Long", 6, 90, 80)], "reopen");
  const before = makeReview(terms, [base, second]);
  assert.deepEqual(before.book.active, []);
  assert.equal(before.tranches[1].status, "none");
  const after = makeReview(terms, [third, second, base]);
  assert.deepEqual(after.book.decisions.map(row => row.cause), ["placed", "withdrawn", "placed"]);
  assert.equal(after.settlement.lines[0].tranche, "Long");
  assert.equal(after.settlement.lines[0].revision, 3);
  assert.deepEqual(after, makeReview(terms, [base, second, third]));
});

test("the dealer and tranche calendars enforce left-closed right-open windows", () => {
  const b = input("b", "Birch", [
    bid("tooSoon", 1, "Short", 1, 50, 4),
    bid("trEarly", 1, "Short", 1, 50, 9),
    bid("open", 1, "Short", 1, 50, 10),
    bid("notAllowed", 1, "Long", 1, 65, 35),
    bid("closed", 1, "Short", 1, 50, 400),
    drop("open", 2, 405),
    bid("ended", 1, "Short", 1, 50, 450),
  ]);
  const decisions = makeReview(terms, [b]).book.decisions;
  assert.deepEqual(decisions.map(row => row.cause),
    ["dealer_time", "tranche_time", "placed", "tranche_access", "tranche_time", "tranche_time", "dealer_time"]);
  assert.equal(decisions.filter(row => row.status === "applied").length, 1);
});

test("identical copies of one envelope do not double count, while valid different copies are quarantined", () => {
  const bytes = feed("first", "Amber", amber);
  const f1 = parse("first", bytes);
  const f2 = parse("mirror", bytes, [1]);
  const duplicate = makeReview(terms, [f2, f1]);
  assert.deepEqual(duplicate.book.envelopes.map(row => row.state), ["accepted", "duplicate"]);
  assert.equal(duplicate.book.active.length, 2);
  const f3 = input("third", "Amber", [bid("a", 1, "Short", 98, 60, 75)]);
  const conflict = makeReview(terms, [f2, f3, f1]);
  assert.ok(conflict.book.envelopes.every(row => row.state === "conflicted"));
  assert.equal(conflict.ready, false);
  assert.deepEqual(conflict.book.decisions, []);
  assert.throws(() => issue(conflict), /incomplete/);
});

test("incomplete and unregistered envelopes do not affect the valid book and forbid release", () => {
  const snapshot = feed("a", "Amber", [bid("wrong", 1, "Long", 99, 80, 101)]);
  const missing = parse("tail", snapshot.subarray(0, -7), [1]);
  const trouble = makeReview(terms, [
    input("legit", "Birch", birch),
    input("unknown", "Tamarack", [bid("x", 1, "Short", 100, 49, 10)]),
    missing,
  ]);
  assert.deepEqual(trouble.book.envelopes.map(r => r.state), ["accepted", "incomplete", "unregistered"]);
  assert.deepEqual(trouble.book.active.map(row => row.dealer), ["Birch"]);
  assert.equal(trouble.ready, false);
  assert.equal(trouble.diagnostics[0].faults.at(-1)?.code, "missing_end");
  assert.deepEqual(verify(trouble, {}), { valid: false, differences: ["source_not_ready"] });
});

test("conflicting same-time revisions do not silently choose a file, while later valid input is still inspectable", () => {
  const items = [
    input("a", "Amber", [bid("r", 1, "Short", 10, 50, 95)], "One"),
    input("b", "Amber", [bid("r", 1, "Short", 12, 50, 95)], "Two"),
    input("c", "Amber", [bid("r", 1, "Short", 13, 50, 97)], "Third"),
  ];
  const review = makeReview(terms, items);
  assert.deepEqual(review.book.decisions.map(r => r.cause),
    ["concurrent_revision", "concurrent_revision", "placed"]);
  assert.equal(review.book.active[0].units, 13);
  assert.equal(review.ready, false);
});

test("receipt verifies recomputed contents and rejects an award even with rehashed digest", () => {
  const valid = makeReview(terms, ordinary());
  const receipt = issue(valid);
  assert.deepEqual(verify(valid, receipt), { valid: true, differences: [] });
  const { sha256: old, ...payload } = structuredClone(receipt);
  assert.equal(old, sha256(stable(payload)));
  payload.settlement.lines[0].awarded += 1;
  const external = { ...payload, sha256: sha256(stable(payload)) };
  const checked = verify(valid, external);
  assert.deepEqual(checked, { valid: false, differences: ["settlement"] });
});

test("old and updated books can show a clearing change on an unchanged bid", () => {
  const files = ordinary();
  const first = makeReview(terms, files);
  const second = makeReview(terms, [...files, input("d", "Cedar", [drop("c", 2, 200)], "Correction")]);
  const change = compareReviews(first, second);
  assert.equal(change.netUnits, -15);
  assert.equal(change.bookChanged, true);
  assert.deepEqual(change.clearingChanges, [
    { key: "Short", beforeUnits: 100, afterUnits: 85, beforeRate: 65, afterRate: 65 },
  ]);
  const birch = change.awardChanges.find(row => row.bid === "b")!;
  assert.deepEqual(birch.changed, ["units", "credits"]);
  assert.equal(birch.before!.evidence.sha256, birch.after!.evidence.sha256);
  assert.deepEqual(compareReviews(first, first).awardChanges, []);
});

function vouchers() {
  const receipt = issue(makeReview(terms, ordinary()));
  const rows = receipt.settlement.lines.map((row, i) => ({ dealer: row.dealer, bid: row.bid,
    tranche: row.tranche, units: row.awarded, revision: row.revision, credits: row.scheduledCredits,
    voucher: "Voucher" + i }));
  return { receipt, data: { tender: receipt.tender, receiptSha256: receipt.sha256, rows } };
}

test("confirmation binds a receipt and counts identical repeated vouchers once", () => {
  const { receipt, data } = vouchers();
  data.rows.push({ ...data.rows[0] });
  const report = compareConfirmations(receipt.tender, receipt.sha256, receipt.settlement, parseConfirmations(data));
  assert.equal(report.clean, true);
  assert.equal(report.matched, 4);
  assert.equal(report.repeated, 1);
  assert.equal(report.verifiedUnits, receipt.settlement.totals.units);
  assert.equal(report.verifiedCredits, receipt.settlement.totals.credits);
  assert.throws(() => compareConfirmations(receipt.tender, "other", receipt.settlement, parseConfirmations(data)), /another receipt/);
});

test("voucher reused on distinct awards is rejected for both, even when amounts match", () => {
  const { receipt, data } = vouchers();
  data.rows[2].voucher = data.rows[1].voucher;
  const report = compareConfirmations(receipt.tender, receipt.sha256, receipt.settlement, data);
  assert.equal(report.clean, false);
  assert.equal(report.matched, 2);
  assert.equal(report.schedule.filter(row => row.state === "voucher_used").length, 2);
  assert.equal(report.verifiedUnits, 42);
});

test("missing, unexpected, altered and conflicting acknowledgements have distinct reasons", () => {
  const { receipt, data } = vouchers();
  const removed = data.rows.shift()!;
  const first = data.rows[0];
  first.credits = "0";
  first.revision++;
  const second = data.rows[1];
  data.rows.push({ ...second, units: 2, voucher: "Competing" });
  data.rows.push({ ...removed, bid: "Unknown", voucher: "Other" });
  const report = compareConfirmations(receipt.tender, receipt.sha256, receipt.settlement, data);
  assert.deepEqual(new Set(report.schedule.map(row => row.state)),
    new Set(["missing", "different", "conflicting", "matched", "unexpected"]));
  assert.deepEqual(report.schedule.find(row => row.state === "different")!.differences, ["revision", "credits"]);
  assert.throws(() => parseConfirmations({ ...data, rows: [{ ...first, credits: "01" }] }), /decimal/);
});

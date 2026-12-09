import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { amber, bid, birch, cedar, drop, terms } from "./fixtures.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "tender-integration-"));

function invoke(expected: number, ...args: string[]) {
  const processResult = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 15_000 });
  if (processResult.error) {
    throw processResult.error;
  }
  assert.equal(processResult.status, expected, processResult.stderr || processResult.stdout);
  const value = expected === 2 ? processResult.stderr : processResult.stdout;
  return JSON.parse(value);
}

async function json(name: string, payload: unknown) {
  const file = join(temp, name + ".json");
  await writeFile(file, JSON.stringify(payload));
  return file;
}

async function written(
  label: string, dealer: string, records: string[][], envelope = "Batch",
  format: "semicolon" | "length" = "semicolon",
) {
  const path = join(temp, label + ".tape");
  const fixture = await json(label, {
    header: { tender: "demo", dealer, envelope },
    records,
    crlf: dealer === "Amber",
    ...(format === "length" ? { format } : {}),
  });
  const result = invoke(0, "pack", "--fixture", fixture, "--out", path);
  assert.equal(result.bytes, (await stat(path)).size);
  return { label, path };
}

try {
  const rules = await json("terms", terms);
  const files = [
    await written("Alpha", "Amber", amber),
    await written("Beta", "Birch", birch),
    await written("Gamma", "Cedar", cedar),
  ];
  const args = ["--terms", rules, ...files.flatMap(({ label, path }) => ["--tape", label + "=" + path])];
  const whole = invoke(0, "replay", ...args);
  const byByte = invoke(0, "replay", ...args, "--width", "1");
  assert.deepEqual(byByte, whole);
  assert.equal(whole.ready, true);
  assert.deepEqual(whole.tranches.map((t: { tranche: string; awards: number; cutoff: number }) =>
    [t.tranche, t.awards, t.cutoff]), [["Long", 12, 90], ["Short", 100, 65]]);
  assert.equal(invoke(0, "compare", ...args, "--widths", "1,2,19,4096").same, true);
  assert.equal(whole.settlement.totals.active, 142);
  assert.equal(whole.book.decisions.filter((d: { cause: string }) => d.cause === "withdrawn").length, 1);
  const inspected = invoke(0, "inspect", ...args, "--dealer", "Amber", "--bid", "a");
  assert.equal(inspected.evidence.length, 2);
  assert.ok(inspected.evidence[0].raw.includes('初报;备注""甲""\n二行'));
  assert.match(inspected.evidence[1].raw, /BID;a;2;Short;40/);
  assert.equal(inspected.award.clearingRate, 65);

  const output = join(temp, "signed.json");
  const stamped = invoke(0, "issue", ...args, "--out", output);
  const firstBytes = await readFile(output, "utf8");
  assert.equal(JSON.parse(firstBytes).sha256, stamped.sha256);
  assert.deepEqual(invoke(0, "verify", ...args, "--receipt", output, "--width", "7"), { valid: true, differences: [] });
  assert.match(invoke(2, "issue", ...args, "--out", output).error, /EEXIST/);
  assert.equal(await readFile(output, "utf8"), firstBytes);
  const altered = JSON.parse(firstBytes);
  altered.settlement.totals.units += 2;
  const forged = await json("altered", altered);
  const mismatch = invoke(3, "verify", ...args, "--receipt", forged);
  assert.deepEqual(mismatch, { valid: false, differences: ["sha256", "settlement"] });

  const confirmations = {
    tender: whole.tender,
    receiptSha256: stamped.sha256,
    rows: whole.settlement.lines.map((row: Record<string, string | number>, index: number) => ({
      dealer: row.dealer, bid: row.bid, tranche: row.tranche, units: row.awarded,
      credits: row.scheduledCredits, revision: row.revision, voucher: "Test" + index,
    })),
  };
  const vouchers = await json("confirmed", confirmations);
  assert.equal(invoke(0, "check-confirmations", ...args, "--confirmations", vouchers).verifiedCredits, "1120758");
  confirmations.rows[0].voucher = confirmations.rows[1].voucher;
  const clash = await json("clash", confirmations);
  assert.equal(invoke(3, "check-confirmations", ...args, "--confirmations", clash).matched, 2);

  // 分开值守的两种录入工具：旧台席回送分号文本，新台席回送带长度的分段字段。
  const dualRows = [
    bid("dual", 1, "Short", 45, 50, 70, '双格式;备注"同"\n行'),
    bid("dual", 2, "Short", 40, 50, 80),
  ];
  const dualOld = await written("DualAlpha", "Amber", dualRows, "DualEnv", "semicolon");
  const dualNew = await written("DualBeta", "Amber", dualRows, "DualEnv", "length");
  const dualArgs = ["--terms", rules,
    "--tape", dualOld.label + "=" + dualOld.path,
    "--tape", dualNew.label + "=" + dualNew.path];
  const dualWhole = invoke(0, "replay", ...dualArgs);
  const dualByByte = invoke(0, "replay", ...dualArgs, "--width", "1");
  assert.deepEqual(dualByByte, dualWhole);
  assert.equal(dualWhole.ready, true);
  assert.equal(invoke(0, "compare", ...dualArgs, "--widths", "1,2,7,64,4096").same, true);
  assert.deepEqual(dualWhole.book.envelopes.map((e: { file: string; format: string; state: string;
    representation: string; copyOf: string | null }) =>
    [e.file, e.format, e.state, e.representation, e.copyOf]), [
    ["DualAlpha", "semicolon", "accepted", "primary", null],
    ["DualBeta", "length", "duplicate", "format_copy", "DualAlpha"],
  ]);
  assert.equal(dualWhole.book.active.filter((a: { id: string }) => a.id === "dual").length, 1);
  assert.equal(dualWhole.book.active.find((a: { id: string }) => a.id === "dual")!.source.file, "DualAlpha");

  // 旧客户保持原分号格式的签发/核对入口与结果。
  const dualReceiptPath = join(temp, "dual-signed.json");
  const dualStamped = invoke(0, "issue", "--terms", rules,
    "--tape", dualOld.label + "=" + dualOld.path, "--width", "7", "--out", dualReceiptPath);
  assert.equal(JSON.parse(await readFile(dualReceiptPath, "utf8")).sha256, dualStamped.sha256);
  assert.deepEqual(invoke(0, "verify", "--terms", rules,
    "--tape", dualOld.label + "=" + dualOld.path, "--width", "3", "--receipt", dualReceiptPath),
    { valid: true, differences: [] });

  // 审计回查：可核对表示、当时签发的原字节、与后来格式副本的关系。
  const traced = invoke(0, "trace", ...dualArgs, "--width", "1", "--bid", "dual", "--dealer", "Amber",
    "--receipt", dualReceiptPath);
  assert.equal(traced.pendingVerification, false);
  assert.equal(traced.summary.equivalentPairs, 1);
  const traceQuote = traced.quotes[0];
  assert.equal(traceQuote.signing.label, "DualAlpha");
  assert.equal(traceQuote.signing.format, "semicolon");
  assert.deepEqual(traceQuote.occurrences.map((o: { label: string; format: string; fate: string }) =>
    [o.label, o.format, o.fate]), [
    ["DualAlpha", "semicolon", "applied"],
    ["DualBeta", "length", "deduped_copy"],
    ["DualAlpha", "semicolon", "signing_active"],
    ["DualBeta", "length", "deduped_copy"],
  ]);
  assert.equal(traced.receipt.receiptShaValid, true);
  assert.equal(traced.receipt.originReplacementProven, false);
  assert.deepEqual(traced.receipt.equivalentOtherFormatCopies, [
    { label: "DualBeta", format: "length", copyOf: "DualAlpha" },
  ]);
  assert.equal(traced.receipt.evidence[0].diskOk, true);
  assert.match(traced.receipt.conclusion, /不能证明签发原件被替换/);
  const traceOut = join(temp, "trace-report.json");
  invoke(0, "trace", ...dualArgs, "--receipt", dualReceiptPath, "--out", traceOut);
  assert.equal(JSON.parse(await readFile(traceOut, "utf8")).tender, "demo");

  // 新格式中某个可影响投标的字段被改：同号两份都待核、拒绝签发；
  // 旧回执不能因为另一种格式的文件被收存就证明原件换过。
  const changedRows = [
    bid("dual", 1, "Short", 45, 50, 70, '双格式;备注"同"\n行'),
    bid("dual", 2, "Short", 41, 50, 80),
  ];
  const dualChanged = await written("DualGamma", "Amber", changedRows, "DualEnv", "length");
  const conflictArgs = ["--terms", rules,
    "--tape", dualOld.label + "=" + dualOld.path,
    "--tape", dualChanged.label + "=" + dualChanged.path];
  const conflicted = invoke(0, "replay", ...conflictArgs, "--width", "2");
  assert.equal(conflicted.ready, false);
  assert.deepEqual(conflicted.book.envelopes.map((e: { file: string; state: string }) => [e.file, e.state]), [
    ["DualAlpha", "conflicted"],
    ["DualGamma", "conflicted"],
  ]);
  assert.equal(conflicted.lineage.pendingVerification, true);
  assert.deepEqual(conflicted.lineage.groups[0].divergentFields, ["units"]);
  assert.match(invoke(2, "issue", ...conflictArgs, "--out", join(temp, "dual-conflict.json")).error, /incomplete/);
  const conflictTrace = invoke(0, "trace", ...conflictArgs, "--receipt", dualReceiptPath);
  assert.equal(conflictTrace.receipt.originReplacementProven, false);
  assert.equal(conflictTrace.pendingVerification, true);
  assert.match(conflictTrace.receipt.conclusion, /一并待核/);
  assert.deepEqual(invoke(3, "verify", ...conflictArgs, "--receipt", dualReceiptPath),
    { valid: false, differences: ["source_not_ready"] });

  const supplement = await written("Withdraw", "Cedar", [drop("c", 2, 220)], "Update");
  const next = [...files, supplement].flatMap(({ label, path }) => ["--new-tape", label + "=" + path]);
  const difference = invoke(0, "diff", ...args, ...next);
  assert.equal(difference.netUnits, -15);
  assert.ok(difference.awardChanges.some((row: { bid: string; after: unknown }) => row.bid === "c" && row.after === null));

  const original = await readFile(files[1].path);
  await writeFile(files[1].path, original.subarray(0, -3));
  const missing = invoke(0, "replay", ...args, "--width", "2");
  assert.equal(missing.ready, false);
  assert.equal(missing.book.active.some((row: { dealer: string }) => row.dealer === "Birch"), false);
  assert.ok(missing.diagnostics[0].faults.some((row: { code: string }) => row.code === "unfinished_line"));
  assert.match(invoke(2, "issue", ...args, "--out", join(temp, "partial.json")).error, /incomplete/);
  assert.deepEqual(invoke(3, "verify", ...args, "--receipt", output).differences, ["source_not_ready"]);

  console.log("分块原件、双格式兼容与审计回查、修订撤回、不同期限尾差分配、确认回执及残缺文件拦截通过");
} finally {
  await rm(temp, { recursive: true, force: true });
}

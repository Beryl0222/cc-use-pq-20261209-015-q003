import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { amber, birch, cedar, drop, terms } from "./fixtures.js";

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

async function written(label: string, dealer: string, records: string[][], envelope = "Batch") {
  const path = join(temp, label + ".tape");
  const fixture = await json(label, {
    header: { tender: "demo", dealer, envelope },
    records,
    crlf: dealer === "Amber",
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

  console.log("分块原件、修订撤回、不同期限尾差分配、确认回执及残缺文件拦截通过");
} finally {
  await rm(temp, { recursive: true, force: true });
}

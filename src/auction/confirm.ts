import { fields, id, integer, LIMIT_QUANTITY, object } from "../book/catalog.js";
import type { Settlement } from "./settlement.js";

export interface Confirmation {
  dealer: string;
  bid: string;
  tranche: string;
  revision: number;
  units: number;
  credits: string;
  voucher: string;
}

export interface ConfirmationSet {
  tender: string;
  receiptSha256: string;
  rows: Confirmation[];
}

type KnownIssue = "missing" | "unexpected" | "different" | "conflicting" | "voucher_used";

interface ConfirmationLine {
  key: string;
  state: "matched" | KnownIssue;
  expected: { units: number; credits: string; revision: number } | null;
  vouchers: string[];
  differences: string[];
}

export interface ConfirmationReport {
  clean: boolean;
  expected: number;
  matched: number;
  repeated: number;
  schedule: ConfirmationLine[];
  verifiedUnits: number;
  verifiedCredits: string;
}

function creditValue(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value)) {
    throw new Error("credits must be an exact non-negative decimal string");
  }
  return value;
}

function fromRow(value: unknown): Confirmation {
  const row = object(value, "confirmation");
  fields(row, ["dealer", "bid", "tranche", "revision", "units", "credits", "voucher"], "confirmation");
  return {
    dealer: id(row.dealer, "dealer"),
    bid: id(row.bid, "bid"),
    tranche: id(row.tranche, "tranche"),
    revision: integer(row.revision, "revision", 1, 10_000_000),
    units: integer(row.units, "units", 0, LIMIT_QUANTITY),
    credits: creditValue(row.credits),
    voucher: id(row.voucher, "voucher"),
  };
}

export function parseConfirmations(raw: unknown): ConfirmationSet {
  const file = object(raw, "confirmation set");
  fields(file, ["tender", "receiptSha256", "rows"], "confirmation set");
  if (!Array.isArray(file.rows) || file.rows.length > 240_000) {
    throw new Error("confirmation rows exceed replay limit or are invalid");
  }
  if (typeof file.receiptSha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.receiptSha256)) {
    throw new Error("confirmation set must identify its original receipt");
  }
  return { tender: id(file.tender, "tender"), receiptSha256: file.receiptSha256, rows: file.rows.map(fromRow) };
}

function evidenceKey(row: Pick<Confirmation, "dealer" | "bid" | "tranche">): string {
  return row.dealer + "/" + row.tranche + "/" + row.bid;
}

function rowSignature(row: Confirmation): string {
  return JSON.stringify([row.revision, row.units, row.credits, row.voucher]);
}

export function compareConfirmations(
  tender: string, digest: string, settlement: Settlement, received: ConfirmationSet,
): ConfirmationReport {
  if (received.tender !== tender || received.receiptSha256 !== digest) {
    throw new Error("confirmations belong to another receipt or tender");
  }
  const approved = new Map(settlement.lines.map(row => [evidenceKey(row), row]));
  const byKey = new Map<string, Map<string, Confirmation>>();
  const claimedVouchers = new Map<string, Set<string>>();
  let repeated = 0;
  for (const item of received.rows) {
    const key = evidenceKey(item);
    const old = byKey.get(key) ?? new Map<string, Confirmation>();
    const signature = rowSignature(item);
    const references = claimedVouchers.get(item.voucher) ?? new Set<string>();
    references.add(key);
    claimedVouchers.set(item.voucher, references);
    if (old.has(signature)) {
      repeated++;
    }
    old.set(signature, item);
    byKey.set(key, old);
  }
  const keys = [...new Set([...approved.keys(), ...byKey.keys()])].sort();
  let matched = 0;
  let verifiedUnits = 0;
  let verifiedCredits = BigInt(0);
  const schedule = keys.map(key => {
    const known = approved.get(key);
    const observed = [...(byKey.get(key)?.values() ?? [])];
    const vouchers = [...new Set(observed.map(row => row.voucher))].sort();
    const line: ConfirmationLine = {
      key, vouchers, differences: [], state: "matched",
      expected: known ? { units: known.awarded, credits: known.scheduledCredits, revision: known.revision } : null,
    };
    if (vouchers.some(voucher => claimedVouchers.get(voucher)!.size > 1)) {
      line.state = "voucher_used";
    } else if (!known) {
      line.state = "unexpected";
    } else if (!observed.length) {
      line.state = "missing";
    } else if (observed.length > 1) {
      line.state = "conflicting";
    } else {
      const row = observed[0];
      if (row.revision !== known.revision) {
        line.differences.push("revision");
      }
      if (row.units !== known.awarded) {
        line.differences.push("units");
      }
      if (row.credits !== known.scheduledCredits) {
        line.differences.push("credits");
      }
      if (line.differences.length) {
        line.state = "different";
      } else {
        matched++;
        verifiedUnits += row.units;
        verifiedCredits += BigInt(row.credits);
      }
    }
    return line;
  });
  return { clean: schedule.every(line => line.state === "matched"), expected: approved.size,
    matched, repeated, schedule, verifiedUnits, verifiedCredits: verifiedCredits.toString() };
}

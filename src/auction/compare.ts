import type { Review } from "../receipt/release.js";
import type { AwardLine } from "./settlement.js";

interface ClearingDifference {
  key: string;
  beforeUnits: number;
  afterUnits: number;
  beforeRate: number | null;
  afterRate: number | null;
}

interface AwardDifference {
  dealer: string;
  tranche: string;
  bid: string;
  before: AwardLine | null;
  after: AwardLine | null;
  changed: ("units" | "rate" | "credits" | "revision" | "proof")[];
}

export interface ChangeReport {
  tender: string;
  beforeReady: boolean;
  afterReady: boolean;
  bookChanged: boolean;
  clearingChanges: ClearingDifference[];
  awardChanges: AwardDifference[];
  netUnits: number;
  netCredits: string;
}

function key(row: AwardLine): string {
  return JSON.stringify([row.dealer, row.tranche, row.bid]);
}

function differences(before: AwardLine | null, after: AwardLine | null): AwardDifference["changed"] {
  const changed: AwardDifference["changed"] = [];
  if ((before?.awarded ?? 0) !== (after?.awarded ?? 0)) {
    changed.push("units");
  }
  if (before?.clearingRate !== after?.clearingRate) {
    changed.push("rate");
  }
  if (before?.scheduledCredits !== after?.scheduledCredits) {
    changed.push("credits");
  }
  if (before?.revision !== after?.revision) {
    changed.push("revision");
  }
  if (before?.evidence.sha256 !== after?.evidence.sha256
      || before?.evidence.file !== after?.evidence.file || before?.evidence.from !== after?.evidence.from) {
    changed.push("proof");
  }
  return changed;
}

export function compareReviews(before: Review, after: Review): ChangeReport {
  if (before.tender !== after.tender || before.termsSha256 !== after.termsSha256) {
    throw new Error("review comparison requires the same tender terms");
  }
  const clearingChanges: ClearingDifference[] = [];
  const later = new Map(after.tranches.map(row => [row.tranche, row]));
  for (const tr of before.tranches) {
    const now = later.get(tr.tranche);
    if (!now) {
      throw new Error("review omits tranche " + tr.tranche);
    }
    if (tr.awards !== now.awards || tr.cutoff !== now.cutoff) {
      clearingChanges.push({ key: tr.tranche, beforeUnits: tr.awards, afterUnits: now.awards,
        beforeRate: tr.cutoff, afterRate: now.cutoff });
    }
  }
  const previous = new Map(before.settlement.lines.map(row => [key(row), row]));
  const revised = new Map(after.settlement.lines.map(row => [key(row), row]));
  const awardChanges: AwardDifference[] = [];
  for (const id of [...new Set([...previous.keys(), ...revised.keys()])].sort()) {
    const a = previous.get(id) ?? null;
    const b = revised.get(id) ?? null;
    const row = a ?? b!;
    const changed = differences(a, b);
    if (changed.length) {
      awardChanges.push({ dealer: row.dealer, tranche: row.tranche, bid: row.bid,
        before: a, after: b, changed });
    }
  }
  const active = (review: Review) => JSON.stringify(review.book.active.map(row =>
    [row.dealer, row.tranche, row.id, row.revision, row.rate, row.units, row.at, row.source.sha256]));
  return {
    tender: after.tender,
    beforeReady: before.ready,
    afterReady: after.ready,
    bookChanged: active(before) !== active(after),
    clearingChanges, awardChanges,
    netUnits: after.settlement.totals.units - before.settlement.totals.units,
    netCredits: (BigInt(after.settlement.totals.credits) - BigInt(before.settlement.totals.credits)).toString(),
  };
}

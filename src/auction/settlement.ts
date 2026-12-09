import type { Terms } from "../book/catalog.js";
import type { Book } from "../book/reconcile.js";
import type { Share, TrancheAward } from "./allocate.js";

export interface AwardLine {
  dealer: string;
  bid: string;
  revision: number;
  tranche: string;
  offered: number;
  awarded: number;
  entryRate: number;
  clearingRate: number;
  scheduledCredits: string;
  evidence: Share["evidence"];
}

export interface Settlement {
  lines: AwardLine[];
  dealers: {
    dealer: string;
    activeUnits: number;
    awardedUnits: number;
    credits: string;
    headroom: number;
    awardsByTranche: { tranche: string; units: number }[];
  }[];
  totals: {
    active: number;
    units: number;
    credits: string;
    supply: number;
    unsold: number;
  };
}

const FACE_CREDITS = BigInt(10_000);
const RATE_SCALE = BigInt(100_000);

export function simulatedCredits(quantity: number, clearingRate: number): bigint {
  const amount = BigInt(quantity) * FACE_CREDITS * (RATE_SCALE + BigInt(clearingRate));
  return (amount + RATE_SCALE / BigInt(2)) / RATE_SCALE;
}

interface Summary {
  units: number;
  credits: bigint;
  awards: Map<string, number>;
}

export function settle(terms: Terms, book: Book, tranches: TrancheAward[]): Settlement {
  const lines: AwardLine[] = [];
  const totalByDealer = new Map<string, Summary>();
  const activeByDealer = new Map<string, number>();
  let allocated = 0;
  let offered = 0;
  let supply = 0;
  let credits = BigInt(0);
  for (const row of book.active) {
    activeByDealer.set(row.dealer, (activeByDealer.get(row.dealer) ?? 0) + row.units);
    offered += row.units;
  }
  for (const tranche of tranches) {
    supply += tranche.supply;
    let units = 0;
    for (const level of tranche.levels) {
      for (const award of level.order) {
        if (award.awarded < 0 || award.awarded > award.offered) {
          throw new Error("invalid award in " + tranche.tranche);
        }
        if (award.awarded === 0) {
          continue;
        }
        if (tranche.cutoff === null || award.rate > tranche.cutoff) {
          throw new Error("award has no valid clearing rate");
        }
        const charge = simulatedCredits(award.awarded, tranche.cutoff);
        const summary = totalByDealer.get(award.dealer) ?? {
          units: 0,
          credits: BigInt(0),
          awards: new Map<string, number>(),
        };
        summary.units += award.awarded;
        summary.credits += charge;
        summary.awards.set(tranche.tranche, (summary.awards.get(tranche.tranche) ?? 0) + award.awarded);
        totalByDealer.set(award.dealer, summary);
        units += award.awarded;
        credits += charge;
        lines.push({
          dealer: award.dealer, bid: award.bid, revision: award.revision, tranche: tranche.tranche,
          offered: award.offered, awarded: award.awarded, entryRate: award.rate,
          clearingRate: tranche.cutoff, scheduledCredits: charge.toString(), evidence: award.evidence,
        });
      }
    }
    if (units !== tranche.awards || units + tranche.remaining !== tranche.supply) {
      throw new Error("tranche allocation does not balance");
    }
    allocated += units;
  }
  const dealers = terms.dealers.map(dealer => {
    const activeUnits = activeByDealer.get(dealer.id) ?? 0;
    const summary = totalByDealer.get(dealer.id);
    if (activeUnits > dealer.limit || (summary && summary.units > activeUnits)) {
      throw new Error("dealer award exceeds active volume");
    }
    return {
      dealer: dealer.id, activeUnits, awardedUnits: summary?.units ?? 0,
      credits: summary?.credits.toString() ?? "0",
      headroom: dealer.limit - activeUnits,
      awardsByTranche: (summary ? [...summary.awards] : []).map(([tranche, units]) => ({ tranche, units })),
    };
  });
  return { lines, dealers, totals: { active: offered, units: allocated, credits: credits.toString(),
    supply, unsold: supply - allocated } };
}

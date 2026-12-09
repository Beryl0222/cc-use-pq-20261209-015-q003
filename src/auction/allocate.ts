import type { Terms, Tranche } from "../book/catalog.js";
import type { ActiveBid, Book } from "../book/reconcile.js";

export interface Share {
  dealer: string;
  bid: string;
  revision: number;
  offered: number;
  rate: number;
  awarded: number;
  stage: "full" | "edge" | "out";
  evidence: ActiveBid["source"];
}

export interface Level {
  rate: number;
  demand: number;
  awards: number;
  order: Share[];
}

export interface TrancheAward {
  tranche: string;
  supply: number;
  demand: number;
  awards: number;
  remaining: number;
  cutoff: number | null;
  status: "none" | "underfilled" | "filled";
  levels: Level[];
}

interface Remainder {
  index: number;
  base: number;
  remainder: bigint;
}

export function priority(a: ActiveBid, b: ActiveBid): number {
  return a.at - b.at || (a.dealer < b.dealer ? -1 : a.dealer > b.dealer ? 1 : 0)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function splitLevel(bids: ActiveBid[], remaining: number, demand: number): number[] {
  if (remaining === 0) {
    return bids.map(() => 0);
  }
  if (remaining === demand) {
    return bids.map(row => row.units);
  }
  if (remaining < 0 || remaining > demand) {
    throw new Error("cannot distribute units outside available demand");
  }
  let floorSum = 0;
  const denominator = BigInt(demand);
  const fractions: Remainder[] = bids.map((bid, index) => {
    const numerator = BigInt(remaining) * BigInt(bid.units);
    const base = Number(numerator / denominator);
    floorSum += base;
    return { index, base, remainder: numerator % denominator };
  });
  const ranked = fractions.slice().sort((a, b) =>
    a.remainder === b.remainder ? priority(bids[a.index], bids[b.index])
      : a.remainder > b.remainder ? -1 : 1);
  const extra = remaining - floorSum;
  for (let i = 0; i < extra; i++) {
    ranked[i].base++;
  }
  return fractions.map(row => row.base);
}

function awardTranche(tranche: Tranche, bids: ActiveBid[]): TrancheAward {
  const grouped = new Map<number, ActiveBid[]>();
  for (const bid of bids) {
    const level = grouped.get(bid.rate) ?? [];
    level.push(bid);
    grouped.set(bid.rate, level);
  }
  const levels: Level[] = [];
  let remaining = tranche.supply;
  let demand = 0;
  let cutoff: number | null = null;
  for (const rate of [...grouped.keys()].sort((a, b) => a - b)) {
    const offered = grouped.get(rate)!.sort(priority);
    const total = offered.reduce((n, row) => n + row.units, 0);
    const available = Math.min(total, remaining);
    const fill = splitLevel(offered, available, total);
    levels.push({
      rate,
      demand: total,
      awards: available,
      order: offered.map((row, index) => ({
        dealer: row.dealer,
        bid: row.id,
        revision: row.revision,
        offered: row.units,
        awarded: fill[index],
        rate,
        stage: available === 0 ? "out" : available === total ? "full" : "edge",
        evidence: row.source,
      })),
    });
    demand += total;
    remaining -= available;
    if (available > 0) {
      cutoff = rate;
    }
  }
  return {
    tranche: tranche.key,
    supply: tranche.supply,
    demand,
    awards: tranche.supply - remaining,
    remaining,
    cutoff,
    status: demand === 0 ? "none" : remaining > 0 ? "underfilled" : "filled",
    levels,
  };
}

export function allocate(terms: Terms, book: Book): TrancheAward[] {
  const byTranche = new Map<string, ActiveBid[]>();
  for (const row of book.active) {
    const section = byTranche.get(row.tranche) ?? [];
    section.push(row);
    byTranche.set(row.tranche, section);
  }
  return terms.tranches.map(tranche => awardTranche(tranche, byTranche.get(tranche.key) ?? []));
}

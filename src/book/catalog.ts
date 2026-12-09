export const LIMIT_QUANTITY = 100_000_000;
export const LIMIT_TIME = 86_400_000;

export interface Tranche {
  key: string;
  supply: number;
  minRate: number;
  maxRate: number;
  opensAt: number;
  closesAt: number;
}

export interface Dealer {
  id: string;
  validFrom: number;
  validUntil: number;
  limit: number;
  tranches: string[];
}

export interface Terms {
  id: string;
  tranches: Tranche[];
  dealers: Dealer[];
}

export function object(data: unknown, where: string): Record<string, unknown> {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(where + " must be an object");
  }
  return data as Record<string, unknown>;
}

export function fields(data: Record<string, unknown>, keys: string[], where: string): void {
  for (const key of Object.keys(data)) {
    if (!keys.includes(key)) {
      throw new Error("unexpected " + where + " field " + key);
    }
  }
}

export function integer(data: unknown, where: string, min: number, max: number): number {
  if (typeof data !== "number" || !Number.isSafeInteger(data) || data < min || data > max) {
    throw new Error(where + " must be an integer in range");
  }
  return data;
}

export function id(data: unknown, where: string): string {
  if (typeof data !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(data)) {
    throw new Error(where + " must be a short identifier");
  }
  return data;
}

export function numeric(data: string, where: string, min: number, max: number): number {
  if (!/^(0|[1-9]\d{0,9})$/.test(data)) {
    throw new Error(where + " is not a canonical decimal integer");
  }
  return integer(Number(data), where, min, max);
}

function items(data: unknown, where: string, min: number, max: number): unknown[] {
  if (!Array.isArray(data) || data.length < min || data.length > max) {
    throw new Error(where + " has an invalid number of entries");
  }
  return data;
}

function unique<T>(entries: T[], key: (value: T) => string, where: string): T[] {
  if (new Set(entries.map(key)).size !== entries.length) {
    throw new Error("duplicated " + where);
  }
  return entries.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

function readTranche(value: unknown): Tranche {
  const tr = object(value, "tranche");
  fields(tr, ["key", "supply", "minRate", "maxRate", "opensAt", "closesAt"], "tranche");
  const opensAt = integer(tr.opensAt, "opensAt", 0, LIMIT_TIME - 1);
  const minRate = integer(tr.minRate, "minRate", 0, 99_999);
  return {
    key: id(tr.key, "tranche key"),
    supply: integer(tr.supply, "supply", 1, LIMIT_QUANTITY),
    minRate,
    maxRate: integer(tr.maxRate, "maxRate", minRate, 100_000),
    opensAt,
    closesAt: integer(tr.closesAt, "closesAt", opensAt + 1, LIMIT_TIME),
  };
}

function readDealer(value: unknown, known: ReadonlySet<string>): Dealer {
  const d = object(value, "dealer");
  fields(d, ["id", "validFrom", "validUntil", "limit", "tranches"], "dealer");
  const tranches = items(d.tranches, "dealer tranches", 1, known.size)
    .map(value => id(value, "dealer tranche"));
  for (const tranche of tranches) {
    if (!known.has(tranche)) {
      throw new Error("dealer references unknown tranche " + tranche);
    }
  }
  const validFrom = integer(d.validFrom, "validFrom", 0, LIMIT_TIME - 1);
  return {
    id: id(d.id, "dealer id"),
    validFrom,
    validUntil: integer(d.validUntil, "validUntil", validFrom + 1, LIMIT_TIME),
    limit: integer(d.limit, "dealer limit", 1, LIMIT_QUANTITY),
    tranches: unique(tranches, x => x, "dealer tranche"),
  };
}

export function parseTerms(data: unknown): Terms {
  const values = object(data, "terms");
  fields(values, ["id", "tranches", "dealers"], "terms");
  const tranches = unique(items(values.tranches, "tranches", 1, 40).map(readTranche),
    tr => tr.key, "tranche");
  const known = new Set(tranches.map(tr => tr.key));
  return {
    id: id(values.id, "tender ID"),
    tranches,
    dealers: unique(items(values.dealers, "dealers", 1, 1000).map(value => readDealer(value, known)),
      d => d.id, "dealer"),
  };
}

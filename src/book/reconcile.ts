import type { Dealer, Terms, Tranche } from "./catalog.js";
import type { Envelope, Operation, SourceSpan } from "../ingress/envelope.js";
import type { WireFormat } from "../ingress/segments.js";
import { semanticFingerprint } from "./semantic.js";

export interface ActiveBid {
  dealer: string;
  id: string;
  tranche: string;
  revision: number;
  units: number;
  rate: number;
  at: number;
  source: SourceSpan;
}

export interface Decision {
  dealer: string;
  bidId: string;
  revision: number;
  action: Operation["type"];
  status: "applied" | "rejected";
  cause: string;
  source: SourceSpan;
  supersedes?: SourceSpan;
}

export interface Book {
  active: ActiveBid[];
  decisions: Decision[];
  envelopes: {
    file: string;
    dealer: string | null;
    envelope: string | null;
    format: WireFormat;
    digest: string;
    bytes: number;
    state: "accepted" | "duplicate" | "incomplete" | "unregistered" | "conflicted";
    records: number;
    /** Canonical hash of the decoded logical records; null when no header was read. */
    semanticSha256: string | null;
    /** Role inside its same-institution/same-envelope representation group. */
    representation: "primary" | "exact_copy" | "format_copy" | "none";
    /** Label of the primary representation this row duplicates. */
    copyOf: string | null;
  }[];
  blocked: boolean;
}

interface Pending {
  dealer: Dealer;
  action: Operation;
}

const plainOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function prepare(terms: Terms, envelopes: Envelope[]): { source: Book["envelopes"]; pending: Pending[] } {
  const dealers = new Map(terms.dealers.map(value => [value.id, value]));
  const ids = new Set<string>();
  const source: Book["envelopes"] = [];
  const pending: Pending[] = [];
  const groups = new Map<string, Envelope[]>();
  for (const file of envelopes.slice().sort((a, b) => plainOrder(a.file, b.file))) {
    if (ids.has(file.file)) {
      throw new Error("duplicate input file label: " + file.file);
    }
    ids.add(file.file);
    const record: Book["envelopes"][number] = {
      file: file.file,
      dealer: file.header?.dealer ?? null,
      envelope: file.header?.envelope ?? null,
      format: file.format,
      digest: file.digest,
      bytes: file.bytes,
      records: file.records.length,
      state: "incomplete",
      semanticSha256: file.header ? semanticFingerprint(file) : null,
      representation: "none",
      copyOf: null,
    };
    source.push(record);
    if (!file.complete || !file.header) {
      continue;
    }
    const { tender, dealer, envelope } = file.header;
    if (tender !== terms.id || !dealers.has(dealer)) {
      record.state = "unregistered";
      continue;
    }
    const key = dealer + "/" + envelope;
    const group = groups.get(key) ?? [];
    group.push(file);
    groups.set(key, group);
  }
  const statuses = new Map(source.map(row => [row.file, row]));
  for (const group of groups.values()) {
    // Identity is the decoded logical content, so a semicolon original and a
    // length-segment transcode of the same envelope are one representation set.
    const classes = new Map<string, Envelope[]>();
    for (const file of group) {
      const fingerprint = semanticFingerprint(file);
      const bucket = classes.get(fingerprint) ?? [];
      bucket.push(file);
      classes.set(fingerprint, bucket);
    }
    if (classes.size > 1) {
      // Any genuine logical divergence (including a bid-affecting field) quarantines
      // every representation of the same institution/envelope: all stay pending.
      for (const file of group) {
        statuses.get(file.file)!.state = "conflicted";
      }
      continue;
    }
    const ordered = group.slice().sort((a, b) => plainOrder(a.file, b.file));
    const primary = ordered[0]!;
    statuses.get(primary.file)!.state = "accepted";
    statuses.get(primary.file)!.representation = "primary";
    for (const file of ordered.slice(1)) {
      const row = statuses.get(file.file)!;
      row.state = "duplicate";
      row.copyOf = primary.file;
      row.representation = file.digest === primary.digest ? "exact_copy" : "format_copy";
    }
    const dealer = dealers.get(primary.header!.dealer)!;
    for (const action of primary.records) {
      pending.push({ dealer, action });
    }
  }
  return { source, pending };
}

interface Position {
  revision: number;
  bid: ActiveBid | null;
  source: SourceSpan;
}

class Registry {
  private readonly positions = new Map<string, Position>();
  private readonly outstanding = new Map<string, number>();
  private readonly tranches: Map<string, Tranche>;

  constructor(terms: Terms) {
    this.tranches = new Map(terms.tranches.map(tranche => [tranche.key, tranche]));
  }

  private invalid(
    dealer: Dealer, action: Operation, before: Position | undefined,
  ): string | undefined {
    if (action.revision !== (before?.revision ?? 0) + 1) {
      return "revision";
    }
    if (action.at < dealer.validFrom || action.at >= dealer.validUntil) {
      return "dealer_time";
    }
    if (action.type === "drop" && !before?.bid) {
      return "no_active_bid";
    }
    const trancheKey = action.type === "bid" ? action.tranche : before!.bid!.tranche;
    const tranche = this.tranches.get(trancheKey);
    if (!tranche || !dealer.tranches.includes(trancheKey)) {
      return "tranche_access";
    }
    if (before?.bid && before.bid.tranche !== trancheKey) {
      return "tranche_changed";
    }
    if (action.at < tranche.opensAt || action.at >= tranche.closesAt) {
      return "tranche_time";
    }
    if (action.type === "bid") {
      if (action.rate < tranche.minRate || action.rate > tranche.maxRate) {
        return "required_rate";
      }
      const total = (this.outstanding.get(dealer.id) ?? 0) - (before?.bid?.units ?? 0) + action.units;
      if (total > dealer.limit) {
        return "dealer_limit";
      }
    }
  }

  record(dealer: Dealer, action: Operation, conflicted: boolean): Decision {
    const key = dealer.id + "/" + action.bidId;
    const before = this.positions.get(key);
    const result: Decision = {
      dealer: dealer.id, bidId: action.bidId, revision: action.revision, action: action.type,
      status: "rejected", cause: "", source: action.source,
    };
    const cause = conflicted ? "concurrent_revision" : this.invalid(dealer, action, before);
    if (cause) {
      result.cause = cause;
      return result;
    }
    const bid: ActiveBid | null = action.type === "bid"
      ? { dealer: dealer.id, id: action.bidId, tranche: action.tranche, units: action.units,
        rate: action.rate, at: action.at, revision: action.revision, source: action.source }
      : null;
    const total = (this.outstanding.get(dealer.id) ?? 0) - (before?.bid?.units ?? 0) + (bid?.units ?? 0);
    this.outstanding.set(dealer.id, total);
    this.positions.set(key, { revision: action.revision, bid, source: action.source });
    result.status = "applied";
    result.cause = bid ? (before?.bid ? "replaced" : "placed") : "withdrawn";
    if (before) {
      result.supersedes = before.source;
    }
    return result;
  }

  active(): ActiveBid[] {
    return [...this.positions.values()].flatMap(value => value.bid ? [value.bid] : [])
      .sort((a, b) => plainOrder(a.tranche, b.tranche) || plainOrder(a.dealer, b.dealer) || plainOrder(a.id, b.id));
  }
}

function key(item: Pending): string {
  return JSON.stringify([item.action.at, item.dealer.id, item.action.bidId, item.action.revision]);
}

export function reconcile(terms: Terms, files: Envelope[]): Book {
  const { source, pending } = prepare(terms, files);
  const registry = new Registry(terms);
  const count = new Map<string, number>();
  for (const row of pending) {
    const anchor = key(row);
    count.set(anchor, (count.get(anchor) ?? 0) + 1);
  }
  pending.sort((a, b) => a.action.at - b.action.at || plainOrder(a.dealer.id, b.dealer.id)
    || plainOrder(a.action.bidId, b.action.bidId) || a.action.revision - b.action.revision
    || plainOrder(a.action.source.file, b.action.source.file) || a.action.source.from - b.action.source.from);
  const decisions = pending.map(item => registry.record(item.dealer, item.action, (count.get(key(item)) ?? 0) > 1));
  return {
    active: registry.active(),
    decisions,
    envelopes: source,
    blocked: !source.some(item => item.state === "accepted")
      || source.some(item => item.state !== "accepted" && item.state !== "duplicate")
      || decisions.some(item => item.cause === "concurrent_revision"),
  };
}

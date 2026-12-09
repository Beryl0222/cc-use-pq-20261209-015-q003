import { sha256 } from "../ingress/delimited.js";
import type { Envelope, Operation } from "../ingress/envelope.js";

/**
 * 跨格式的逻辑内容身份。
 *
 * 分号文本与长度分段只是两种字节包装：解码后得到的逻辑记录完全一致时，
 * 它们是同一封套的不同“可核对表示”，而不是两封相冲的内容。
 * 指纹只覆盖解码后的字段值，不覆盖换行、引号、长度前缀等包装字节。
 */

export function canonicalOperation(op: Operation): unknown[] {
  return op.type === "bid"
    ? ["BID", op.bidId, op.revision, op.tranche, op.units, op.rate, op.at, op.note]
    : ["DROP", op.bidId, op.revision, op.at, op.note];
}

export function operationFingerprint(op: Operation): string {
  return sha256(JSON.stringify(canonicalOperation(op)));
}

export function envelopeSemanticValue(envelope: Envelope): unknown {
  return {
    kind: "tenor-envelope-logical-v1",
    header: envelope.header
      ? [envelope.header.version, envelope.header.tender, envelope.header.dealer, envelope.header.envelope]
      : null,
    records: envelope.records.map(canonicalOperation),
  };
}

export function semanticFingerprint(envelope: Envelope): string {
  return sha256(JSON.stringify(envelopeSemanticValue(envelope)));
}

/** Field names per logical record position; only these can move a bid. */
const BID_FIELDS = ["action", "bidId", "revision", "tranche", "units", "rate", "at", "note"] as const;
const DROP_FIELDS = ["action", "bidId", "revision", "at", "note"] as const;

export interface OperationFieldDiff {
  rowIndex: number;
  field: string;
  bidAffecting: boolean;
  left: unknown;
  right: unknown;
}

export interface EnvelopeContentDiff {
  recordCount: { left: number; right: number };
  fields: OperationFieldDiff[];
  bidAffecting: boolean;
}

function fieldName(action: string, position: number): string {
  const names = action === "DROP" ? DROP_FIELDS : BID_FIELDS;
  return names[position] ?? "column" + position;
}

/** Positional comparison of two decoded envelopes' logical records. */
export function diffEnvelopes(left: Envelope, right: Envelope): EnvelopeContentDiff {
  const fields: OperationFieldDiff[] = [];
  const count = Math.max(left.records.length, right.records.length);
  let bidAffecting = false;
  for (let i = 0; i < count; i++) {
    const a = left.records[i];
    const b = right.records[i];
    if (!a || !b) {
      fields.push({ rowIndex: i, field: "record_presence", bidAffecting: true,
        left: a ? canonicalOperation(a) : null, right: b ? canonicalOperation(b) : null });
      bidAffecting = true;
      continue;
    }
    const ca = canonicalOperation(a);
    const cb = canonicalOperation(b);
    const width = Math.max(ca.length, cb.length);
    for (let p = 0; p < width; p++) {
      if (JSON.stringify(ca[p]) !== JSON.stringify(cb[p])) {
        const name = fieldName(String(ca[0] ?? cb[0]), p);
        const affecting = name !== "note" && name !== "action";
        if (affecting) {
          bidAffecting = true;
        }
        fields.push({ rowIndex: i, field: name, bidAffecting: affecting,
          left: ca[p] ?? null, right: cb[p] ?? null });
      }
    }
  }
  return { recordCount: { left: left.records.length, right: right.records.length }, fields, bidAffecting };
}

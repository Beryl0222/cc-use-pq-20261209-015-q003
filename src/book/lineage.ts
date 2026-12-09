import { sha256 } from "../ingress/delimited.js";
import type { Envelope, Operation, SourceSpan } from "../ingress/envelope.js";
import type { WireFormat } from "../ingress/segments.js";
import type { Settlement } from "../auction/settlement.js";
import type { Book, Decision } from "./reconcile.js";
import { diffEnvelopes, operationFingerprint } from "./semantic.js";
import { stable } from "./stable.js";

/**
 * 回查同一笔有效报价的全部可核对表示：
 *  - 每份收件的格式、整包摘要、完整性与在对账中的角色；
 *  - 每条修改在各份原件中的字节区间与语义指纹；
 *  - 哪一份原字节的区间被当前有效簿/签发证据引用（signing）；
 *  - 表示之间是同字节、跨格式转码等价，还是内容相冲。
 */

export interface RepresentationFile {
  label: string;
  dealer: string | null;
  envelope: string | null;
  format: WireFormat;
  digest: string;
  bytes: number;
  complete: boolean;
  state: Book["envelopes"][number]["state"];
  representation: Book["envelopes"][number]["representation"];
  copyOf: string | null;
  semanticSha256: string | null;
  faultCodes: string[];
}

export type OccurrenceFate =
  | "signing_active"
  | "signing_terminal_drop"
  | "applied"
  | "rejected"
  | "deduped_copy"
  | "quarantined"
  | "incomplete_file"
  | "unregistered";

export interface OperationOccurrence {
  label: string;
  format: WireFormat;
  rowIndex: number;
  action: Operation["type"];
  bidId: string;
  revision: number;
  at: number;
  note: string;
  tranche: string | null;
  units: number | null;
  rate: number | null;
  semanticSha256: string;
  span: SourceSpan;
  fate: OccurrenceFate;
  decisionCause: string | null;
}

export interface SigningOrigin {
  label: string;
  format: WireFormat;
  digest: string;
  span: SourceSpan;
  semanticSha256: string;
  revision: number;
  action: Operation["type"];
  at: number;
  fate: "signing_active" | "signing_terminal_drop";
}

export interface QuoteLineage {
  dealer: string;
  bid: string;
  occurrences: OperationOccurrence[];
  signing: SigningOrigin | null;
  award: {
    tranche: string;
    revision: number;
    units: number;
    awarded: number;
    clearingRate: number;
    credits: string;
  } | null;
  /** True when any representation of this quote's envelope group is quarantined. */
  pendingVerification: boolean;
}

export interface RepresentationRelationship {
  a: string;
  b: string;
  kind: "identical_bytes" | "format_transcode_equivalent" | "semantic_divergence";
  semanticSha256A: string | null;
  semanticSha256B: string | null;
  bidAffectingDifferences: string[];
}

export interface EnvelopeGroupLineage {
  key: string;
  dealer: string;
  envelope: string;
  members: RepresentationFile[];
  unified: boolean;
  pendingVerification: boolean;
  relationships: RepresentationRelationship[];
  divergentFields: string[];
}

export interface LineageReport {
  tender: string;
  ready: boolean;
  blocked: boolean;
  pendingVerification: boolean;
  files: RepresentationFile[];
  groups: EnvelopeGroupLineage[];
  quotes: QuoteLineage[];
}

const spanKey = (file: string, from: number) => file + "#" + from;

function operationSummary(op: Operation): Pick<OperationOccurrence,
  "action" | "bidId" | "revision" | "at" | "note" | "tranche" | "units" | "rate"> {
  if (op.type === "bid") {
    return { action: "bid", bidId: op.bidId, revision: op.revision, at: op.at, note: op.note,
      tranche: op.tranche, units: op.units, rate: op.rate };
  }
  return { action: "drop", bidId: op.bidId, revision: op.revision, at: op.at, note: op.note,
    tranche: null, units: null, rate: null };
}

export function buildLineage(
  tender: string,
  envelopes: Envelope[],
  book: Book,
  settlement: Settlement,
): LineageReport {
  const bookRows = new Map(book.envelopes.map(row => [row.file, row]));
  const decisionsBySpan = new Map<string, Decision>();
  const terminalDrops = new Map<string, Decision>();
  for (const decision of book.decisions) {
    decisionsBySpan.set(spanKey(decision.source.file, decision.source.from), decision);
    if (decision.action === "drop" && decision.status === "applied") {
      terminalDrops.set(decision.dealer + "/" + decision.bidId, decision);
    }
  }
  const activeByQuote = new Map(book.active.map(bid => [bid.dealer + "/" + bid.id, bid]));
  const awardsByQuote = new Map(settlement.lines.map(line => [line.dealer + "/" + line.bid, line]));

  const files: RepresentationFile[] = envelopes.map(env => {
    const row = bookRows.get(env.file);
    return {
      label: env.file,
      dealer: env.header?.dealer ?? row?.dealer ?? null,
      envelope: env.header?.envelope ?? row?.envelope ?? null,
      format: env.format,
      digest: env.digest,
      bytes: env.bytes,
      complete: env.complete,
      state: row?.state ?? (env.complete ? "accepted" : "incomplete"),
      representation: row?.representation ?? "none",
      copyOf: row?.copyOf ?? null,
      semanticSha256: row?.semanticSha256 ?? null,
      faultCodes: env.faults.map(fault => fault.code),
    };
  }).sort((a, b) => a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
  const filesByLabel = new Map(files.map(file => [file.label, file]));

  // Envelope groups follow the same institution/envelope number identity as reconcile.
  const groupMap = new Map<string, Envelope[]>();
  for (const env of envelopes) {
    if (!env.header) {
      continue;
    }
    const key = env.header.dealer + "/" + env.header.envelope;
    const group = groupMap.get(key) ?? [];
    group.push(env);
    groupMap.set(key, group);
  }
  const groups: EnvelopeGroupLineage[] = [];
  const groupPendingLabels = new Set<string>();
  for (const [key, rawMembers] of groupMap) {
    const [dealer, envelope] = key.split("/");
    const members = rawMembers.slice()
      .sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
    const memberFiles = members.map(env => filesByLabel.get(env.file)!).filter(Boolean);
    const fingerprints = new Set(memberFiles.map(file => file.semanticSha256).filter((v): v is string => Boolean(v)));
    const unified = fingerprints.size <= 1;
    const relationships: RepresentationRelationship[] = [];
    const divergentFields = new Set<string>();
    let pendingVerification = false;
    for (const member of memberFiles) {
      if (member.state === "conflicted") {
        pendingVerification = true;
        groupPendingLabels.add(member.label);
      }
    }
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i]!;
        const b = members[j]!;
        const fa = filesByLabel.get(a.file)!;
        const fb = filesByLabel.get(b.file)!;
        if (a.digest === b.digest) {
          relationships.push({ a: a.file, b: b.file, kind: "identical_bytes",
            semanticSha256A: fa.semanticSha256, semanticSha256B: fb.semanticSha256,
            bidAffectingDifferences: [] });
        } else if (fa.semanticSha256 && fa.semanticSha256 === fb.semanticSha256) {
          relationships.push({ a: a.file, b: b.file, kind: "format_transcode_equivalent",
            semanticSha256A: fa.semanticSha256, semanticSha256B: fb.semanticSha256,
            bidAffectingDifferences: [] });
        } else {
          const diff = diffEnvelopes(a, b);
          const affecting = [...new Set(diff.fields.filter(field => field.bidAffecting)
            .map(field => field.field))];
          for (const name of affecting) {
            divergentFields.add(name);
          }
          if (diff.bidAffecting) {
            pendingVerification = true;
            groupPendingLabels.add(a.file);
            groupPendingLabels.add(b.file);
          }
          relationships.push({ a: a.file, b: b.file, kind: "semantic_divergence",
            semanticSha256A: fa.semanticSha256, semanticSha256B: fb.semanticSha256,
            bidAffectingDifferences: affecting });
        }
      }
    }
    relationships.sort((a, b) => a.a + ">" + a.b < b.a + ">" + b.b ? -1
      : a.a + ">" + a.b > b.a + ">" + b.b ? 1 : 0);
    groups.push({ key, dealer: dealer!, envelope: envelope!, members: memberFiles,
      unified, pendingVerification, relationships, divergentFields: [...divergentFields].sort() });
  }
  groups.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  // Quote-level occurrences across every representation of the same dealer/bid ID.
  const quoteMap = new Map<string, QuoteLineage>();
  const ensureQuote = (dealer: string, bid: string): QuoteLineage => {
    const key = dealer + "/" + bid;
    let quote = quoteMap.get(key);
    if (!quote) {
      quote = { dealer, bid, occurrences: [], signing: null, award: null, pendingVerification: false };
      quoteMap.set(key, quote);
    }
    return quote;
  };

  envelopes.forEach(env => {
    const file = filesByLabel.get(env.file)!;
    env.records.forEach((op, index) => {
      const quote = ensureQuote(env.header?.dealer ?? bookRows.get(env.file)?.dealer ?? "?", op.bidId);
      const key = spanKey(op.source.file, op.source.from);
      const decision = decisionsBySpan.get(key);
      const active = activeByQuote.get(quote.dealer + "/" + op.bidId);
      const terminalDrop = terminalDrops.get(quote.dealer + "/" + op.bidId);
      let fate: OccurrenceFate;
      if (active && op.source.file === active.source.file && op.source.from === active.source.from) {
        fate = "signing_active";
      } else if (!active && terminalDrop && op.source.file === terminalDrop.source.file
          && op.source.from === terminalDrop.source.from) {
        fate = "signing_terminal_drop";
      } else if (file.state === "conflicted" || groupPendingLabels.has(env.file)) {
        fate = "quarantined";
      } else if (file.state === "incomplete") {
        fate = "incomplete_file";
      } else if (file.state === "unregistered") {
        fate = "unregistered";
      } else if (file.state === "duplicate") {
        fate = "deduped_copy";
      } else if (decision) {
        fate = decision.status === "applied" ? "applied" : "rejected";
      } else {
        fate = "applied";
      }
      const occurrence: OperationOccurrence = {
        label: env.file,
        format: env.format,
        rowIndex: index,
        ...operationSummary(op),
        semanticSha256: operationFingerprint(op),
        span: op.source,
        fate,
        decisionCause: decision?.status === "rejected" ? decision.cause : null,
      };
      quote.occurrences.push(occurrence);
      // The signing origin of a live quote is the bytes of its active revision.
      // A terminal withdrawal only becomes the signing origin when nothing is active.
      if (fate === "signing_active") {
        quote.signing = {
          label: env.file, format: env.format, digest: env.digest, span: op.source,
          semanticSha256: occurrence.semanticSha256, revision: op.revision, action: op.type,
          at: op.at, fate,
        };
      }
      if (file.state === "conflicted" || groupPendingLabels.has(env.file)) {
        quote.pendingVerification = true;
      }
    });
  });

  for (const quote of quoteMap.values()) {
    if (quote.signing) {
      continue;
    }
    const terminal = quote.occurrences.find(occurrence => occurrence.fate === "signing_terminal_drop");
    if (terminal) {
      quote.signing = {
        label: terminal.label, format: terminal.format, digest: filesByLabel.get(terminal.label)!.digest,
        span: terminal.span, semanticSha256: terminal.semanticSha256, revision: terminal.revision,
        action: "drop", at: terminal.at, fate: "signing_terminal_drop",
      };
    }
  }

  const quotes = [...quoteMap.values()].map(quote => {
    quote.occurrences.sort((a, b) => a.at - b.at || a.revision - b.revision
      || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0) || a.span.from - b.span.from);
    const award = awardsByQuote.get(quote.dealer + "/" + quote.bid);
    quote.award = award ? {
      tranche: award.tranche, revision: award.revision, units: award.offered,
      awarded: award.awarded, clearingRate: award.clearingRate, credits: award.scheduledCredits,
    } : null;
    return quote;
  }).sort((a, b) => a.dealer < b.dealer ? -1 : a.dealer > b.dealer ? 1
    : a.bid < b.bid ? -1 : a.bid > b.bid ? 1 : 0);

  return {
    tender,
    ready: book.blocked === false,
    blocked: book.blocked,
    pendingVerification: files.some(file => file.state === "conflicted"),
    files,
    groups,
    quotes,
  };
}

export interface ReceiptInputBinding {
  label: string;
  receiptDigest: string;
  currentDigest: string | null;
  status: "matches" | "changed" | "absent";
  receiptFormat: WireFormat | null;
  currentFormat: WireFormat | null;
  legacy: boolean;
}

export interface ReceiptEvidenceBinding {
  dealer: string;
  bid: string;
  tranche: string;
  revision: number;
  file: string;
  from: number;
  to: number;
  sha256: string;
  currentSpanSha: string | null;
  status: "matches" | "missing";
  diskOk: boolean | null;
  diskError: string | null;
}

export interface ReceiptBinding {
  receiptSha256: string | null;
  receiptShaValid: boolean | null;
  tender: string | null;
  inputs: ReceiptInputBinding[];
  evidence: ReceiptEvidenceBinding[];
  originReplacementProven: boolean;
  equivalentOtherFormatCopies: { label: string; format: WireFormat; copyOf: string }[];
  conclusion: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Correlate a previously issued receipt with the representations currently received.
 * A same-content copy in another wire format is a transcode relationship; only the
 * exact receipt-bound bytes going missing or changing can prove an original replaced.
 */
export function bindReceipt(report: LineageReport, receipt: unknown): ReceiptBinding | null {
  if (!isRecord(receipt) || typeof receipt.sha256 !== "string" || !Array.isArray(receipt.inputs)) {
    return null;
  }
  const suppliedSha = receipt.sha256 as string;
  const body = { ...receipt };
  delete body.sha256;
  const receiptShaValid = /^[0-9a-f]{64}$/.test(suppliedSha)
    ? sha256(stable(body)) === suppliedSha
    : false;
  const currentByLabel = new Map(report.files.map(file => [file.label, file]));
  const occurrences = report.quotes.flatMap(quote => quote.occurrences);
  const occurrenceBySpan = new Map(occurrences.map(o => [spanKey(o.label, o.span.from), o]));

  const inputs: ReceiptInputBinding[] = (receipt.inputs as unknown[]).map(raw => {
    const row = isRecord(raw) ? raw : {};
    const label = String(row.file ?? "");
    const receiptDigest = typeof row.digest === "string" ? row.digest : "";
    const current = currentByLabel.get(label) ?? null;
    const receiptFormat = row.format === "length" || row.format === "semicolon" ? row.format : null;
    return {
      label,
      receiptDigest,
      currentDigest: current?.digest ?? null,
      status: !current ? "absent" : current.digest === receiptDigest ? "matches" : "changed",
      receiptFormat,
      currentFormat: current?.format ?? null,
      legacy: receiptFormat === null,
    };
  });

  const settlement = isRecord(receipt.settlement) && Array.isArray(receipt.settlement.lines)
    ? receipt.settlement.lines as unknown[]
    : [];
  const evidence: ReceiptEvidenceBinding[] = [];
  for (const rawLine of settlement) {
    if (!isRecord(rawLine) || !isRecord(rawLine.evidence)) {
      continue;
    }
    const ev = rawLine.evidence as Record<string, unknown>;
    const file = String(ev.file ?? "");
    const from = Number(ev.from);
    const to = Number(ev.to);
    const hash = String(ev.sha256 ?? "");
    const occurrence = occurrenceBySpan.get(spanKey(file, from));
    evidence.push({
      dealer: String(rawLine.dealer ?? ""),
      bid: String(rawLine.bid ?? ""),
      tranche: String(rawLine.tranche ?? ""),
      revision: Number(rawLine.revision ?? 0),
      file, from, to, sha256: hash,
      currentSpanSha: occurrence?.span.sha256 ?? null,
      status: occurrence && occurrence.span.sha256 === hash ? "matches" : "missing",
      diskOk: null,
      diskError: null,
    });
  }

  const boundLabels = new Set(inputs.filter(i => i.status === "matches").map(i => i.label));
  // Relationship is read from the representation graph, not from the reconciler's
  // label-order primary: a receipt-bound original keeps its identity even when a later
  // copy happens to sort earlier as the replay's primary evidence.
  const equivalentOtherFormatCopies: ReceiptBinding["equivalentOtherFormatCopies"] = [];
  for (const group of report.groups) {
    for (const rel of group.relationships) {
      if (rel.kind !== "format_transcode_equivalent") {
        continue;
      }
      if (boundLabels.has(rel.a) && !boundLabels.has(rel.b)) {
        equivalentOtherFormatCopies.push({ label: rel.b, format: currentByLabel.get(rel.b)?.format ?? "length", copyOf: rel.a });
      }
      if (boundLabels.has(rel.b) && !boundLabels.has(rel.a)) {
        equivalentOtherFormatCopies.push({ label: rel.a, format: currentByLabel.get(rel.a)?.format ?? "semicolon", copyOf: rel.b });
      }
    }
  }

  const originReplacementProven = inputs.some(i => i.status !== "matches")
    || evidence.some(e => e.status !== "matches");

  let conclusion: string;
  if (originReplacementProven) {
    const changed = inputs.filter(i => i.status !== "matches").map(i => i.label);
    const brokenEvidence = evidence.filter(e => e.status !== "matches").length;
    conclusion = "回执绑定的原字节在当前收件中"
      + (changed.length ? "缺失或摘要不一致：" + changed.join(", ") : "存在")
      + (brokenEvidence ? `；另有 ${brokenEvidence} 处签发证据区间无法对上` : "")
      + "，可认定原件字节发生变化。";
  } else if (equivalentOtherFormatCopies.length) {
    conclusion = "回执绑定的原字节仍在且摘要一致；"
      + equivalentOtherFormatCopies.map(c => c.label + "（" + (c.format === "length" ? "长度分段" : "分号文本") + "）")
        .join("、")
      + " 只是同一逻辑内容的另一种格式表示（转码等价），批复或收存该副本不能证明签发原件被替换。";
  } else {
    conclusion = "回执绑定的每份原件与签发证据区间均能在当前收件中逐字节对上。";
  }
  if (!originReplacementProven && report.pendingVerification) {
    conclusion += " 另有同号封套存在可影响投标的内容分歧，相关表示已一并待核。";
  }

  return {
    receiptSha256: /^[0-9a-f]{64}$/.test(suppliedSha) ? suppliedSha : null,
    receiptShaValid,
    tender: typeof receipt.tender === "string" ? receipt.tender : null,
    inputs,
    evidence,
    originReplacementProven,
    equivalentOtherFormatCopies,
    conclusion,
  };
}

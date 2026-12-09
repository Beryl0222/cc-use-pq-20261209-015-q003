import { link, open, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { parseTerms, object, fields, type Terms } from "../book/catalog.js";
import { reconcile, type Book } from "../book/reconcile.js";
import { sha256, MAX_ROW_BYTES } from "../ingress/delimited.js";
import { readEnvelope, type Envelope, type SourceSpan } from "../ingress/envelope.js";
import { allocate, type TrancheAward } from "../auction/allocate.js";
import { settle, type Settlement } from "../auction/settlement.js";

export interface TapeInput {
  file: string;
  path: string;
}

export interface Review {
  tender: string;
  termsSha256: string;
  ready: boolean;
  book: Book;
  tranches: TrancheAward[];
  settlement: Settlement;
  diagnostics: { file: string; faults: Envelope["faults"] }[];
}

export const MAX_FILES = 256;

export function stable(value: unknown, depth = 0): string {
  if (depth > 64) {
    throw new Error("receipt nesting exceeds limit");
  }
  if (Array.isArray(value)) {
    return "[" + value.map(item => stable(item, depth + 1)).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const rows = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return "{" + rows.map(([key, child]) => JSON.stringify(key) + ":" + stable(child, depth + 1)).join(",") + "}";
  }
  const scalar = JSON.stringify(value);
  if (scalar === undefined) {
    throw new Error("receipt has an unsupported value");
  }
  return scalar;
}

export function makeReview(rawTerms: unknown, envelopes: Envelope[]): Review {
  const terms: Terms = parseTerms(rawTerms);
  const book = reconcile(terms, envelopes);
  const tranches = allocate(terms, book);
  const settlement = settle(terms, book, tranches);
  return {
    tender: terms.id,
    termsSha256: sha256(stable(terms)),
    ready: !book.blocked,
    book,
    tranches,
    settlement,
    diagnostics: envelopes.filter(entry => entry.faults.length).map(({ file, faults }) => ({ file, faults }))
      .sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
  };
}

export async function replay(terms: unknown, inputs: TapeInput[], width: number): Promise<Review> {
  if (!Number.isInteger(width) || width < 1 || width > 1024 * 1024) {
    throw new Error("width must be between 1 and 1048576");
  }
  if (!inputs.length || inputs.length > MAX_FILES || new Set(inputs.map(input => input.file)).size !== inputs.length) {
    throw new Error("input requires unique labels within file limit");
  }
  const files: Envelope[] = [];
  let total = 0;
  for (const item of inputs) {
    const file = await readEnvelope(item.file, item.path, width);
    total += file.records.length + file.faults.length;
    if (total > 240_000) {
      throw new Error("review exceeds its retained record limit");
    }
    files.push(file);
  }
  return makeReview(terms, files);
}

export interface BatchReceipt {
  version: 1;
  tender: string;
  termsSha256: string;
  inputs: Book["envelopes"];
  approvedBookSha256: string;
  tranches: { tranche: string; demand: number; units: number; cutoff: number | null; unsold: number }[];
  settlement: Settlement;
  sha256: string;
}

export function issue(review: Review): BatchReceipt {
  if (!review.ready) {
    throw new Error("cannot issue with incomplete, conflicting or unregistered input");
  }
  const payload: Omit<BatchReceipt, "sha256"> = {
    version: 1,
    tender: review.tender,
    termsSha256: review.termsSha256,
    inputs: review.book.envelopes,
    approvedBookSha256: sha256(stable({ active: review.book.active, decisions: review.book.decisions })),
    tranches: review.tranches.map(t => ({ tranche: t.tranche, demand: t.demand, units: t.awards,
      cutoff: t.cutoff, unsold: t.remaining })),
    settlement: review.settlement,
  };
  return { ...payload, sha256: sha256(stable(payload)) };
}

const receiptKeys = ["version", "tender", "termsSha256", "inputs", "approvedBookSha256",
  "tranches", "settlement", "sha256"];

export function verify(review: Review, receipt: unknown): { valid: boolean; differences: string[] } {
  if (!review.ready) {
    return { valid: false, differences: ["source_not_ready"] };
  }
  const candidate = object(receipt, "receipt");
  fields(candidate, receiptKeys, "receipt");
  const { sha256: supplied, ...body } = candidate;
  const differences = [];
  if (supplied !== sha256(stable(body))) {
    differences.push("sha256");
  }
  const actual = issue(review);
  for (const name of receiptKeys.filter(key => key !== "sha256") as (keyof BatchReceipt)[]) {
    if (!Object.hasOwn(body, name) || stable(body[name]) !== stable(actual[name])) {
      differences.push(name);
    }
  }
  return { valid: differences.length === 0, differences };
}

export async function readEvidence(ref: SourceSpan, files: TapeInput[]): Promise<string> {
  const path = files.find(row => row.file === ref.file)?.path;
  if (!path || !Number.isSafeInteger(ref.from) || !Number.isSafeInteger(ref.to) || ref.from < 0
      || ref.to <= ref.from || ref.to - ref.from > MAX_ROW_BYTES) {
    throw new Error("evidence span or file is invalid");
  }
  const result = Buffer.alloc(ref.to - ref.from);
  const file = await open(path, "r");
  try {
    for (let filled = 0; filled < result.length;) {
      const { bytesRead } = await file.read(result, filled, result.length - filled, ref.from + filled);
      if (!bytesRead) {
        throw new Error("original evidence ends prematurely");
      }
      filled += bytesRead;
    }
  } finally {
    await file.close();
  }
  if (sha256(result) !== ref.sha256) {
    throw new Error("original bytes differ from recorded evidence");
  }
  return result.toString("utf8");
}

export async function writeNew(path: string, value: string | Uint8Array): Promise<void> {
  const part = join(dirname(path), "." + basename(path) + "." + randomUUID() + ".tmp");
  try {
    await writeFile(part, value, { flag: "wx", mode: 0o600 });
    await link(part, path);
  } finally {
    await unlink(part).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
    });
  }
}

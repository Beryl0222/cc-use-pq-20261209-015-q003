import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { id, LIMIT_QUANTITY, LIMIT_TIME, numeric } from "../book/catalog.js";
import { encodeRow, sha256, TapeDecoder, type ByteSpan, type TapeEvent } from "./delimited.js";
import {
  LengthFrameDecoder,
  SEMICOLON_FORMAT,
  sniffWireFormat,
  type WireFormat,
} from "./segments.js";

export interface SourceSpan extends ByteSpan {
  file: string;
}

export interface KeyFields {
  bidId: string;
  revision: number;
  at: number;
  note: string;
}

export type Operation = (KeyFields &
  ({ type: "bid"; tranche: string; units: number; rate: number } | { type: "drop" })) &
  { source: SourceSpan };

export interface Header {
  version: 1;
  tender: string;
  dealer: string;
  envelope: string;
}

export interface Envelope {
  header: Header | null;
  file: string;
  /** Wire encoding actually detected for this read-only original. */
  format: WireFormat;
  digest: string;
  bytes: number;
  records: Operation[];
  complete: boolean;
  faults: { code: string; source: SourceSpan | null; message?: string }[];
}

const MAX_OPERATIONS = 80_000;
const MAX_FAULTS = 10_000;

function expectWidth(columns: string[], width: number): void {
  if (columns.length !== width) {
    throw new Error("wrong column count for " + columns[0]);
  }
}

function parseHeader(columns: string[]): Header {
  expectWidth(columns, 5);
  if (columns[0] !== "OPEN" || columns[1] !== "1") {
    throw new Error("expected OPEN version 1");
  }
  return { version: 1, tender: id(columns[2], "tender"), dealer: id(columns[3], "dealer"),
    envelope: id(columns[4], "envelope") };
}

function common(columns: string[], atIndex: number): KeyFields {
  const note = columns[atIndex + 1];
  if (note.includes("\0") || Buffer.byteLength(note) > 4096) {
    throw new Error("invalid operator note");
  }
  return {
    bidId: id(columns[1], "bid ID"),
    revision: numeric(columns[2], "revision", 1, 10_000_000),
    at: numeric(columns[atIndex], "event time", 0, LIMIT_TIME),
    note,
  };
}

function parseOperation(columns: string[], source: SourceSpan): Operation {
  switch (columns[0]) {
    case "BID":
      expectWidth(columns, 8);
      return {
        type: "bid", ...common(columns, 6),
        tranche: id(columns[3], "tranche"),
        units: numeric(columns[4], "units", 1, LIMIT_QUANTITY),
        rate: numeric(columns[5], "rate", 0, 100_000),
        source,
      };
    case "DROP":
      expectWidth(columns, 5);
      return { type: "drop", ...common(columns, 3), source };
    default:
      throw new Error("unsupported action " + columns[0]);
  }
}

export class EnvelopeReader {
  private bodyHash = createHash("sha256");
  private sourceHash = createHash("sha256");
  private readonly records: Operation[] = [];
  private readonly faults: Envelope["faults"] = [];
  private parser: TapeDecoder | LengthFrameDecoder | null = null;
  private sniffPrefix = Buffer.alloc(0);
  private format: WireFormat | null = null;
  private header: Header | null = null;
  private footer = false;
  private physicalRows = 0;
  private firstRow = true;
  private size = 0;
  private output: Envelope | undefined;

  constructor(private readonly file: string) {
    // The wire format is decided from the leading bytes so a single reader accepts
    // both the legacy semicolon text and the new length-segment framing.
  }

  private activate(format: WireFormat): void {
    this.format = format;
    this.parser = format === "length"
      ? new LengthFrameDecoder(event => this.accept(event))
      : new TapeDecoder(event => this.accept(event));
  }

  private fault(code: string, source: SourceSpan | null, message?: string): void {
    if (this.faults.length >= MAX_FAULTS) {
      throw new Error("too many invalid records in " + this.file);
    }
    this.faults.push(message ? { code, source, message } : { code, source });
  }

  private accept(event: TapeEvent): void {
    const source = { ...event.span, file: this.file };
    const before = this.firstRow;
    this.firstRow = false;
    if (event.kind === "fault") {
      this.fault(event.code, source);
      return;
    }
    if (this.footer) {
      this.fault("after_end", source);
      return;
    }
    const { columns, raw } = event;
    if (before) {
      try {
        this.header = parseHeader(columns);
      } catch (error) {
        this.fault("header", source, (error as Error).message);
      }
      return;
    }
    if (columns[0] === "END") {
      this.close(columns, source);
      return;
    }
    this.physicalRows++;
    if (this.physicalRows > MAX_OPERATIONS) {
      throw new Error("envelope has too many operations");
    }
    this.bodyHash.update(raw);
    try {
      this.records.push(parseOperation(columns, source));
    } catch (error) {
      this.fault("operation", source, (error as Error).message);
    }
  }

  private close(columns: string[], source: SourceSpan): void {
    this.footer = true;
    const expected = this.bodyHash.digest("hex");
    try {
      expectWidth(columns, 3);
      if (numeric(columns[1], "END count", 0, MAX_OPERATIONS) !== this.physicalRows) {
        this.fault("body_count", source);
      }
      if (columns[2] !== expected) {
        this.fault("body_digest", source);
      }
    } catch (error) {
      this.fault("footer", source, (error as Error).message);
    }
  }

  push(bytes: Uint8Array): void {
    if (this.output) {
      throw new Error("envelope already closed");
    }
    this.sourceHash.update(bytes);
    this.size += bytes.length;
    if (this.parser) {
      this.parser.push(bytes);
      return;
    }
    this.sniffPrefix = Buffer.concat([this.sniffPrefix, Buffer.from(bytes)]);
    const decision = sniffWireFormat(this.sniffPrefix);
    if (decision === "pending") {
      return;
    }
    this.activate(decision);
    const prefix = this.sniffPrefix;
    this.sniffPrefix = Buffer.alloc(0);
    this.parser!.push(prefix);
  }

  finish(): Envelope {
    if (this.output) {
      return this.output;
    }
    if (!this.parser) {
      // Empty input or a prefix that never reached a format decision: keep the
      // historical semicolon diagnosis (missing header/end) for such bytes.
      this.activate(SEMICOLON_FORMAT);
      if (this.sniffPrefix.length > 0) {
        this.parser!.push(this.sniffPrefix);
      }
      this.sniffPrefix = Buffer.alloc(0);
    }
    this.parser!.finish();
    if (!this.header) {
      this.fault("missing_header", null);
    }
    if (!this.footer) {
      this.fault("missing_end", null);
    }
    this.output = {
      header: this.header,
      file: this.file,
      format: this.format ?? SEMICOLON_FORMAT,
      digest: this.sourceHash.digest("hex"),
      bytes: this.size,
      records: this.records,
      complete: this.faults.length === 0,
      faults: this.faults,
    };
    return this.output;
  }
}

export function pack(header: Header, body: string[][], newline: "\r\n" | "\n" = "\n"): Buffer {
  if (body.length > MAX_OPERATIONS) {
    throw new Error("envelope has too many operations");
  }
  const raw = Buffer.concat(body.map(columns => encodeRow(columns, newline)));
  const open = encodeRow(["OPEN", String(header.version), header.tender, header.dealer, header.envelope], newline);
  const end = encodeRow(["END", String(body.length), sha256(raw)], newline);
  return Buffer.concat([open, raw, end]);
}

export async function readEnvelope(file: string, path: string, size: number): Promise<Envelope> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      throw new Error("expected a regular tape file");
    }
    if (before.size > BigInt(96 * 1024 * 1024)) {
      throw new Error("file exceeds replay byte limit");
    }
    const reader = new EnvelopeReader(file);
    const stream = handle.createReadStream({ highWaterMark: size, autoClose: false });
    for await (const chunk of stream) {
      reader.push(chunk as Buffer);
    }
    const result = reader.finish();
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || BigInt(result.bytes) !== before.size) {
      throw new Error("input changed during replay: " + file);
    }
    return result;
  } finally {
    await handle.close();
  }
}

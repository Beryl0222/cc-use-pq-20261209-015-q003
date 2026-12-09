import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";

export const MAX_ROW_BYTES = 16_384;
export const MAX_COLUMNS = 24;
const SEMI = 59;
const QUOTE = 34;
const LF = 10;
const CR = 13;

export interface ByteSpan {
  from: number;
  to: number;
  sha256: string;
}

export type TapeEvent =
  | { kind: "row"; columns: string[]; span: ByteSpan; raw: Buffer }
  | { kind: "fault"; code: string; span: ByteSpan };

type State = "begin" | "plain" | "quoted" | "after_quote" | "after_cr" | "reject";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

class EvidenceBuffer {
  private readonly hash = createHash("sha256");
  private readonly temp = Buffer.alloc(1024);
  private readonly sample = Buffer.alloc(MAX_ROW_BYTES);
  private offset = 0;

  get size(): number {
    return this.offset;
  }

  push(byte: number): void {
    const index = this.offset % this.temp.length;
    this.temp[index] = byte;
    if (this.offset < this.sample.length) {
      this.sample[this.offset] = byte;
    }
    this.offset++;
    if (index === this.temp.length - 1) {
      this.hash.update(this.temp);
    }
  }

  close(from: number): ByteSpan {
    this.hash.update(this.temp.subarray(0, this.offset % this.temp.length));
    return { from, to: from + this.offset, sha256: this.hash.digest("hex") };
  }

  bytes(): Buffer {
    if (this.offset > this.sample.length) {
      throw new Error("rejected row has no complete in-memory copy");
    }
    return Buffer.from(this.sample.subarray(0, this.offset));
  }
}

export class TapeDecoder {
  private state: State = "begin";
  private offset = 0;
  private start = 0;
  private ending = "";
  private columns: string[] = [];
  private part: number[] = [];
  private evidence = new EvidenceBuffer();
  private reason = "";
  private closed = false;
  private readonly report: (event: TapeEvent) => void;

  constructor(report: (event: TapeEvent) => void) {
    this.report = report;
  }

  private reject(code: string): void {
    this.state = "reject";
    this.reason ||= code;
  }

  private field(): void {
    if (this.columns.length === MAX_COLUMNS) {
      this.reject("too_many_columns");
      return;
    }
    try {
      this.columns.push(decoder.decode(Uint8Array.from(this.part)));
      this.part = [];
    } catch {
      this.reject("invalid_utf8");
    }
  }

  private emit(code?: string): void {
    const span = this.evidence.close(this.start);
    const reason = this.reason || code;
    if (reason) {
      this.report({ kind: "fault", code: reason, span });
    } else {
      this.report({ kind: "row", columns: this.columns, span, raw: this.evidence.bytes() });
    }
    this.start = span.to;
    this.evidence = new EvidenceBuffer();
    this.state = "begin";
    this.ending = "";
    this.columns = [];
    this.part = [];
    this.reason = "";
  }

  private boundary(byte: number): void {
    if (byte === SEMI) {
      this.field();
      if (!this.reason) {
        this.state = "begin";
      }
    } else if (byte === LF) {
      this.field();
      this.emit();
    } else if (byte === CR) {
      this.field();
      this.ending = this.reason;
      this.state = "after_cr";
    } else if (this.state === "after_quote") {
      this.reject("after_quote");
    } else {
      this.part.push(byte);
      this.state = "plain";
    }
  }

  private read(byte: number): void {
    this.evidence.push(byte);
    this.offset++;
    if (this.evidence.size > MAX_ROW_BYTES && this.state !== "reject") {
      this.reject("row_too_long");
    }
    switch (this.state) {
      case "reject":
        if (byte === LF) {
          this.emit();
        }
        return;
      case "after_cr":
        if (byte === LF) {
          this.emit(this.ending || undefined);
        } else {
          this.reject("bare_cr");
        }
        return;
      case "quoted":
        if (byte === QUOTE) {
          this.state = "after_quote";
        } else {
          this.part.push(byte);
        }
        return;
      case "after_quote":
        if (byte === QUOTE) {
          this.part.push(byte);
          this.state = "quoted";
        } else {
          this.boundary(byte);
        }
        return;
      case "begin":
        if (byte === QUOTE) {
          this.state = "quoted";
        } else {
          this.boundary(byte);
        }
        return;
      case "plain":
        if (byte === QUOTE) {
          this.reject("quote_in_plain_field");
        } else {
          this.boundary(byte);
        }
    }
  }

  push(chunk: Uint8Array): void {
    if (this.closed) {
      throw new Error("input already ended");
    }
    if (this.offset + chunk.length > 96 * 1024 * 1024) {
      throw new Error("file exceeds replay byte limit");
    }
    for (const byte of chunk) {
      this.read(byte);
    }
  }

  finish(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.evidence.size > 0) {
      this.emit(this.state === "quoted" ? "unclosed_quote" : "unfinished_line");
    }
  }
}

export function encodeRow(columns: string[], newline: "\r\n" | "\n" = "\n"): Buffer {
  if (!columns.length || columns.length > MAX_COLUMNS) {
    throw new Error("invalid number of columns");
  }
  const row = columns.map(field => /[;"\r\n]/u.test(field) ? '"' + field.replaceAll('"', '""') + '"' : field)
    .join(";") + newline;
  const bytes = Buffer.from(row, "utf8");
  if (bytes.length > MAX_ROW_BYTES) {
    throw new Error("row exceeds byte limit");
  }
  return bytes;
}

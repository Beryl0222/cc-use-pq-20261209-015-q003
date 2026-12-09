import { TextDecoder } from "node:util";
import { MAX_COLUMNS, MAX_ROW_BYTES, sha256, type ByteSpan, type TapeEvent } from "./delimited.js";
import type { Header } from "./envelope.js";

/**
 * 新台席的“有长度的分段字段”格式（length-segment envelope, version 1）。
 *
 * 字节布局（UTF-8）：
 *   banner := "LSEG/1" LF（兼容 CRLF）
 *   frame  := <bodyLength 十进制> EOL <BODY> EOL
 *   BODY   := FIELD*，FIELD := <payloadByteLength 十进制> ":" <恰好这么多的 UTF-8 字节>
 *
 * 每个字段按自己声明的字节长度取完整内容，载荷内可以出现分号、引号、CR/LF；
 * 一帧是否完整只由帧头声明的 bodyLength 与字段长度决定，与读取分块位置无关。
 * 帧的字节区间（含帧头行与帧尾换行）就是审计用的行证据区间。
 */
export const LENGTH_FORMAT = "length" as const;
export const SEMICOLON_FORMAT = "semicolon" as const;
export type WireFormat = typeof LENGTH_FORMAT | typeof SEMICOLON_FORMAT;

export const LENGTH_MAGIC = "LSEG/1";
const LIMIT_TOTAL = 96 * 1024 * 1024;
const LF = 10;
const CR = 13;
const COLON = 58;

const utf8 = new TextDecoder("utf-8", { fatal: true });

function eolBytes(newline: "\n" | "\r\n"): Buffer {
  return newline === "\r\n" ? Buffer.from([CR, LF]) : Buffer.from([LF]);
}

/** Encode one logical record as a complete length-framed segment row. */
export function encodeLengthRow(columns: string[], newline: "\n" | "\r\n" = "\n"): Buffer {
  if (!columns.length || columns.length > MAX_COLUMNS) {
    throw new Error("invalid number of columns");
  }
  const segments: Buffer[] = [];
  let bodyLength = 0;
  for (const field of columns) {
    const payload = Buffer.from(field, "utf8");
    if (payload.length > MAX_ROW_BYTES) {
      throw new Error("field exceeds byte limit");
    }
    const head = Buffer.from(String(payload.length) + ":", "ascii");
    segments.push(head, payload);
    bodyLength += head.length + payload.length;
  }
  const eol = eolBytes(newline);
  const frame = Buffer.concat([Buffer.from(String(bodyLength), "ascii"), eol,
    Buffer.concat(segments), eol]);
  if (frame.length > MAX_ROW_BYTES) {
    throw new Error("length frame exceeds byte limit");
  }
  return frame;
}

/** Pack a whole envelope in the length-segment wire format. */
export function packLength(
  header: Header,
  body: string[][],
  newline: "\n" | "\r\n" = "\n",
): Buffer {
  if (body.length > 80_000) {
    throw new Error("envelope has too many operations");
  }
  const banner = Buffer.from(LENGTH_MAGIC + (newline === "\r\n" ? "\r\n" : "\n"), "utf8");
  const openFrame = encodeLengthRow(
    ["OPEN", String(header.version), header.tender, header.dealer, header.envelope], newline);
  const detail = Buffer.concat(body.map(columns => encodeLengthRow(columns, newline)));
  const endFrame = encodeLengthRow(["END", String(body.length), sha256(detail)], newline);
  return Buffer.concat([banner, openFrame, detail, endFrame]);
}

/**
 * Decide which wire format a leading prefix belongs to.
 * Returns "pending" while the prefix is too short to tell (the caller keeps buffering).
 */
export function sniffWireFormat(prefix: Buffer): WireFormat | "pending" {
  if (prefix.length === 0) {
    return "pending";
  }
  const lf = prefix.indexOf(LF);
  if (lf >= 0) {
    const line = prefix.subarray(0, lf);
    const text = line.toString("ascii").replace(/\r$/, "");
    if (/^LSEG\/[0-9]+$/.test(text)) {
      return LENGTH_FORMAT;
    }
    if (text.startsWith("OPEN;")) {
      return SEMICOLON_FORMAT;
    }
    // A complete but unknown first line: let the format-specific decoder diagnose it.
    return SEMICOLON_FORMAT;
  }
  const magicLf = Buffer.from(LENGTH_MAGIC + "\n", "ascii");
  const magicCrlf = Buffer.from(LENGTH_MAGIC + "\r\n", "ascii");
  // A cut may land inside the banner, including between CR and LF of a CRLF banner.
  if ([magicLf, magicCrlf].some(candidate =>
    prefix.length <= candidate.length && candidate.subarray(0, prefix.length).equals(prefix))) {
    return "pending";
  }
  // Old envelopes always begin with the ASCII record OPEN.
  return SEMICOLON_FORMAT;
}

function spanOf(from: number, bytes: Buffer): ByteSpan {
  return { from, to: from + bytes.length, sha256: sha256(bytes) };
}

function parseFrameBody(body: Buffer): string[] {
  const columns: string[] = [];
  let p = 0;
  while (p < body.length) {
    const digitsStart = p;
    while (p < body.length && body[p]! >= 48 && body[p]! <= 57) {
      p++;
    }
    if (p === digitsStart || p >= body.length || body[p] !== COLON) {
      throw new Error("bad segment length prefix");
    }
    const declared = Number(body.subarray(digitsStart, p).toString("ascii"));
    p++; // consume ':'
    if (!Number.isSafeInteger(declared) || declared < 0 || declared > MAX_ROW_BYTES) {
      throw new Error("segment length out of range");
    }
    if (p + declared > body.length) {
      throw new Error("segment payload is shorter than its declared length");
    }
    const payload = body.subarray(p, p + declared);
    let value: string;
    try {
      value = utf8.decode(payload);
    } catch {
      throw new Error("invalid_utf8");
    }
    columns.push(value);
    p += declared;
    if (columns.length > MAX_COLUMNS) {
      throw new Error("too_many_columns");
    }
  }
  return columns;
}

/**
 * Streaming decoder for length-segment envelopes.
 * Feeding it the same bytes in any chunk cut yields the same events;
 * a frame is only emitted once every declared byte is available.
 */
export class LengthFrameDecoder {
  private buffer = Buffer.alloc(0);
  private baseOffset = 0;
  private totalBytes = 0;
  private phase: "banner" | "frames" = "banner";
  private closed = false;
  private readonly report: (event: TapeEvent) => void;

  constructor(report: (event: TapeEvent) => void) {
    this.report = report;
  }

  push(chunk: Uint8Array): void {
    if (this.closed) {
      throw new Error("input already ended");
    }
    this.totalBytes += chunk.length;
    if (this.totalBytes > LIMIT_TOTAL) {
      throw new Error("file exceeds replay byte limit");
    }
    this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
    this.pump(false);
  }

  finish(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.pump(true);
    if (this.buffer.length > 0 && this.phase === "frames") {
      // A frame header or frame body was cut off by EOF: no quote may be updated.
      const partial = this.buffer;
      this.report({ kind: "fault", code: "unfinished_frame", span: spanOf(this.baseOffset, partial) });
      this.buffer = Buffer.alloc(0);
    } else if (this.buffer.length > 0 && this.phase === "banner") {
      const partial = this.buffer;
      this.report({ kind: "fault", code: "bad_format_magic", span: spanOf(0, partial) });
      this.buffer = Buffer.alloc(0);
    }
  }

  private consume(count: number): void {
    this.buffer = this.buffer.subarray(count);
    this.baseOffset += count;
  }

  private pump(eof: boolean): void {
    for (;;) {
      if (this.phase === "banner") {
        const lf = this.buffer.indexOf(LF);
        if (lf < 0) {
          if (eof) {
            this.report({ kind: "fault", code: "bad_format_magic",
              span: spanOf(0, this.buffer) });
            this.consume(this.buffer.length);
            this.phase = "frames";
          }
          return;
        }
        const line = this.buffer.subarray(0, lf).toString("ascii").replace(/\r$/, "");
        if (line !== LENGTH_MAGIC) {
          this.report({ kind: "fault", code: "bad_format_magic",
            span: spanOf(0, this.buffer.subarray(0, lf + 1)) });
        }
        this.consume(lf + 1);
        this.phase = "frames";
        continue;
      }

      // phase === "frames": read one frame whose first line is <bodyLength><EOL>.
      const headerLf = this.buffer.indexOf(LF);
      if (headerLf < 0) {
        return; // header line not complete yet
      }
      const headerLine = this.buffer.subarray(0, headerLf);
      const headerText = headerLine.toString("ascii").replace(/\r$/, "");
      if (!/^(0|[1-9][0-9]{0,9})$/.test(headerText)) {
        // Unparseable frame header: report the header line and resynchronize after its EOL.
        this.report({ kind: "fault", code: "bad_frame_header",
          span: spanOf(this.baseOffset, this.buffer.subarray(0, headerLf + 1)) });
        this.consume(headerLf + 1);
        continue;
      }
      const bodyLength = Number(headerText);
      const headerEnd = headerLf + 1; // bytes of the length line including its LF
      const terminatorAt = headerEnd + bodyLength;
      let terminatorLength = 1;
      if (terminatorAt >= this.buffer.length) {
        return; // body (or terminator) still arriving
      }
      if (this.buffer[terminatorAt] === CR) {
        if (terminatorAt + 1 >= this.buffer.length) {
          return; // wait for the LF of a CRLF terminator
        }
        if (this.buffer[terminatorAt + 1] !== LF) {
          this.reportFaultFrame(headerEnd, bodyLength, "bad_frame_terminator");
          continue;
        }
        terminatorLength = 2;
      } else if (this.buffer[terminatorAt] !== LF) {
        this.reportFaultFrame(headerEnd, bodyLength, "bad_frame_terminator");
        continue;
      }
      const frameLength = headerEnd + bodyLength + terminatorLength;
      if (frameLength > MAX_ROW_BYTES) {
        this.report({ kind: "fault", code: "row_too_long",
          span: spanOf(this.baseOffset, this.buffer.subarray(0, frameLength)) });
        this.consume(frameLength);
        continue;
      }
      const frame = Buffer.from(this.buffer.subarray(0, frameLength));
      const body = frame.subarray(headerEnd, headerEnd + bodyLength);
      const frameStart = this.baseOffset;
      try {
        const columns = parseFrameBody(body);
        this.report({
          kind: "row",
          columns,
          span: { from: frameStart, to: frameStart + frame.length, sha256: sha256(frame) },
          raw: frame,
        });
      } catch (error) {
        const code = (error as Error).message === "invalid_utf8" ? "invalid_utf8"
          : (error as Error).message === "too_many_columns" ? "too_many_columns"
          : "bad_segment";
        this.report({ kind: "fault", code,
          span: { from: frameStart, to: frameStart + frame.length, sha256: sha256(frame) } });
      }
      this.consume(frameLength);
    }
  }

  /** Emit a fault for a frame whose declared boundary is wrong, then skip it. */
  private reportFaultFrame(headerEnd: number, bodyLength: number, code: string): void {
    // The terminator byte is not an EOL where expected; skip through the declared body
    // and the following byte so parsing can resume at the next frame header.
    const skip = Math.min(headerEnd + bodyLength + 1, this.buffer.length);
    this.report({ kind: "fault", code, span: spanOf(this.baseOffset, this.buffer.subarray(0, skip)) });
    this.consume(skip);
  }
}

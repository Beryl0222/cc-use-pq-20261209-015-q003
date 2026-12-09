import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compareReviews } from "./auction/compare.js";
import { compareConfirmations, parseConfirmations } from "./auction/confirm.js";
import { fields, id, object } from "./book/catalog.js";
import { bindReceipt, type LineageReport } from "./book/lineage.js";
import { sha256 } from "./ingress/delimited.js";
import { EnvelopeReader, pack, type Header } from "./ingress/envelope.js";
import { packLength } from "./ingress/segments.js";
import { issue, readEvidence, replay, stable, verify, writeNew, type TapeInput } from "./receipt/release.js";

const traceOptions = ["terms", "tape", "width", "bid", "dealer", "receipt", "out"] as const;

const commands = {
  pack: ["fixture", "out"],
  replay: ["terms", "tape", "width", "out"],
  compare: ["terms", "tape", "widths"],
  issue: ["terms", "tape", "width", "out"],
  verify: ["terms", "tape", "width", "receipt"],
  diff: ["terms", "tape", "new-tape", "width"],
  "check-confirmations": ["terms", "tape", "width", "confirmations"],
  inspect: ["terms", "tape", "width", "bid", "dealer"],
  trace: traceOptions,
  lineage: traceOptions,
  representations: traceOptions,
  audit: traceOptions,
} as const;

class Flags {
  private values = new Map<string, string[]>();

  constructor(tokens: string[], keys: readonly string[]) {
    for (let i = 0; i < tokens.length; i += 2) {
      const key = tokens[i].startsWith("--") ? tokens[i].slice(2) : "";
      const value = tokens[i + 1];
      if (!keys.includes(key) || !value || value.startsWith("--")) {
        throw new Error("bad option: " + tokens[i]);
      }
      const previous = this.values.get(key) ?? [];
      if (previous.length && !["tape", "new-tape"].includes(key)) {
        throw new Error("repeated option: " + key);
      }
      previous.push(value);
      this.values.set(key, previous);
    }
  }

  optional(key: string): string | undefined {
    return this.values.get(key)?.[0];
  }

  require(key: string): string {
    const value = this.optional(key);
    if (!value) {
      throw new Error("option required: --" + key);
    }
    return value;
  }

  inputs(key = "tape"): TapeInput[] {
    const paths = this.values.get(key) ?? [];
    if (!paths.length) {
      throw new Error("provide at least one --tape LABEL=PATH");
    }
    return paths.map(value => {
      const eq = value.indexOf("=");
      if (eq < 1 || eq === value.length - 1) {
        throw new Error("input tape requires a label and path");
      }
      return { file: id(value.slice(0, eq), "tape label"), path: value.slice(eq + 1) };
    });
  }
}

async function readJson(path: string): Promise<unknown> {
  const value = await stat(path);
  if (!value.isFile() || value.size > 32 * 1024 * 1024) {
    throw new Error("expected a JSON file under 32 MiB");
  }
  return JSON.parse(await readFile(path, "utf8"));
}

function chunk(text: string): number {
  if (!/^[1-9]\d{0,6}$/.test(text) || Number(text) > 1024 * 1024) {
    throw new Error("invalid read width");
  }
  return Number(text);
}

function encodeFixture(value: unknown): Buffer {
  const row = object(value, "fixture");
  fields(row, ["header", "records", "crlf", "format"], "fixture");
  const header = object(row.header, "fixture header");
  fields(header, ["tender", "dealer", "envelope"], "fixture header");
  const converted: Header = {
    version: 1,
    tender: id(header.tender, "tender"),
    dealer: id(header.dealer, "dealer"),
    envelope: id(header.envelope, "envelope"),
  };
  if (![true, false, undefined].includes(row.crlf as boolean | undefined)) {
    throw new Error("crlf must be a boolean");
  }
  const format = row.format === undefined ? "semicolon" : row.format;
  if (format !== "semicolon" && format !== "length") {
    throw new Error("fixture format must be semicolon or length");
  }
  if (!Array.isArray(row.records) || row.records.length > 80_000 || !row.records.every(record =>
    Array.isArray(record) && record.every(field => typeof field === "string"))) {
    throw new Error("fixture records must be arrays of strings");
  }
  const newline = row.crlf ? "\r\n" : "\n";
  const buffer = format === "length"
    ? packLength(converted, row.records as string[][], newline)
    : pack(converted, row.records as string[][], newline);
  const verifier = new EnvelopeReader(converted.envelope);
  verifier.push(buffer);
  const envelope = verifier.finish();
  if (!envelope.complete) {
    throw new Error("invalid fixture: " + envelope.faults[0].code + " " + (envelope.faults[0].message ?? ""));
  }
  if (envelope.format !== format) {
    throw new Error("fixture format detection mismatch: expected " + format + " got " + envelope.format);
  }
  return buffer;
}

export async function run(args: string[]): Promise<{ data: unknown; code: number }> {
  const [raw, ...rest] = args;
  const good = (data: unknown) => ({ data, code: 0 });
  if (raw === undefined || raw === "--help") {
    return good({ commands, tape: "LABEL=PATH" });
  }
  if (!Object.hasOwn(commands, raw)) {
    throw new Error("unknown command: " + raw);
  }
  const command = raw as keyof typeof commands;
  const flags = new Flags(rest, commands[command]);
  if (command === "pack") {
    const tape = encodeFixture(await readJson(flags.require("fixture")));
    await writeNew(flags.require("out"), tape);
    return good({ bytes: tape.length });
  }
  const terms = await readJson(flags.require("terms"));
  const inputs = flags.inputs();
  if (command === "compare") {
    const widths = flags.require("widths").split(",").map(chunk);
    if (widths.length < 2 || widths.length > 8 || new Set(widths).size !== widths.length) {
      throw new Error("provide between two and eight distinct widths");
    }
    const views: string[] = [];
    for (const size of widths) {
      views.push(sha256(stable(await replay(terms, inputs, size))));
    }
    const same = views.every(view => view === views[0]);
    return { data: { same, widths }, code: same ? 0 : 3 };
  }
  const width = chunk(flags.optional("width") ?? "65536");
  const review = await replay(terms, inputs, width);
  switch (command) {
    case "replay": {
      const out = flags.optional("out");
      if (out) {
        await writeNew(out, JSON.stringify(review, null, 2) + "\n");
        return good({ ready: review.ready, totals: review.settlement.totals });
      }
      return good(review);
    }
    case "issue": {
      const receipt = issue(review);
      await writeNew(flags.require("out"), JSON.stringify(receipt, null, 2) + "\n");
      return good({ sha256: receipt.sha256, totals: receipt.settlement.totals });
    }
    case "verify": {
      const result = verify(review, await readJson(flags.require("receipt")));
      return { data: result, code: result.valid ? 0 : 3 };
    }
    case "diff":
      return good(compareReviews(review, await replay(terms, flags.inputs("new-tape"), width)));
    case "check-confirmations": {
      const receipt = issue(review);
      const confirmed = parseConfirmations(await readJson(flags.require("confirmations")));
      const result = compareConfirmations(receipt.tender, receipt.sha256, receipt.settlement, confirmed);
      return { data: result, code: result.clean ? 0 : 3 };
    }
    case "inspect": {
      const key = flags.require("bid");
      const dealer = flags.require("dealer");
      const history = review.book.decisions.filter(row => row.dealer === dealer && row.bidId === key);
      if (!history.length) {
        throw new Error("no decision found for this bid");
      }
      const formatByLabel = new Map(review.lineage.files.map(file => [file.label, file.format]));
      const evidence = [];
      for (const row of history) {
        evidence.push({ ...row, format: formatByLabel.get(row.source.file) ?? null,
          raw: await readEvidence(row.source, inputs) });
      }
      return good({ dealer, bid: key, evidence,
        lineage: review.lineage.quotes.find(quote => quote.dealer === dealer && quote.bid === key) ?? null,
        award: review.settlement.lines.find(row => row.dealer === dealer && row.bid === key) ?? null });
    }
    case "trace":
    case "lineage":
    case "representations":
    case "audit": {
      const dealerFilter = flags.optional("dealer");
      const bidFilter = flags.optional("bid");
      const report = dealerFilter || bidFilter
        ? filterLineage(review.lineage, dealerFilter, bidFilter)
        : review.lineage;
      let receiptBinding = null;
      const receiptPath = flags.optional("receipt");
      if (receiptPath) {
        receiptBinding = bindReceipt(review.lineage, await readJson(receiptPath));
        if (receiptBinding) {
          // Independently reopen the recorded signing byte spans and rehash them.
          for (const evidence of receiptBinding.evidence) {
            if (evidence.status !== "matches") {
              continue;
            }
            try {
              await readEvidence(
                { file: evidence.file, from: evidence.from, to: evidence.to, sha256: evidence.sha256 },
                inputs);
              evidence.diskOk = true;
            } catch (error) {
              evidence.diskOk = false;
              evidence.diskError = (error as Error).message;
            }
          }
        }
      }
      const payload = {
        command,
        tender: report.tender,
        ready: review.ready,
        blocked: review.book.blocked,
        pendingVerification: report.pendingVerification,
        summary: {
          files: report.files.length,
          groups: report.groups.length,
          quotes: report.quotes.length,
          equivalentPairs: report.groups.reduce((total, group) =>
            total + group.relationships.filter(rel => rel.kind === "format_transcode_equivalent").length, 0),
          conflictedGroups: report.groups.filter(group => group.pendingVerification).length,
          signingOrigins: report.quotes.filter(quote => quote.signing !== null).length,
        },
        groups: report.groups,
        quotes: report.quotes,
        receipt: receiptBinding,
      };
      const out = flags.optional("out");
      if (out) {
        await writeNew(out, JSON.stringify(payload, null, 2) + "\n");
        return good({ out, quotes: payload.summary.quotes,
          pendingVerification: payload.pendingVerification,
          receiptOriginReplacementProven: receiptBinding?.originReplacementProven ?? null });
      }
      return good(payload);
    }
  }
}

function filterLineage(report: LineageReport, dealer?: string, bid?: string): LineageReport {
  const quotes = report.quotes.filter(quote =>
    (!dealer || quote.dealer === dealer) && (!bid || quote.bid === bid));
  const labels = new Set(quotes.flatMap(quote => quote.occurrences.map(occurrence => occurrence.label)));
  const groups = report.groups.filter(group => group.members.some(member => labels.has(member.label)));
  const groupLabels = new Set(groups.flatMap(group => group.members.map(member => member.label)));
  const files = report.files.filter(file => groupLabels.has(file.label));
  return { ...report, files, groups, quotes };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).then(({ data, code }) => {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
    process.exitCode = code;
  }).catch((error: unknown) => {
    process.stderr.write(JSON.stringify({ error: (error as Error).message }) + "\n");
    process.exitCode = 2;
  });
}

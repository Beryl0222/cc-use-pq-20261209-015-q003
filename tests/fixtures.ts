import { pack, EnvelopeReader, type Header } from "../src/ingress/envelope.js";
import { parseTerms } from "../src/book/catalog.js";

export const terms = parseTerms({
  id: "demo",
  tranches: [
    { key: "Long", supply: 40, minRate: 50, maxRate: 1000, opensAt: 20, closesAt: 500 },
    { key: "Short", supply: 100, minRate: 40, maxRate: 1000, opensAt: 10, closesAt: 400 },
  ],
  dealers: [
    { id: "Cedar", validFrom: 0, validUntil: 600, limit: 125, tranches: ["Long", "Short"] },
    { id: "Amber", validFrom: 0, validUntil: 600, limit: 150, tranches: ["Short", "Long"] },
    { id: "Birch", validFrom: 5, validUntil: 450, limit: 100, tranches: ["Short"] },
    { id: "Elm", validFrom: 0, validUntil: 600, limit: 125, tranches: ["Long", "Short"] },
  ],
});

export function bid(
  name: string, revision: number, tranche: string, units: number, rate: number, at: number, note = "",
): string[] {
  return ["BID", name, String(revision), tranche, String(units), String(rate), String(at), note];
}

export function drop(name: string, revision: number, at: number, note = ""): string[] {
  return ["DROP", name, String(revision), String(at), note];
}

export function head(dealer = "Amber", envelope = "Batch"): Header {
  return { version: 1, tender: "demo", dealer, envelope };
}

export function feed(
  file: string, dealer: string, rows: string[][], name = "Batch", newline: "\n" | "\r\n" = "\n",
): Buffer {
  return pack(head(dealer, name), rows, newline);
}

export function parse(file: string, data: Buffer, chunks = [31]) {
  const stream = new EnvelopeReader(file);
  for (let offset = 0, i = 0; offset < data.length; i++) {
    const width = chunks[i % chunks.length];
    stream.push(data.subarray(offset, offset + width));
    offset += width;
  }
  return stream.finish();
}

export const amber = [
  bid("a", 1, "Short", 45, 50, 70, '初报;备注"甲"\n二行'),
  bid("a", 2, "Short", 40, 50, 80),
  bid("tail", 1, "Long", 12, 90, 100),
];
export const birch = [bid("b", 1, "Short", 45, 65, 86)];
export const cedar = [
  bid("c", 1, "Short", 45, 65, 100),
  bid("remove", 1, "Long", 35, 80, 100),
  drop("remove", 2, 110),
];

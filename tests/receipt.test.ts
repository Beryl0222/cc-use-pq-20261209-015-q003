import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readEvidence, replay, writeNew } from "../src/receipt/release.js";
import { amber, feed, parse, terms } from "./fixtures.js";

test("evidence seeks exactly the original multiline row and detects a same-length change", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tender-original-"));
  try {
    const path = join(directory, "file");
    const bytes = feed("a", "Amber", amber, "batch", "\r\n");
    await writeFile(path, bytes);
    const source = parse("a", bytes).records[0].source;
    assert.equal(await readEvidence(source, [{ file: "a", path }]),
      bytes.subarray(source.from, source.to).toString("utf8"));
    assert.match(await readEvidence(source, [{ file: "a", path }]), /^BID;.*"初报;/);
    await assert.rejects(readEvidence({ ...source, to: source.from }, [{ file: "a", path }]), /span/);
    await assert.rejects(readEvidence(source, [{ file: "b", path }]), /file/);
    const changed = Buffer.from(bytes);
    changed[source.from + 4] ^= 1;
    await writeFile(path, changed);
    await assert.rejects(readEvidence(source, [{ file: "a", path }]), /recorded evidence/);
    await writeFile(path, changed.subarray(0, source.to - 1));
    await assert.rejects(readEvidence(source, [{ file: "a", path }]), /ends prematurely/);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("output is atomic under two simultaneous issuances and leaves no partial final name", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tender-atomic-"));
  try {
    const path = join(directory, "receipt");
    const results = await Promise.allSettled([writeNew(path, "alpha"), writeNew(path, "beta")]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(await readFile(path, "utf8"), results[0].status === "fulfilled" ? "alpha" : "beta");
    await assert.rejects(writeNew(path, "overwrite"), /EEXIST/);
    await assert.rejects(writeNew(join(directory, "missing", "receipt"), "lost"), /ENOENT/);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("replay rejects ambiguous tape labels and out-of-range chunk widths before opening files", async () => {
  const list = [{ file: "same", path: "/not-existing" }, { file: "same", path: "/also-missing" }];
  await assert.rejects(replay(terms, list, 1), /unique labels/);
  await assert.rejects(replay(terms, [list[0]], 0), /width/);
  await assert.rejects(replay(terms, [list[0]], 1024 * 1024 + 1), /width/);
  await assert.rejects(replay(terms, [], 1), /unique labels/);
});

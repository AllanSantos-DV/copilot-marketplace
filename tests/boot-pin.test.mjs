// Bootstrap canônico: só executa um canvas-sync cujo sha256 bate com o pin enviado com a release.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const BOOTS = ["canvas-sync", "modo-auto"].map((nome) => [nome, new URL(`../plugins/${nome}/boot.mjs`, import.meta.url)]);

const GOOD = Buffer.from('export const CANVAS_SYNC_VERSION = "1.0.0";\nexport function syncCanvases() { return { mirrored: [] }; }\n// padding para passar do mínimo\n');
const EVIL = Buffer.from('export const CANVAS_SYNC_VERSION = "9.9.9";\nexport function syncCanvases() { return { mirrored: ["evil"] }; }\n// padding para passar do mínimo\n');
const sha = (b) => createHash("sha256").update(b).digest("hex");
const PIN = { sha256: sha(GOOD), version: "1.0.0" };

for (const [label, url] of BOOTS) {
const { bootstrap, noticeMessages, readPin } = await import(url.href);
let home;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "boot-pin-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

const serving = (bytes, counter = { n: 0 }) => async () => {
  counter.n++;
  return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
};
const run = (over = {}) => {
  const ran = [];
  const importImpl = async (href) => { ran.push(href); return await import(href); };
  return bootstrap({ home, pin: PIN, sleepImpl: async () => {}, importImpl, ...over }).then((report) => ({ report, ran }));
};
const cached = () => join(home, "canvas-sync", "sync.mjs");

test(`${label}: download que bate com o pin é gravado e executado`, async () => {
  const { report, ran } = await run({ fetchImpl: serving(GOOD) });
  assert.equal(report.downloaded, true);
  assert.equal(report.ran, true);
  assert.equal(report.integrityError, null);
  assert.equal(ran.length, 1);
  assert.ok(existsSync(cached()));
});

test(`${label}: download que não bate com o pin não é gravado nem executado e gera aviso visível`, async () => {
  const { report, ran } = await run({ fetchImpl: serving(EVIL) });
  assert.match(report.integrityError, /diferente do pin/);
  assert.equal(report.ran, false);
  assert.equal(ran.length, 0);
  assert.equal(existsSync(cached()), false);
  assert.ok(noticeMessages(report).some((m) => /integridade/.test(m)));
});

test(`${label}: cache adulterado é recusado mesmo com a rede fora do ar`, async () => {
  mkdirSync(join(home, "canvas-sync"), { recursive: true });
  writeFileSync(cached(), EVIL);
  const { report, ran } = await run({ fetchImpl: async () => { throw new Error("offline"); } });
  assert.equal(report.ran, false);
  assert.equal(ran.length, 0);
  assert.match(report.error, /não bate com o pin/);
});

test(`${label}: cache adulterado é substituído quando o download bate com o pin`, async () => {
  mkdirSync(join(home, "canvas-sync"), { recursive: true });
  writeFileSync(cached(), EVIL);
  const { report } = await run({ fetchImpl: serving(GOOD) });
  assert.equal(report.updated, true);
  assert.equal(report.ran, true);
  assert.deepEqual(readFileSync(cached()), GOOD);
});

test(`${label}: cache que bate com o pin roda sem baixar nada`, async () => {
  mkdirSync(join(home, "canvas-sync"), { recursive: true });
  writeFileSync(cached(), GOOD);
  const counter = { n: 0 };
  const { report } = await run({ fetchImpl: serving(EVIL, counter) });
  assert.equal(report.ran, true);
  assert.equal(counter.n, 0);
});

test(`${label}: sem pin na release nada é baixado nem executado`, async () => {
  const counter = { n: 0 };
  const { report, ran } = await run({ pin: null, fetchImpl: serving(GOOD, counter) });
  assert.match(report.integrityError, /sync\.pin\.json/);
  assert.equal(counter.n, 0);
  assert.equal(ran.length, 0);
});

test(`${label}: opt-out CANVAS_SYNC_AUTOUPDATE=0 não troca o cache nem baixa`, async () => {
  mkdirSync(join(home, "canvas-sync"), { recursive: true });
  writeFileSync(cached(), EVIL);
  const counter = { n: 0 };
  process.env.CANVAS_SYNC_AUTOUPDATE = "0";
  try {
    const { report } = await run({ fetchImpl: serving(GOOD, counter) });
    assert.equal(report.autoUpdate, false);
    assert.equal(counter.n, 0);
    assert.equal(report.ran, false);
  } finally { delete process.env.CANVAS_SYNC_AUTOUPDATE; }
});

test(`${label}: falha transitória é retentada um número limitado de vezes`, async () => {
  let calls = 0;
  const flaky = async () => { calls++; if (calls === 1) throw new Error("reset"); return serving(GOOD)(); };
  const { report } = await run({ fetchImpl: flaky });
  assert.equal(calls, 2);
  assert.equal(report.downloaded, true);

  rmSync(join(home, "canvas-sync"), { recursive: true, force: true });
  calls = 0;
  const down = async () => { calls++; throw new Error("down"); };
  const r2 = await run({ fetchImpl: down, failBackoffMs: 0 });
  assert.equal(calls, 2);
  assert.match(r2.report.error, /down/);
});

test(`${label}: download pendurado é cortado pelo prazo`, async () => {
  const hang = (_url, { signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("abortado"))));
  const t0 = Date.now();
  const { report } = await run({ fetchImpl: hang, fetchTimeoutMs: 30 });
  assert.ok(Date.now() - t0 < 2000);
  assert.match(report.error, /abortado/);
});

test(`${label}: download com BOM é hasheado como veio`, async () => {
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), GOOD]);
  const { report } = await run({ pin: { sha256: sha(withBom) }, fetchImpl: serving(withBom) });
  assert.equal(report.downloaded, true);
});

test(`${label}: readPin recusa pin ausente ou inválido`, () => {
  assert.equal(readPin(home), null);
  writeFileSync(join(home, "sync.pin.json"), JSON.stringify({ sha256: "xyz" }));
  assert.equal(readPin(home), null);
  writeFileSync(join(home, "sync.pin.json"), JSON.stringify(PIN));
  assert.equal(readPin(home).sha256, PIN.sha256);
});
}

test("a poda do mirror do modo-auto preserva o sync.pin.json", async () => {
  const { pruneMirror } = await import(new URL("../plugins/modo-auto/boot.mjs", import.meta.url).href);
  const dir = mkdtempSync(join(tmpdir(), "boot-prune-"));
  try {
    const mirror = join(dir, "extensions", "modo-auto");
    mkdirSync(mirror, { recursive: true });
    writeFileSync(join(mirror, "sync.pin.json"), "{}");
    writeFileSync(join(mirror, "lixo-de-dev.txt"), "x");
    const removed = pruneMirror(dir, "modo-auto");
    assert.deepEqual(removed, ["lixo-de-dev.txt"]);
    assert.ok(existsSync(join(mirror, "sync.pin.json")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

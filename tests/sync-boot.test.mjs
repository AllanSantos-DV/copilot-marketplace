// `tools/sync-boot.mjs`: a cópia do motor do canvas-sync no mcp-bridge tem de ser idêntica à fonte.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const TOOL = fileURLToPath(new URL("../tools/sync-boot.mjs", import.meta.url));
const MOTOR = 'export const CANVAS_SYNC_VERSION = "1.0.0";\nexport function sync() {}\n';

const pinDe = (texto) => JSON.stringify({ file: "sync.mjs", sha256: createHash("sha256").update(texto.replace(/\r\n/g, "\n"), "utf8").digest("hex"), version: "1.0.0" }, null, 2) + "\n";
const readPin = (rel) => JSON.parse(readFileSync(join(root, rel), "utf8"));

let root;
const put = (rel, text) => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const tool = (...args) => spawnSync(process.execPath, [join(root, "tools", "sync-boot.mjs"), ...args], { encoding: "utf8", windowsHide: true });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sync-boot-"));
  mkdirSync(join(root, "tools"));
  copyFileSync(TOOL, join(root, "tools", "sync-boot.mjs"));
  put("plugins/canvas-sync/boot.mjs", "// boot\n");
  put("plugins/canvas-sync/sync.mjs", MOTOR);
  put("plugins/canvas-sync/sync.pin.json", pinDe(MOTOR));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("motor idêntico no mcp-bridge passa", () => {
  put("plugins/mcp-bridge/sync.mjs", MOTOR);
  const r = tool();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /mcp-bridge\s+motor em sincronia/);
});

test("diferença só de fim de linha não conta como divergência", () => {
  put("plugins/mcp-bridge/sync.mjs", MOTOR.replace(/\n/g, "\r\n"));
  assert.equal(tool().status, 0);
});

test("motor divergente no mcp-bridge falha e --fix ressincroniza", () => {
  put("plugins/mcp-bridge/sync.mjs", MOTOR.replace("1.0.0", "0.9.0"));
  const r = tool();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /mcp-bridge\s+motor DIVERGE da fonte/);
  assert.equal(tool("--fix").status, 0);
  assert.equal(readFileSync(join(root, "plugins/mcp-bridge/sync.mjs"), "utf8"), MOTOR);
  assert.equal(tool().status, 0);
});

test("boot próprio registrado em PROPRIOS (copilot-memory) passa mesmo diferente da fonte", () => {
  put("plugins/copilot-memory/boot.mjs", "// boot com verificação por sync.pin.json\n");
  put("plugins/copilot-memory/sync.pin.json", pinDe(MOTOR));
  const r = tool();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /copilot-memory\s+bootstrap próprio — .*sync\.pin\.json/);
});

test("boot divergente de plugin não registrado continua falhando", () => {
  put("plugins/outro-plugin/boot.mjs", "// boot divergente\n");
  const r = tool();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /outro-plugin\s+DIVERGE da fonte/);
});

test("--fix não sobrescreve o boot próprio do copilot-memory", () => {
  const proprio = "// boot com verificação por sync.pin.json\n";
  put("plugins/copilot-memory/boot.mjs", proprio);
  assert.equal(tool("--fix").status, 0);
  assert.equal(readFileSync(join(root, "plugins/copilot-memory/boot.mjs"), "utf8"), proprio);
});

test("plugin com o boot canônico sem sync.pin.json falha e --fix gera o pin do sync.mjs canônico", () => {
  put("plugins/action-bridge/boot.mjs", "// boot\n");
  const r = tool();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /action-bridge\s+pin DIVERGE da fonte/);
  assert.equal(tool("--fix").status, 0);
  assert.equal(readPin("plugins/action-bridge/sync.pin.json").sha256, readPin("plugins/canvas-sync/sync.pin.json").sha256);
  assert.equal(tool().status, 0);
});

test("pin com sha256 velho falha: o motor do canvas-sync mudou e o pin não acompanhou", () => {
  put("plugins/action-bridge/boot.mjs", "// boot\n");
  put("plugins/action-bridge/sync.pin.json", pinDe("outro motor\n"));
  const r = tool();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /action-bridge\s+pin DIVERGE da fonte/);
});

test("o canvas-sync também carrega o pin do próprio motor", () => {
  rmSync(join(root, "plugins/canvas-sync/sync.pin.json"));
  const r = tool();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /canvas-sync\s+pin DIVERGE da fonte/);
});

test("o hash do pin ignora fim de linha: CRLF no disco gera o mesmo pin", () => {
  put("plugins/canvas-sync/sync.mjs", MOTOR.replace(/\n/g, "\r\n"));
  assert.equal(tool().status, 0);
});

test("copilot-memory com pin presente é verificado contra a fonte", () => {
  put("plugins/copilot-memory/boot.mjs", "// boot próprio\n");
  put("plugins/copilot-memory/sync.pin.json", pinDe("velho\n"));
  const r = tool();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /copilot-memory\s+pin DIVERGE da fonte/);
  assert.equal(tool("--fix").status, 0);
  assert.equal(readFileSync(join(root, "plugins/copilot-memory/boot.mjs"), "utf8"), "// boot próprio\n");
});

test("modo-auto, com boot próprio, também precisa do pin e o --fix o gera sem tocar no boot", () => {
  const proprio = "// boot próprio do modo-auto\n";
  put("plugins/modo-auto/boot.mjs", proprio);
  const r = tool();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /modo-auto\s+pin DIVERGE da fonte/);
  assert.equal(tool("--fix").status, 0);
  assert.equal(readPin("plugins/modo-auto/sync.pin.json").sha256, readPin("plugins/canvas-sync/sync.pin.json").sha256);
  assert.equal(readFileSync(join(root, "plugins/modo-auto/boot.mjs"), "utf8"), proprio);
});

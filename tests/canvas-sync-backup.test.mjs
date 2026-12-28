import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { syncCanvases } from "../plugins/canvas-sync/sync.mjs";

const MP = "copilot-marketplace";
const ENGINE = new URL("../plugins/canvas-sync/sync.mjs", import.meta.url).href;

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Home com o plugin `demo` ligado e, em extensions/demo, uma pasta sem carimbo com conteúdo do usuário. */
function unstamped(t) {
  const home = mkdtempSync(join(tmpdir(), "canvas-adopt-"));
  const source = join(home, "installed-plugins", MP, "demo");
  const target = join(home, "extensions", "demo");
  write(join(source, "plugin.json"), JSON.stringify({ name: "demo", version: "1.0.0", extensions: ["."] }));
  write(join(source, "extension.mjs"), "// vitrine\n");
  write(join(source, "lib", "util.mjs"), "export const a = 1;\n");
  write(join(home, "settings.json"), JSON.stringify({ enabledPlugins: { [`demo@${MP}`]: true } }));
  write(join(target, "extension.mjs"), "// do usuário\n");
  write(join(target, "minhas-notas.txt"), "notas");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const backups = () => {
    const root = join(home, "backups", "canvas-mirrors");
    return existsSync(root) ? readdirSync(root).map((n) => join(root, n)) : [];
  };
  const staged = () => {
    const root = join(home, "canvas-sync", "staging");
    return existsSync(root) ? readdirSync(root) : [];
  };
  return { home, source, target, backups, staged };
}

const text = (...parts) => readFileSync(join(...parts), "utf8");

/** Roda `run` e devolve o resultado e as linhas visíveis que o motor escreveu. */
function visible(t, run) {
  const spy = t.mock.method(process.stdout, "write", () => true);
  let result;
  try { result = run(); } finally { spy.mock.restore(); }
  const lines = spy.mock.calls.map((c) => String(c.arguments[0])).filter((s) => s.startsWith('{"type":"progress"'));
  return { result, messages: lines.map((l) => JSON.parse(l).message) };
}

/** Torna `path` ilegível e devolve a função que desfaz, no caminho em que o arquivo estiver. */
function denyRead(path) {
  const icacls = (at, ...args) => execFileSync("icacls", [at, ...args], { stdio: "ignore", windowsHide: true });
  if (process.platform === "win32") icacls(path, "/deny", "*S-1-1-0:(RD)");
  else chmodSync(path, 0o000);
  assert.throws(() => readFileSync(path));
  return (at = path) => (process.platform === "win32" ? icacls(at, "/remove:d", "*S-1-1-0") : chmodSync(at, 0o644));
}

function assertUntouched(h) {
  assert.equal(text(h.target, "extension.mjs"), "// do usuário\n");
  assert.equal(text(h.target, "minhas-notas.txt"), "notas");
  assert.equal(existsSync(join(h.target, ".canvas-sync.json")), false);
  assert.deepEqual(h.backups(), []);
  assert.deepEqual(h.staged(), []);
}

test("adotar move o conteúdo anterior para backups e diz o que foi e para onde", (t) => {
  const h = unstamped(t);
  const { result, messages } = visible(t, () => syncCanvases(h.home));
  const [kept] = h.backups();
  assert.equal(text(kept, "minhas-notas.txt"), "notas");
  assert.equal(text(kept, "extension.mjs"), "// do usuário\n");
  assert.equal(text(h.target, "extension.mjs"), "// vitrine\n");
  assert.equal(existsSync(join(h.target, "minhas-notas.txt")), false);
  assert.deepEqual(result.adopted, ["demo"]);
  assert.deepEqual(result.backedUp, [{ name: "demo", to: kept }]);
  assert.equal(messages.length, 1);
  assert.ok(messages[0].includes("demo") && messages[0].includes(kept), messages[0]);
  assert.deepEqual(h.staged(), []);
});

test("dryRun não move a pasta sem carimbo", (t) => {
  const h = unstamped(t);
  syncCanvases(h.home, { dryRun: true });
  assertUntouched(h);
});

test("pasta em uso fica como está, com a falha visível, e é adotada quando solta", { skip: process.platform !== "win32" }, async (t) => {
  const h = unstamped(t);
  const holder = spawn(process.execPath, ["-e", "process.stdout.write('ok'); process.stdin.resume()"], { cwd: h.target, windowsHide: true });
  await once(holder.stdout, "data");
  let blocked;
  try {
    blocked = visible(t, () => syncCanvases(h.home));
    assertUntouched(h);
  } finally {
    holder.stdin.end();
    await once(holder, "exit");
  }
  assert.equal(blocked.result.errors[0].name, "demo");
  assert.deepEqual(blocked.result.adopted, []);
  assert.match(blocked.messages[0], /não instalei demo .*ficou como estava/);
  syncCanvases(h.home);
  assert.equal(text(h.backups()[0], "minhas-notas.txt"), "notas");
});

test("arquivo ilegível na pasta adotada vai inteiro para backups", (t) => {
  const h = unstamped(t);
  const allow = denyRead(join(h.target, "minhas-notas.txt"));
  syncCanvases(h.home);
  const notes = join(h.backups()[0] ?? h.target, "minhas-notas.txt");
  allow(notes);
  assert.equal(readFileSync(notes, "utf8"), "notas");
  assert.equal(text(h.target, "extension.mjs"), "// vitrine\n");
});

test("arquivo ilegível na origem não tira a pasta do lugar", (t) => {
  const h = unstamped(t);
  const allow = denyRead(join(h.source, "lib", "util.mjs"));
  let run;
  try { run = visible(t, () => syncCanvases(h.home)); } finally { allow(); }
  assertUntouched(h);
  assert.equal(run.result.errors[0].name, "demo");
  assert.match(run.messages[0], /não instalei demo .*ficou como estava/);
});

test("dois boots ao mesmo tempo adotam uma vez só, sem erro e sem perder conteúdo", async (t) => {
  const h = unstamped(t);
  for (let i = 0; i < 200; i++) write(join(h.source, "extra", `${i}.txt`), "x".repeat(2048));
  const script = `const { syncCanvases } = await import(${JSON.stringify(ENGINE)});
    process.stdout.write("pronto\\n");
    for await (const _ of process.stdin) {}
    const r = syncCanvases(${JSON.stringify(h.home)});
    process.stdout.write("\\n" + JSON.stringify(r.errors));`;
  const boots = [0, 1].map(() => spawn(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true }));
  const output = boots.map(() => "");
  boots.forEach((boot, i) => boot.stdout.on("data", (d) => { output[i] += d; }));
  await Promise.all(boots.map((boot) => once(boot.stdout, "data")));
  const exits = boots.map((boot) => once(boot, "close"));
  for (const boot of boots) boot.stdin.end();
  await Promise.all(exits);
  assert.deepEqual(output.flatMap((o) => JSON.parse(o.trim().split("\n").pop())), []);
  assert.equal(h.backups().length, 1);
  assert.equal(text(h.backups()[0], "minhas-notas.txt"), "notas");
  assert.equal(readdirSync(join(h.target, "extra")).length, 200);
  assert.equal(existsSync(join(h.target, ".canvas-sync.json")), true);
  assert.deepEqual(h.staged(), []);
});

/** Home com o espelho já carimbado na 1.0.0 e a origem em seguida na 2.0.0. */
function outdated(t) {
  const h = unstamped(t);
  rmSync(h.target, { recursive: true });
  syncCanvases(h.home);
  const release = () => {
    write(join(h.source, "plugin.json"), JSON.stringify({ name: "demo", version: "2.0.0", extensions: ["."] }));
    write(join(h.source, "extension.mjs"), "// vitrine 2\n");
  };
  const stamp = () => JSON.parse(text(h.target, ".canvas-sync.json"));
  return { ...h, release, stamp };
}

test("atualizar guarda o que o usuário alterou ou criou no espelho e diz onde", (t) => {
  const h = outdated(t);
  writeFileSync(join(h.target, "extension.mjs"), "// editado\n");
  write(join(h.target, "lib", "meu.mjs"), "// criado\n");
  h.release();
  const { result, messages } = visible(t, () => syncCanvases(h.home));
  const [kept] = h.backups();
  assert.equal(text(kept, "extension.mjs"), "// editado\n");
  assert.equal(text(kept, "lib", "meu.mjs"), "// criado\n");
  assert.equal(existsSync(join(kept, "lib", "util.mjs")), false);
  assert.equal(text(h.target, "extension.mjs"), "// vitrine 2\n");
  assert.deepEqual(result.backedUp, [{ name: "demo", to: kept, files: ["extension.mjs", "lib/meu.mjs"] }]);
  assert.ok(messages.some((m) => m.includes(kept) && m.includes("lib/meu.mjs")), messages.join("|"));
});

test("atualizar um espelho sem edição não gera backup e preserva artifacts", (t) => {
  const h = outdated(t);
  write(join(h.target, "artifacts", "canvas.json"), "{}");
  h.release();
  const { result } = visible(t, () => syncCanvases(h.home));
  assert.deepEqual(result.backedUp, []);
  assert.deepEqual(h.backups(), []);
  assert.equal(text(h.target, "artifacts", "canvas.json"), "{}");
});

test("carimbo antigo sem lista de arquivos: a atualização guarda o que difere da origem nova", (t) => {
  const h = outdated(t);
  const stamp = h.stamp();
  delete stamp.files;
  writeFileSync(join(h.target, ".canvas-sync.json"), JSON.stringify(stamp));
  writeFileSync(join(h.target, "extension.mjs"), "// editado\n");
  h.release();
  visible(t, () => syncCanvases(h.home));
  assert.equal(text(h.backups()[0], "extension.mjs"), "// editado\n");
});

test("se a edição não puder ser guardada, o espelho não é atualizado e a falha aparece", (t) => {
  const h = outdated(t);
  writeFileSync(join(h.target, "extension.mjs"), "// editado\n");
  h.release();
  const allow = denyRead(join(h.target, "extension.mjs"));
  let run;
  try { run = visible(t, () => syncCanvases(h.home)); } finally { allow(); }
  assert.equal(text(h.target, "extension.mjs"), "// editado\n");
  assert.equal(h.stamp().version, "1.0.0");
  assert.equal(run.result.errors[0].name, "demo");
  assert.match(run.messages[0], /não atualizei demo .*ficou como estava/);
});

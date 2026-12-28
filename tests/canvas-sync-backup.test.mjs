import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, chmodSync, symlinkSync, lstatSync, utimesSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync, execFileSync } from "node:child_process";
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
  assert.deepEqual(result.backedUp, [{ name: "demo", to: kept, files: ["extension.mjs", "lib/meu.mjs"], unverified: false }]);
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
  const { messages } = visible(t, () => syncCanvases(h.home));
  assert.equal(text(h.backups()[0], "extension.mjs"), "// editado\n");
  assert.ok(messages.some((m) => /carimbo antigo não diz o que foi alterado/.test(m)), messages.join("|"));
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

/** Pasta fora de extensions/ com um arquivo do usuário, para ligar por junction. */
function outside(h, name, content) {
  const dir = join(h.home, "fora");
  write(join(dir, name), content);
  return dir;
}

const deadPid = () => spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid;

test("atualizar não escreve através de um link dentro do espelho", (t) => {
  const h = outdated(t);
  const dir = outside(h, "util.mjs", "// meu\n");
  rmSync(join(h.target, "lib"), { recursive: true });
  symlinkSync(dir, join(h.target, "lib"), "junction");
  h.release();
  const { result, messages } = visible(t, () => syncCanvases(h.home));
  assert.equal(text(dir, "util.mjs"), "// meu\n");
  assert.equal(h.stamp().version, "1.0.0");
  assert.equal(result.errors[0].name, "demo");
  assert.match(messages[0], /não atualizei demo .*lib é um link/);
});

test("um espelho que é ele mesmo um link fica como está", (t) => {
  const h = unstamped(t);
  const dir = outside(h, "extension.mjs", "// dev\n");
  rmSync(h.target, { recursive: true });
  symlinkSync(dir, h.target, "junction");
  const { messages } = visible(t, () => syncCanvases(h.home));
  assert.equal(lstatSync(h.target).isSymbolicLink(), true);
  assert.equal(text(dir, "extension.mjs"), "// dev\n");
  assert.deepEqual(h.backups(), []);
  assert.match(messages[0], /não instalei demo .*é um link/);
});

test("falha no meio da atualização devolve o espelho como estava", { skip: process.platform !== "win32" }, async (t) => {
  const h = outdated(t);
  writeFileSync(join(h.target, "extension.mjs"), "// editado\n");
  h.release();
  write(join(h.source, "lib", "util.mjs"), "export const a = 2;\n");
  const locked = join(h.target, "lib", "util.mjs");
  const holder = spawn("powershell", ["-NoProfile", "-Command", "$f=[IO.File]::Open('" + locked + "','Open','Read','Read'); 'ok'; [Console]::In.ReadLine() | Out-Null; $f.Close()"], { windowsHide: true });
  await once(holder.stdout, "data");
  let run;
  try { run = visible(t, () => syncCanvases(h.home)); } finally {
    holder.stdin.end("\n");
    await once(holder, "exit");
  }
  assert.equal(text(h.target, "extension.mjs"), "// editado\n");
  assert.equal(text(locked), "export const a = 1;\n");
  assert.equal(h.stamp().version, "1.0.0");
  assert.deepEqual(h.backups(), []);
  assert.deepEqual(run.result.backedUp, []);
  assert.match(run.messages[0], /não atualizei demo .*ficou como estava/);
});

test("passada interrompida é anunciada na seguinte, uma vez", (t) => {
  const h = unstamped(t);
  const left = join(h.home, "backups", "canvas-mirrors", "demo-antigo");
  write(join(left, "extension.mjs"), "// guardado\n");
  writeFileSync(left + ".pendente", String(deadPid()));
  const first = visible(t, () => syncCanvases(h.home));
  assert.ok(first.messages.some((m) => m.includes("interrompida") && m.includes(left)), first.messages.join("|"));
  assert.equal(existsSync(left + ".pendente"), false);
  const second = visible(t, () => syncCanvases(h.home));
  assert.deepEqual(second.messages, []);
});

test("sobra de staging de um processo morto é removida e a de um vivo fica", (t) => {
  const h = unstamped(t);
  const staging = join(h.home, "canvas-sync", "staging");
  const dead = "demo-" + deadPid();
  const live = "demo-" + process.ppid;
  write(join(staging, dead, "f"), "x");
  write(join(staging, live, "f"), "x");
  visible(t, () => syncCanvases(h.home));
  assert.deepEqual(h.staged(), [live]);
});

test("espelho travado por um boot vivo é pulado; trava de processo morto não segura", (t) => {
  const h = outdated(t);
  h.release();
  const lock = join(h.home, "canvas-sync", "locks", "demo.lock");
  write(lock, JSON.stringify({ pid: process.ppid, at: Date.now() }));
  const held = visible(t, () => syncCanvases(h.home));
  assert.deepEqual([held.result.skipped, held.result.errors], [["demo"], []]);
  assert.equal(h.stamp().version, "1.0.0");
  write(lock, JSON.stringify({ pid: deadPid(), at: Date.now() }));
  visible(t, () => syncCanvases(h.home));
  assert.equal(h.stamp().version, "2.0.0");
  assert.equal(existsSync(lock), false);
});

/** Troca `fs[name]` por `impl(original, ...args)` para o motor; devolve a função que desfaz. */
function faulty(t, name, impl) {
  const real = fs[name];
  const spy = t.mock.method(fs, name, (...args) => impl(real, ...args));
  syncBuiltinESMExports();
  return () => {
    spy.mock.restore();
    syncBuiltinESMExports();
  };
}

/** `visible` com uma falha injetada em `fs[name]` durante a passada. */
function failing(t, h, name, impl) {
  const restore = faulty(t, name, impl);
  try { return visible(t, () => syncCanvases(h.home)); } finally { restore(); }
}

const noSpace = () => Object.assign(new Error("sem espaço"), { code: "ENOSPC" });

test("cópia que falha pela metade não deixa arquivo truncado no espelho", (t) => {
  const h = outdated(t);
  const target = join(h.target, "extension.mjs");
  writeFileSync(target, "// editado\n");
  h.release();
  const { messages } = failing(t, h, "copyFileSync", (real, from, to, mode) => {
    if (to !== target) return real(from, to, mode);
    writeFileSync(to, "// vit");
    throw noSpace();
  });
  assert.equal(text(target), "// editado\n");
  assert.equal(h.stamp().version, "1.0.0");
  assert.deepEqual(h.backups(), []);
  assert.match(messages[0], /não atualizei demo .*ficou como estava/);
});

test("revert que falha devolve o resto e diz o que ficou fora e onde está", (t) => {
  const h = outdated(t);
  const target = join(h.target, "extension.mjs");
  writeFileSync(target, "// editado\n");
  write(join(h.target, "minhas-notas.txt"), "notas");
  h.release();
  const restoreCopy = faulty(t, "copyFileSync", (real, from, to, mode) => {
    if (to === target) throw noSpace();
    return real(from, to, mode);
  });
  t.after(restoreCopy);
  const { messages } = failing(t, h, "renameSync", (real, from, to) => {
    if (to === join(h.target, "minhas-notas.txt")) throw noSpace();
    return real(from, to);
  });
  const [kept] = h.backups().filter((p) => !p.endsWith(".pendente"));
  assert.equal(text(target), "// editado\n");
  assert.equal(text(kept, "minhas-notas.txt"), "notas");
  assert.equal(h.stamp().version, "1.0.0");
  assert.doesNotMatch(messages[0], /ficou como estava/);
  assert.ok(messages[0].includes("minhas-notas.txt") && messages[0].includes(kept), messages[0]);
  assert.equal(existsSync(kept + ".pendente"), false);
});

test("trava que não pode ser removida não transforma atualização feita em falha", (t) => {
  const h = outdated(t);
  writeFileSync(join(h.target, "extension.mjs"), "// editado\n");
  h.release();
  const { result, messages } = failing(t, h, "rmSync", (real, path, options) => {
    if (path.endsWith("demo.lock")) throw noSpace();
    return real(path, options);
  });
  assert.deepEqual([result.mirrored, result.errors], [["demo"], []]);
  assert.ok(messages[0].includes(result.backedUp[0].to), messages[0]);
});

test("a passada não apaga a trava que passou a ser de outro processo", (t) => {
  const h = outdated(t);
  h.release();
  const lock = join(h.home, "canvas-sync", "locks", "demo.lock");
  const theirs = JSON.stringify({ pid: process.ppid, at: Date.now() });
  failing(t, h, "copyFileSync", (real, from, to, mode) => {
    writeFileSync(lock, theirs);
    return real(from, to, mode);
  });
  assert.equal(text(lock), theirs);
});

test("carimbo que subiu depois do planejamento não é rebaixado", (t) => {
  const h = outdated(t);
  h.release();
  const stampPath = join(h.target, ".canvas-sync.json");
  const newer = JSON.stringify({ ...h.stamp(), version: "3.0.0" });
  failing(t, h, "writeFileSync", (real, path, data, options) => {
    if (String(path).endsWith("demo.lock")) real(stampPath, newer);
    return real(path, data, options);
  });
  assert.equal(h.stamp().version, "3.0.0");
  assert.equal(text(h.target, "extension.mjs"), "// vitrine\n");
});

test("marca vazia de uma queda de energia é anunciada", (t) => {
  const h = unstamped(t);
  const left = join(h.home, "backups", "canvas-mirrors", "demo-antigo");
  write(join(left, "extension.mjs"), "// guardado\n");
  writeFileSync(left + ".pendente", "");
  const { messages } = visible(t, () => syncCanvases(h.home));
  assert.ok(messages.some((m) => m.includes("interrompida") && m.includes(left)), messages.join("|"));
  assert.equal(existsSync(left + ".pendente"), false);
});

test("limpar o staging não apaga através de um link", (t) => {
  const h = unstamped(t);
  const mine = join(h.home, "fora", "Meu-Projeto-" + deadPid(), "f.txt");
  write(mine, "x");
  mkdirSync(join(h.home, "canvas-sync"), { recursive: true });
  symlinkSync(join(h.home, "fora"), join(h.home, "canvas-sync", "staging"), "junction");
  visible(t, () => syncCanvases(h.home));
  assert.equal(existsSync(mine), true);
});

test("extensions \"./\" no manifesto espelha a pasta do plugin, não extensions/ inteira", (t) => {
  const h = unstamped(t);
  const other = join(h.home, "extensions", "outro", "f.txt");
  write(other, "x");
  write(join(h.source, "plugin.json"), JSON.stringify({ name: "demo", version: "1.0.0", extensions: ["./"] }));
  const { result } = visible(t, () => syncCanvases(h.home));
  assert.deepEqual(result.adopted, ["demo"]);
  assert.equal(text(other), "x");
});

test("extensions que sai da pasta do plugin é recusado", (t) => {
  const h = unstamped(t);
  write(join(h.source, "plugin.json"), JSON.stringify({ name: "demo", version: "1.0.0", extensions: [".."] }));
  const { result } = visible(t, () => syncCanvases(h.home));
  assert.deepEqual(result.items.map((i) => i.status), ["bad-manifest"]);
  assert.equal(text(h.target, "minhas-notas.txt"), "notas");
  assert.deepEqual(h.backups(), []);
});

test("adoção que não consegue devolver a pasta diz onde o conteúdo está", (t) => {
  const h = unstamped(t);
  const { messages } = failing(t, h, "renameSync", (real, from, to) => {
    if (to === h.target) throw noSpace();
    return real(from, to);
  });
  const [kept] = h.backups().filter((p) => !p.endsWith(".pendente"));
  assert.equal(text(kept, "minhas-notas.txt"), "notas");
  assert.doesNotMatch(messages[0], /ficou como estava/);
  assert.ok(messages[0].includes(kept), messages[0]);
});

test("copiar para o staging não apaga nem escreve através de um link", (t) => {
  const h = unstamped(t);
  const mine = join(h.home, "fora", "demo-" + process.pid, "f.txt");
  write(mine, "x");
  mkdirSync(join(h.home, "canvas-sync"), { recursive: true });
  symlinkSync(join(h.home, "fora"), join(h.home, "canvas-sync", "staging"), "junction");
  const { messages } = visible(t, () => syncCanvases(h.home));
  assert.equal(existsSync(mine), true);
  assert.deepEqual(readdirSync(join(h.home, "fora")), ["demo-" + process.pid]);
  assert.match(messages[0], /não instalei demo .*staging é um link/);
});

/** Liga `link` (relativo ao home) a uma pasta de fora que já tem `files`, com mais de uma hora. */
function linkedOutside(h, link, files) {
  const dir = join(h.home, "fora");
  const old = new Date(Date.now() - 3_600_000);
  for (const file of files) {
    write(join(dir, file), "x");
    utimesSync(join(dir, file), old, old);
  }
  mkdirSync(dirname(join(h.home, link)), { recursive: true });
  symlinkSync(dir, join(h.home, link), "junction");
  return () => files.filter((file) => !existsSync(join(dir, file)));
}

for (const [link, files] of [
  ["canvas-sync", ["staging/Meu-Projeto-" + deadPid() + "/f.txt", "staging/demo-" + process.pid + "/f.txt", "locks/demo.lock"]],
  ["canvas-sync/locks", ["demo.lock"]],
]) {
  test(`com ${link} ligado, o motor não apaga nada de fora`, (t) => {
    const h = unstamped(t);
    const missing = linkedOutside(h, link, files);
    const { messages } = visible(t, () => syncCanvases(h.home));
    assert.deepEqual(missing(), []);
    assert.equal(text(h.target, "minhas-notas.txt"), "notas");
    assert.ok(messages[0].includes(`${link} é um link`), messages[0]);
  });
}

test("falha ao preparar extensions/ depois de mover a pasta a devolve", (t) => {
  const h = unstamped(t);
  failing(t, h, "mkdirSync", (real, path, options) => {
    if (path === dirname(h.target)) throw noSpace();
    return real(path, options);
  });
  assertUntouched(h);
});

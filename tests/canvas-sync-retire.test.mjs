import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { syncCanvases } from "../plugins/canvas-sync/sync.mjs";

const MP = "copilot-marketplace";

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Cria um COPILOT_HOME temporário com os helpers que os casos usam. */
function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), "canvas-retire-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const h = {
    home,
    pluginDir: (name) => join(home, "installed-plugins", MP, name),
    directDir: (folder) => join(home, "installed-plugins", "_direct", folder),
    mirror: (name) => join(home, "extensions", name),
    stamp: (name) => JSON.parse(readFileSync(join(home, "extensions", name, ".canvas-sync.json"), "utf8")),
    install(dir, name, version = "1.0.0") {
      write(join(dir, "plugin.json"), JSON.stringify({ name, version, extensions: ["."] }));
      write(join(dir, "extension.mjs"), `// ${name} ${version}\n`);
      write(join(dir, "lib", "util.mjs"), "export const a = 1;\n");
    },
    enable(map) {
      write(join(home, "settings.json"), JSON.stringify({ enabledPlugins: map }));
    },
    config(installedPlugins) {
      write(join(home, "config.json"), `// managed automatically\n${JSON.stringify({ installedPlugins })}`);
    },
    backups() {
      const root = join(home, "backups", "canvas-mirrors");
      return existsSync(root) ? readdirSync(root).map((n) => join(root, n)) : [];
    },
  };
  return h;
}

/** Home com o plugin `demo` da vitrine já espelhado. */
function mirrored(t) {
  const h = makeHome(t);
  h.install(h.pluginDir("demo"), "demo");
  h.enable({ [`demo@${MP}`]: true });
  syncCanvases(h.home);
  return h;
}

test("plugin desativado tem o espelho carimbado retirado", (t) => {
  const h = mirrored(t);
  h.enable({ [`demo@${MP}`]: false });
  const r = syncCanvases(h.home);
  assert.equal(existsSync(h.mirror("demo")), false);
  assert.deepEqual(r.retired.map((x) => [x.name, x.action, x.reason]), [["demo", "removed", "plugin-desativado"]]);
  assert.deepEqual(h.backups(), []);
});

test("plugin removido tem o espelho carimbado retirado", (t) => {
  const h = mirrored(t);
  rmSync(h.pluginDir("demo"), { recursive: true });
  h.enable({});
  const r = syncCanvases(h.home);
  assert.equal(existsSync(h.mirror("demo")), false);
  assert.equal(r.retired[0].reason, "plugin-removido");
});

test("pasta sem carimbo nunca é tocada", (t) => {
  const h = makeHome(t);
  write(join(h.mirror("demo"), "extension.mjs"), "// cópia de desenvolvimento\n");
  h.install(h.pluginDir("demo"), "demo");
  h.enable({ [`demo@${MP}`]: false });
  const r = syncCanvases(h.home);
  assert.equal(readFileSync(join(h.mirror("demo"), "extension.mjs"), "utf8"), "// cópia de desenvolvimento\n");
  assert.deepEqual(r.retired, []);
});

test("espelho editado pelo usuário vai para backups com o motivo", (t) => {
  const h = mirrored(t);
  writeFileSync(join(h.mirror("demo"), "extension.mjs"), "// editado\n");
  h.enable({ [`demo@${MP}`]: false });
  const r = syncCanvases(h.home);
  assert.equal(existsSync(h.mirror("demo")), false);
  const [kept] = h.backups();
  assert.equal(readFileSync(join(kept, "extension.mjs"), "utf8"), "// editado\n");
  assert.deepEqual([r.retired[0].action, r.retired[0].to, r.retired[0].detail], ["moved", kept, "extension.mjs alterado"]);
});

test("arquivo criado dentro do espelho (ex.: artifacts) é preservado em backups", (t) => {
  const h = mirrored(t);
  write(join(h.mirror("demo"), "artifacts", "nota.txt"), "dados do usuário");
  h.enable({ [`demo@${MP}`]: false });
  syncCanvases(h.home);
  assert.equal(readFileSync(join(h.backups()[0], "artifacts", "nota.txt"), "utf8"), "dados do usuário");
});

test("carimbo antigo sem lista de arquivos: origem igual na mesma versão é retirada sem backup", (t) => {
  const h = mirrored(t);
  const stamp = h.stamp("demo");
  delete stamp.files;
  writeFileSync(join(h.mirror("demo"), ".canvas-sync.json"), JSON.stringify(stamp));
  h.enable({ [`demo@${MP}`]: false });
  const r = syncCanvases(h.home);
  assert.equal(r.retired[0].action, "removed");
  assert.deepEqual(h.backups(), []);
});

test("carimbo antigo com a origem já em outra versão vai para backups", (t) => {
  const h = mirrored(t);
  const stamp = h.stamp("demo");
  delete stamp.files;
  writeFileSync(join(h.mirror("demo"), ".canvas-sync.json"), JSON.stringify(stamp));
  h.install(h.pluginDir("demo"), "demo", "1.1.0");
  h.enable({ [`demo@${MP}`]: false });
  const r = syncCanvases(h.home);
  assert.equal(existsSync(h.mirror("demo")), false);
  assert.equal(r.retired[0].action, "moved");
  assert.equal(h.backups().length, 1);
});

test("reativado, o espelho volta na passada seguinte", (t) => {
  const h = mirrored(t);
  h.enable({ [`demo@${MP}`]: false });
  syncCanvases(h.home);
  h.enable({ [`demo@${MP}`]: true });
  const r = syncCanvases(h.home);
  assert.deepEqual(r.mirrored, ["demo"]);
  assert.equal(existsSync(join(h.mirror("demo"), "extension.mjs")), true);
});

test("plugin habilitado com a pasta momentaneamente ausente mantém o espelho", (t) => {
  const h = mirrored(t);
  rmSync(h.pluginDir("demo"), { recursive: true });
  const r = syncCanvases(h.home);
  assert.equal(existsSync(h.mirror("demo")), true);
  assert.deepEqual(r.retired, []);
});

test("settings.json ilegível não retira nada e o erro fica visível", (t) => {
  const h = mirrored(t);
  writeFileSync(join(h.home, "settings.json"), "{ quebrado");
  const r = syncCanvases(h.home);
  assert.equal(existsSync(h.mirror("demo")), true);
  assert.deepEqual(r.retired, []);
  assert.equal(r.errors[0].name, "settings.json");
});

test("marcador .canvas-sync-ignore protege o espelho da retirada", (t) => {
  const h = mirrored(t);
  write(join(h.mirror("demo"), ".canvas-sync-ignore"), "");
  h.enable({ [`demo@${MP}`]: false });
  syncCanvases(h.home);
  assert.equal(existsSync(join(h.mirror("demo"), "extension.mjs")), true);
});

test("carimbo com origem fora de installed-plugins não é julgado", (t) => {
  const h = mirrored(t);
  const stamp = h.stamp("demo");
  writeFileSync(join(h.mirror("demo"), ".canvas-sync.json"), JSON.stringify({ ...stamp, source: join(h.home, "outra", "demo") }));
  h.enable({});
  const r = syncCanvases(h.home);
  assert.equal(existsSync(h.mirror("demo")), true);
  assert.deepEqual(r.retired, []);
});

test("instalação direta desativada no config.json é retirada e não volta", (t) => {
  const h = makeHome(t);
  const dir = h.directDir("demo-1a2b");
  h.install(dir, "demo");
  h.enable({});
  h.config([{ name: "demo", cache_path: dir, enabled: true }]);
  syncCanvases(h.home);
  h.config([{ name: "demo", cache_path: dir, enabled: false }]);
  const off = syncCanvases(h.home);
  assert.equal(off.retired[0].reason, "plugin-desativado");
  assert.deepEqual(syncCanvases(h.home).mirrored, []);
  assert.equal(existsSync(h.mirror("demo")), false);
});

test("sobra _direct sem registro não mantém vivo um plugin desativado", (t) => {
  const h = mirrored(t);
  h.install(h.directDir("owner--demo"), "demo", "0.9.0");
  h.enable({ [`demo@${MP}`]: false });
  h.config([]);
  syncCanvases(h.home);
  assert.equal(existsSync(h.mirror("demo")), false);
});

test("chamado como módulo, o motor escreve a linha visível com o motivo e o destino", (t) => {
  const h = mirrored(t);
  writeFileSync(join(h.mirror("demo"), "extension.mjs"), "// editado\n");
  h.enable({ [`demo@${MP}`]: false });
  const write = t.mock.method(process.stdout, "write", () => true);
  syncCanvases(h.home);
  const lines = write.mock.calls.map((c) => String(c.arguments[0])).filter((s) => s.startsWith('{"type":"progress"'));
  write.mock.restore();
  assert.equal(lines.length, 1);
  const { message } = JSON.parse(lines[0]);
  assert.match(message, /demo \(plugin desativado\), guardado em .*canvas-mirrors.*: extension\.mjs alterado/);
});

test("dryRun relata a retirada sem mexer no disco", (t) => {
  const h = mirrored(t);
  h.enable({ [`demo@${MP}`]: false });
  const r = syncCanvases(h.home, { dryRun: true });
  assert.equal(r.retired[0].name, "demo");
  assert.equal(existsSync(h.mirror("demo")), true);
});

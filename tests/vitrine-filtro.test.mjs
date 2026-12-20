// Filtro da vitrine: camada opcional por cima da grade; sem JS a lista completa segue igual.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(new URL(rel, `file:///${root.replace(/\\/g, "/")}`), "utf8");
const manifest = JSON.parse(read(".github/plugin/marketplace.json"));
const index = read("docs/index.html");
const card = (name) => index.split(/<article class="card"/).find((c) => c.startsWith(` id="p-${name}"`)) ?? "";

test("cada card carrega categoria e TODAS as palavras-chave do manifesto, mesmo as que a tag visível corta", () => {
  for (const p of manifest.plugins) {
    const html = card(p.name);
    assert.ok(html, `card de ${p.name}`);
    assert.match(html, new RegExp(`data-category="${p.category}"`), `${p.name}: categoria`);
    const dados = /data-keywords="([^"]*)"/.exec(html)?.[1] ?? "";
    for (const k of p.keywords ?? []) assert.ok(dados.split(" ").includes(k.toLowerCase()), `${p.name}: ${k}`);
  }
});

test("o campo de filtro existe, nasce escondido (sem JS a grade completa aparece) e o app.js o liga", () => {
  assert.match(index, /<input[^>]*id="vitrine-filtro"[^>]*\bhidden\b/);
  const app = read("docs/assets/app.js");
  assert.match(app, /vitrine-filtro/);
  assert.match(app, /data-keywords/);
});

test("todos os cards continuam presentes no HTML estático", () => {
  for (const p of manifest.plugins) assert.ok(card(p.name), p.name);
});

test("digitar no filtro esconde os cards que não casam e mostra o aviso quando nenhum casa", async () => {
  const { runInNewContext } = await import("node:vm");
  const mk = (kw) => ({ hidden: false, getAttribute: () => kw });
  const cards = [mk("voice-chat voz audio"), mk("canvas-sync infra")];
  const handlers = {};
  const filtro = { hidden: true, value: "", addEventListener: (_e, fn) => { handlers.input = fn; } };
  const vazio = { hidden: true };
  const document = {
    getElementById: (id) => ({ "vitrine-filtro": filtro, "vitrine-vazio": vazio })[id] ?? null,
    querySelectorAll: (sel) => (sel.includes("data-keywords") ? cards : []),
  };
  runInNewContext(read("docs/assets/app.js"), { document, window: { matchMedia: () => ({ matches: true }), setTimeout() {} }, navigator: {} });
  assert.equal(filtro.hidden, false);
  filtro.value = "voz";
  handlers.input();
  assert.deepEqual(cards.map((c) => c.hidden), [false, true]);
  filtro.value = "inexistente";
  handlers.input();
  assert.equal(vazio.hidden, false);
  filtro.value = "";
  handlers.input();
  assert.deepEqual(cards.map((c) => c.hidden), [false, false]);
  assert.equal(vazio.hidden, true);
});

test("o campo de filtro continua escondido sem JS: nenhuma regra de autor o reexibe", () => {
  const css = read("docs/assets/styles.css");
  assert.match(css, /\.filter\[hidden\][^{]*\{\s*display:\s*none/);
});

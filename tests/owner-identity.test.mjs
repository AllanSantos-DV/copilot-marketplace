// Identidade do dono: o NOME é público e fica como autor e crédito; e-mail e caminho local de usuário nunca vão a nada publicado.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OWNER = "Allan Santos";
const NEUTRAL = /mantenedor/i;
const PRODUCT_AUTHORS = { "action-bridge": "Action" };
/** Plugins cuja origem ainda publica autor neutro: o nome volta no próximo sync da origem. */
const NEUTRAL_AT_ORIGIN = ["voice-chat", "mcp-bridge", "visual-explainer"];

const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const manifest = JSON.parse(read(".github/plugin/marketplace.json"));
const pluginNames = manifest.plugins.map((p) => p.name);
const pluginJson = (n) => JSON.parse(read(`plugins/${n}/plugin.json`));
const expectedAuthor = (n) => PRODUCT_AUTHORS[n] ?? OWNER;

const publicFiles = () => {
  const out = ["README.md", "AGENTS.md", "CONTRIBUTING.md", "docs/index.html", "docs/catalog.json", ".github/plugin/marketplace.json"];
  for (const n of pluginNames) {
    out.push(`plugins/${n}/plugin.json`);
    if (existsSync(join(ROOT, `docs/p/${n}/index.html`))) out.push(`docs/p/${n}/index.html`);
  }
  return out;
};

test("o dono do manifesto e o autor de cada entrada levam o nome do dono", () => {
  assert.equal(manifest.owner.name, OWNER);
  for (const p of manifest.plugins) assert.equal(p.author?.name, expectedAuthor(p.name), `manifesto: ${p.name}`);
});

test("o plugin.json vendado leva o nome do dono, salvo a origem ainda neutra", () => {
  for (const n of pluginNames) {
    const author = pluginJson(n).author?.name;
    if (NEUTRAL_AT_ORIGIN.includes(n)) {
      assert.match(author, NEUTRAL, `${n}: a origem já publica o nome? tire de NEUTRAL_AT_ORIGIN`);
    } else {
      assert.equal(author, expectedAuthor(n), `plugin.json: ${n}`);
    }
  }
});

test("a vitrine gerada credita o dono e não usa redação neutra no lugar do nome", () => {
  for (const rel of ["docs/index.html", ...pluginNames.map((n) => `docs/p/${n}/index.html`)]) {
    const html = read(rel);
    assert.match(html, new RegExp(`Feito por ${OWNER}`), `${rel}: sem crédito ao dono`);
    assert.doesNotMatch(html, NEUTRAL, `${rel}: redação neutra no lugar do nome`);
  }
});

test("README e AGENTS não trocam o nome do dono por redação neutra", () => {
  for (const rel of ["README.md", "AGENTS.md"]) assert.doesNotMatch(read(rel), /\b(do|pelo|o) mantenedor/i, rel);
});

test("nada publicado traz e-mail pessoal ou caminho local de usuário", () => {
  const email = /[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com)[A-Za-z0-9-]+\.[A-Za-z]{2,}/;
  const userPath = /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>]+/i;
  for (const rel of publicFiles()) {
    const text = read(rel);
    assert.doesNotMatch(text, email, `${rel}: e-mail`);
    assert.doesNotMatch(text, userPath, `${rel}: caminho local de usuário`);
  }
});

test("o teste enxerga redação neutra, e-mail e caminho se aparecerem", () => {
  const email = /[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com)[A-Za-z0-9-]+\.[A-Za-z]{2,}/;
  const userPath = /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>]+/i;
  assert.match("Feito pelo mantenedor", NEUTRAL);
  assert.match("contato: alguem@exemplo.com", email);
  assert.match("C:\\Users\\alguem\\proj", userPath);
  assert.match("C:/Users/alguem/proj", userPath);
});

test("os smokes vendados não trazem caminho de usuário literal", () => {
  const leaks = [];
  for (const n of pluginNames) {
    const dir = join(ROOT, "plugins", n, "selftest");
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".mjs"))) {
      if (/C:\\Users\\[^\\"'`\s]+/i.test(readFileSync(join(dir, f), "utf8"))) leaks.push(`${n}/selftest/${f}`);
    }
  }
  assert.deepEqual(leaks, []);
});

// Instalador do gate global do copilot-marketplace (rode uma vez por máquina).
//
//   node docs/install-gate.mjs           -> instala o hook global e liga o core.hooksPath
//   node docs/install-gate.mjs --status  -> só mostra o estado atual
//   node docs/install-gate.mjs --uninstall
//
// Copia `docs/githooks/{pre-push,commit-msg}` (sh puro, sem node) para `~/.copilot/githooks/` e aponta o
// `git config --global core.hooksPath` para lá. O hook roda em todos os repos, mas só
// age no copilot-marketplace (os hooks são transparentes fora dele). Node puro.
import { copyFileSync, mkdirSync, existsSync, chmodSync, rmSync, rmdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir, platform } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "githooks");
const DEST = join(homedir(), ".copilot", "githooks");
const FILES = ["pre-push", "commit-msg"];
const LEGACY = ["dispatch.mjs", "commit-msg.dispatch.mjs"];

const gitGlobal = (args) => {
  try {
    return execFileSync("git", ["config", "--global", ...args], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};
const currentHooksPath = () => gitGlobal(["--get", "core.hooksPath"]);

const slashes = (p) => p.replace(/\\/g, "/").toLowerCase();
const isDest = (p) => slashes(p) === slashes(DEST);

/** Remove o comentário de fim de linha de shell, respeitando aspas. */
function stripComment(line) {
  let q = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q) q = ""; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** O hook global de outro dono já delega para DEST (cadeia), então não precisa tomar o core.hooksPath. */
function chainsTo(hooksPath) {
  try {
    const code = readFileSync(join(hooksPath, "pre-push"), "utf8")
      .split(/\r?\n/)
      .map(stripComment)
      .join("\n");
    return code.replace(/\\/g, "/").toLowerCase().includes(slashes(DEST));
  } catch {
    return false;
  }
}

const norm = (t) => t.replace(/\r\n/g, "\n");

function status() {
  const hp = currentHooksPath();
  console.log("gate global:");
  console.log(`  core.hooksPath (global): ${hp || "(não setado)"}`);
  console.log(`  destino do hook:         ${DEST}`);
  console.log(`  instalado:               ${FILES.every((f) => existsSync(join(DEST, f))) ? "sim" : "não"}`);
  const velhos = FILES.filter((x) => existsSync(join(DEST, x)) && norm(readFileSync(join(DEST, x), "utf8")) !== norm(readFileSync(join(SRC, x), "utf8")));
  if (velhos.length) console.log(`  ⚠ cópia instalada difere do repo em: ${velhos.join(", ")} — rode: node docs/install-gate.mjs`);
  if (hp && !isDest(hp)) {
    if (chainsTo(hp)) console.log("  core.hooksPath encadeado para o destino do hook: ok.");
    else console.log("  ⚠ core.hooksPath aponta para outro lugar — rode o instalador para ver as opções.");
  }
}

if (process.argv.includes("--status")) {
  status();
  process.exit(0);
}

if (process.argv.includes("--uninstall")) {
  if (isDest(currentHooksPath())) {
    execFileSync("git", ["config", "--global", "--unset", "core.hooksPath"]);
    console.log("gate: core.hooksPath global removido.");
  }
  for (const f of [...FILES, ...LEGACY]) rmSync(join(DEST, f), { force: true });
  try {
    rmdirSync(DEST);
  } catch (e) {
    if (e.code !== "ENOTEMPTY" && e.code !== "ENOENT") throw e;
  }
  console.log("gate: hook global desinstalado.");
  process.exit(0);
}

// ---- instalar ----
mkdirSync(DEST, { recursive: true });
for (const f of FILES) {
  copyFileSync(join(SRC, f), join(DEST, f));
  if (platform() !== "win32") {
    try {
      chmodSync(join(DEST, f), 0o755);
    } catch {}
  }
}
for (const f of LEGACY) rmSync(join(DEST, f), { force: true });
console.log(`gate: hooks copiados para ${DEST}`);

const hp = currentHooksPath();
if (!hp) {
  execFileSync("git", ["config", "--global", "core.hooksPath", DEST]);
  console.log(`gate: core.hooksPath global -> ${DEST}`);
  console.log("gate: pronto. O push neste repo agora exige a página revisada.");
} else if (isDest(hp)) {
  console.log("gate: core.hooksPath já apontava para cá — ok.");
} else if (chainsTo(hp)) {
  console.log(`gate: core.hooksPath global (${hp}) encadeia para ${DEST} — ok.`);
} else {
  console.error(`\ngate: ⚠ core.hooksPath global já está em:\n    ${hp}`);
  console.error("Não sobrescrevi para não quebrar seus outros hooks. Duas opções:");
  console.error(`  1) Mova o conteúdo de ${DEST} para ${hp} (mantendo os dois arquivos).`);
  console.error(`  2) Se puder, aponte o global para cá:  git config --global core.hooksPath "${DEST}"`);
  process.exit(1);
}

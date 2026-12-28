// `docs/install-gate.mjs --status`: o aviso de core.hooksPath só aparece quando o gate de fato não é alcançado.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../docs/install-gate.mjs", import.meta.url));
const SRC = fileURLToPath(new URL("../docs/githooks/", import.meta.url));

let tmp;
let home;
const dest = () => join(home, ".copilot", "githooks");

const status = (hooksPath) => {
  const gitconfig = join(tmp, "gitconfig");
  writeFileSync(gitconfig, hooksPath ? `[core]\n\thooksPath = ${hooksPath.replace(/\\/g, "/")}\n` : "");
  const r = spawnSync(process.execPath, [SCRIPT, "--status"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

const installCopies = () => {
  mkdirSync(dest(), { recursive: true });
  for (const f of ["pre-push", "commit-msg"]) copyFileSync(join(SRC, f), join(dest(), f));
};

const otherHooks = (body) => {
  const dir = join(tmp, "outros-hooks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pre-push"), body);
  return dir;
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "install-gate-"));
  home = join(tmp, "home");
  mkdirSync(home);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

test("hooksPath de outro dono que encadeia para o gate não gera aviso e diz que está encadeado", () => {
  installCopies();
  const out = status(otherHooks(`#!/bin/sh\nPREVIOUS="${dest().replace(/\\/g, "/")}"\n`));
  assert.match(out, /encadeado/);
  assert.doesNotMatch(out, /aponta para outro lugar/);
});

test("hooksPath de outro dono que não encadeia continua avisando", () => {
  installCopies();
  const out = status(otherHooks("#!/bin/sh\nexit 0\n"));
  assert.match(out, /aponta para outro lugar/);
  assert.doesNotMatch(out, /encadeado/);
});

test("hooksPath apontando para o destino do gate não gera aviso", () => {
  installCopies();
  const out = status(dest());
  assert.doesNotMatch(out, /aponta para outro lugar/);
});

test("cópia instalada diferente do repo é apontada; igual não é", () => {
  installCopies();
  assert.doesNotMatch(status(dest()), /difere do repo/);
  writeFileSync(join(dest(), "pre-push"), "#!/bin/sh\nexit 0\n");
  assert.match(status(dest()), /difere do repo em: pre-push/);
});

test("hooksPath de outro dono que só cita o destino em comentário não conta como encadeado", () => {
  installCopies();
  const out = status(otherHooks(`#!/bin/sh\n# antes apontava para ${dest().replace(/\\/g, "/")}/pre-push\nexit 0\n`));
  assert.match(out, /aponta para outro lugar/);
  assert.doesNotMatch(out, /encadeado/);
});

test("hooksPath de outro dono que cita o destino só em comentário no fim da linha não conta como encadeado", () => {
  installCopies();
  const out = status(otherHooks(`#!/bin/sh\nexit 0 # antes: ${dest().replace(/\\/g, "/")}/pre-push\n`));
  assert.match(out, /aponta para outro lugar/);
  assert.doesNotMatch(out, /encadeado/);
});

test("hooksPath de outro dono com ' #' dentro de aspas e a chamada real depois continua encadeado", () => {
  installCopies();
  const d = dest().replace(/\\/g, "/");
  const out = status(otherHooks(`#!/bin/sh\necho " #" && exec "${d}/pre-push" "$@"\n`));
  assert.match(out, /encadeado/);
  assert.doesNotMatch(out, /aponta para outro lugar/);
});

const uninstall = () => {
  const gitconfig = join(tmp, "gitconfig");
  writeFileSync(gitconfig, "");
  const r = spawnSync(process.execPath, [SCRIPT, "--uninstall"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" },
  });
  assert.equal(r.status, 0, r.stderr);
};

test("desinstalar remove só os hooks do gate e mantém o que outro pôs na pasta", () => {
  installCopies();
  writeFileSync(join(dest(), "post-merge"), "#!/bin/sh\n");
  uninstall();
  assert.deepEqual(readdirSync(dest()), ["post-merge"]);
});

test("desinstalar apaga a pasta quando só havia os hooks do gate", () => {
  installCopies();
  uninstall();
  assert.equal(existsSync(dest()), false);
});

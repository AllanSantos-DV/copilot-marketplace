/**
 * Restringe os caminhos que as tools expostas ao modelo podem tocar às pastas do projeto e da memória local.
 * @module pathGuard
 */
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** Verdadeiro também para um link simbólico quebrado, que o existsSync não enxerga e a escrita seguiria. */
function existsOrIsLink(p) {
    try { lstatSync(p); return true; } catch { return false; }
}

/** Resolve links simbólicos do ancestral existente mais próximo, para um destino que ainda não existe. */
function realResolve(p) {
    const abs = resolve(p);
    const tail = [];
    let cur = abs;
    while (!existsOrIsLink(cur)) {
        const parent = dirname(cur);
        if (parent === cur) return abs;
        tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ""));
        cur = parent;
    }
    return resolve(realpathSync(cur), ...tail);
}

const isInside = (root, p) => {
    const rel = relative(root, p);
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
};

/**
 * @param {string} path caminho pedido pelo modelo
 * @param {string[]} roots pastas permitidas
 * @returns {string} o caminho resolvido
 * @throws {Error} quando o caminho cai fora de todas as pastas permitidas
 */
export function assertInsideRoots(path, roots) {
    if (!path) throw new Error("caminho vazio");
    if (/^[A-Za-z]:/.test(path) ? path.slice(2).includes(":") : path.includes(":")) throw new Error(`o caminho ${path} usa fluxo alternativo (nome:fluxo), que não é um arquivo comum`);
    const target = realResolve(path);
    const allowed = roots.filter(Boolean).map(realResolve);
    if (!allowed.some((r) => isInside(r, target))) {
        throw new Error(`o caminho ${path} fica fora das pastas permitidas (a pasta do projeto e a pasta de estado da memória); mova o arquivo para dentro do projeto`);
    }
    return target;
}

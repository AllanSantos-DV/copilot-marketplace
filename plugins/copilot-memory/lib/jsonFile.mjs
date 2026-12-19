/**
 * Leitura e escrita de pequenos arquivos de estado JSON do plugin. A leitura é tolerante (ausente ou corrompido
 * vira objeto vazio); a escrita é atômica (tmp + rename) para um leitor concorrente nunca ver arquivo pela metade.
 * @module jsonFile
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** @returns {object} o objeto do arquivo, ou {} se ausente/corrompido/não-objeto */
export function readJsonObject(path) {
    try {
        const o = JSON.parse(readFileSync(path, "utf8"));
        return o && typeof o === "object" ? o : {};
    } catch {
        return {};
    }
}

/**
 * Grava o objeto de forma atômica; nunca lança, mas uma falha é devolvida como false e escrita no stderr.
 * Technical doc: docs/scope/technical/lib.md#lib/jsonFile.mjs::writeJsonAtomic
 */
export function writeJsonAtomic(path, obj) {
    try {
        mkdirSync(dirname(path), { recursive: true });
        const tmp = path + "." + process.pid + ".tmp";
        writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
        renameSync(tmp, path);
        return true;
    } catch (e) {
        console.error(`copilot-memory: não consegui gravar ${path}: ${e.message}`);
        return false;
    }
}

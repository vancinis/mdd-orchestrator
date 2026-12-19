import fs from 'node:fs';
import { join } from 'node:path';
import { installationPaths } from '../install/installation-paths.js';
import { LocalFiles, readBoundedRegularFile, realDirectoryExists } from '../shared/local-files.js';
import { scopedPath } from '../shared/safe-paths.js';
import { profileName } from '../settings.js';

const STORE = 'persona-selections.json';
const STORE_LIMIT = 128 * 1024;
const PERSONA_LIMIT = 16 * 1024;
const STORE_PROBLEM = 'No se pudo leer o guardar persona-selections.json. Revisa los permisos; si el archivo es inválido, haz una copia y repáralo o muévelo antes de reintentar.';
const DIRECTORY_PROBLEM = 'No se pudo abrir el directorio global mdd/personas. Revisa que sea un directorio real y accesible, sin enlaces.';
const FILE_PROBLEM = 'No se pudo leer la persona. Comprueba que sea un archivo .md directo en mdd/personas, sin enlaces, con texto UTF-8 no vacío, sin caracteres NUL y de hasta 16 KiB.';

function personaName(value: unknown): value is string {
  return typeof value === 'string' && /\.md$/i.test(value) &&
    !/[\\/:*?"<>|\p{Cc}\p{Cs}]/u.test(value) &&
    !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(value);
}

function parseSelections(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new Error(STORE_PROBLEM);
  }
  const selections: Record<string, string> = {};
  for (const [profile, name] of Object.entries(value)) {
    if (!personaName(name)) throw new Error(STORE_PROBLEM);
    selections[profileName(profile)] = name;
  }
  return selections;
}

function decodeSelections(text: string | undefined): Record<string, string> {
  return text === undefined ? {} : parseSelections(JSON.parse(text));
}

export function loadPersonaSelections(): { selections: Record<string, string>; problem?: string } {
  try {
    const { ownedRoot } = installationPaths();
    if (!realDirectoryExists(ownedRoot)) return { selections: {} };
    return { selections: decodeSelections(new LocalFiles(ownedRoot).read(STORE, STORE_LIMIT)) };
  } catch { return { selections: {}, problem: STORE_PROBLEM }; }
}

export function savePersonaSelections(selections: Record<string, string>): void {
  try {
    const next = parseSelections(selections);
    const { ownedRoot } = installationPaths();
    new LocalFiles(ownedRoot).update(STORE, previous => {
      // Validate the current on-disk file under the same lock, even when clearing.
      decodeSelections(previous);
      return Object.keys(next).length ? `${JSON.stringify(next, null, 2)}\n` : undefined;
    }, STORE_LIMIT);
  } catch { throw new Error(STORE_PROBLEM); }
}

function personaDirectory(): string | undefined {
  const { ownedRoot } = installationPaths();
  if (!realDirectoryExists(join(ownedRoot, 'personas'))) return undefined;
  return scopedPath(ownedRoot, 'personas', true);
}

function readBody(directory: string, name: string): string {
  const bytes = readBoundedRegularFile(scopedPath(directory, name), PERSONA_LIMIT);
  const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!body.trim() || body.includes('\0')) throw new Error(FILE_PROBLEM);
  return body;
}

export function listPersonas(): { names: string[]; problem?: string } {
  const names: string[] = [];
  try {
    const directory = personaDirectory();
    if (!directory) return { names };
    for (const name of fs.readdirSync(directory).sort()) {
      if (!personaName(name)) continue;
      try {
        readBody(directory, name);
        names.push(name);
      } catch { /* One invalid entry must not hide valid personas. */ }
    }
    return { names };
  } catch { return { names, problem: DIRECTORY_PROBLEM }; }
}

export function readPersona(name: string): { body?: string; problem?: string } {
  if (!personaName(name)) return { problem: FILE_PROBLEM };
  let directory: string | undefined;
  try { directory = personaDirectory(); }
  catch { return { problem: DIRECTORY_PROBLEM }; }
  try {
    // Use the exact directory entry even on case-insensitive filesystems.
    if (directory && fs.readdirSync(directory).includes(name)) return { body: readBody(directory, name) };
  } catch { /* Do not expose OS errors or persona text in diagnostics. */ }
  return { problem: FILE_PROBLEM };
}

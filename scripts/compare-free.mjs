import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyAgentPolicy } from '../dist/opencode-plugin.js';
import { freeCoordinatorSystem, installedAsset } from '../dist/project-assets.js';
import { defaultSettings } from '../dist/settings.js';
import { digest } from './contract-cases.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const agent = 'assets/opencode/agents/mdd-orchestrator.md';
const policy = 'assets/opencode/contracts/free-coordinator.md';
const previous = `03c6a35b11bf26512d47a44e596dc14a6bb93722:${policy}`;

function historicalBody() {
  try {
    return execFileSync('git', ['--no-lazy-fetch', 'cat-file', 'blob', previous],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    console.error(`Comparación incompleta: no se pudo leer el historial local (${previous}). ${error.message}`);
    process.exit(1);
  }
}

const historical = historicalBody();
const installed = installedAsset(root, agent).content;
const header = /^---\n[\s\S]*?\n---\n\n/.exec(installed);
if (!header) throw new Error(`Cabecera no reconocida: ${agent}`);
const classic = installed.slice(header[0].length);

function inventory(variant, source, freeSystem) {
  const settings = defaultSettings();
  const profile = settings.profiles[settings.activeProfile];
  profile.answers.mode = 'automatic';
  profile.freeMode = freeSystem !== undefined;
  const draft = { id: 'mdd-orchestrator', system: classic, permissions: [] };
  applyAgentPolicy(draft, settings, false, freeSystem);
  const { system } = draft;
  return { variant, source, bytes: Buffer.byteLength(system), sha256: digest(system), system };
}

console.log(JSON.stringify([
  inventory('classic', `local: installedAsset(${agent})`),
  inventory('previous-free', previous, historical),
  inventory('candidate-free', `local: ${policy} + assets/opencode/contracts/coordinator-common.md`, freeCoordinatorSystem(root)),
], null, 2));

# Changelog

Las versiones de MDD se publican como etiquetas Git `v<versión>`. Las entradas nuevas las genera
`npm run release -- <versión>` a partir de Conventional Commits; no las edites a mano dentro de un
commit de release. Más información en [docs/installation.md](docs/installation.md#versiones-y-releases-mantenimiento).

## [1.1.0] - 2026-12-28

Estable · cambios desde `v1.0.1` (intervalo `v1.0.1..d721724`, 6 commits).

### Funcionalidades
- **config:** add opt-in free mode for the orchestrator (`15694ca`)
- **free-mode:** coordinate work by outcome and share coordinator safeguards (`31ab662`)

### Correcciones
- **packaging:** separate the runtime free mode contract (`0adf9ad`)
- **orchestrator:** share operational impact checks with Free Mode (`09907a9`)

## [1.0.1] - 2026-12-23

Estable · cambios desde `v1.0.0` (intervalo `v1.0.0..671e9a1`, 1 commits).

### Correcciones
- **planning:** surface operational impact before implementation (`11ade99`)

## [1.0.0] - 2026-12-21

Estable · cambios desde `v0.14.1` (intervalo `v0.14.1..e0ddcd1`, 3 commits).

### Cambios incompatibles
- **planning:** mdd-design ya no se instala como actor independiente; las rutas high usan mdd-plan. Los modelos mdd-design existentes se aceptan como alias y los artefactos Design históricos siguen siendo válidos. (`f6ba7e0`)

### Funcionalidades
- **planning:** share a structured task graph (`4b9efc2`)

### Correcciones
- **planning:** check local facts before escalating blockers (`4bac4ae`)

## [0.14.1] - 2026-12-19

Estable · cambios desde `v0.14.0` (intervalo `v0.14.0..06eb610`, 2 commits).

### Otros cambios
- group sources and tests by responsibility (`1611ba3`)

## [0.14.0] - 2026-12-19

Estable · cambios desde `v0.13.0` (intervalo `v0.13.0..3cfdc72`, 3 commits).

### Funcionalidades
- **opencode:** select model profiles per session (`42b943f`)
- **setup:** manage the profile selector across version switches (`c03ab07`)

### Otros cambios
- explain session profile selection and model precedence (`959fa4a`)

## [0.13.0] - 2026-12-18

Estable · cambios desde `v0.12.0` (intervalo `v0.12.0..5f74f92`, 10 commits).

### Funcionalidades
- **config:** let the orchestrator adapt report detail (`b5f43f4`)

### Correcciones
- **ship:** sync the remote base before publishing PRs (`ba8b48c`)
- **orchestrator:** apply report detail to user-facing replies (`a0fc478`)
- **config:** default unset report detail to adaptive (`5f89121`)

## [0.12.0] - 2026-12-18

Estable · cambios desde `v0.11.4` (intervalo `v0.11.4..4cc5ae7`, 1 commits).

### Funcionalidades
- **plan:** strengthen task handoffs and self-review (`69334db`)

## [0.11.4] - 2026-12-17

Estable · cambios desde `v0.11.3` (intervalo `v0.11.3..48437ad`, 2 commits).

### Correcciones
- **contracts:** require informed approval for material scope changes (`92a87d6`)
- **contracts:** bound approved work and track repairs by cause (`197ac77`)

## [0.11.3] - 2026-12-15

Estable · cambios desde `v0.11.2` (intervalo `v0.11.2..8e4d415`, 2 commits).

Sin cambios relevantes en este intervalo.

## [0.11.2] - 2026-12-15

Estable · cambios desde `v0.11.1` (intervalo `v0.11.1..f478b98`, 1 commits).

### Correcciones
- **doctor:** accept resolvable OpenCode plugin versions (`d30b8cd`)

## [0.11.1] - 2026-12-15

Estable · cambios desde `v0.11.0` (intervalo `v0.11.0..41e4be4`, 1 commits).

### Correcciones
- **mdd:** anchor next actions to acceptance evidence (`0f89ba2`)

## [0.11.0] - 2026-12-15

Estable · cambios desde `v0.10.1` (intervalo `v0.10.1..7cfe7d9`, 5 commits).

### Funcionalidades
- **codegraph:** activate guidance for MDD agents (`719315b`)
- **skills:** bundle an independent MDD skill toolkit (`e96d87a`)
- **orchestrator:** lead with decisions, outcomes and limits (`f5dc0a0`)

## [0.10.1] - 2026-12-14

Estable · cambios desde `v0.10.0` (intervalo `v0.10.0..ea7e86b`, 1 commits).

Sin cambios relevantes en este intervalo.

## [0.10.0] - 2026-12-11

Estable · cambios desde `v0.9.2` (intervalo `v0.9.2..6ba1cd6`, 4 commits).

### Funcionalidades
- **integrations:** manage optional MCP tools and updates (`e460ad0`)

### Correcciones
- **versions:** suppress maintenance during managed fetches (`504078a`)
- **integrations:** preserve binaries and update the reviewed alias (`8397ab9`)
- **config:** preserve integration choices across menu visits (`d297c39`)

## [0.9.2] - 2026-12-09

Estable · cambios desde `v0.9.1` (intervalo `v0.9.1..ef2b74e`, 1 commits).

### Correcciones
- **contracts:** make apply implementation handoffs explicit (`8a40222`)

## [0.9.1] - 2026-11-27

Estable · cambios desde `v0.9.0` (intervalo `v0.9.0..bc70b6d`, 1 commits).

### Correcciones
- **contracts:** look up engram tools through code mode (`8f6db9e`)

## [0.9.0] - 2026-11-27

Estable · cambios desde `v0.8.0` (intervalo `v0.8.0..7616120`, 1 commits).

### Funcionalidades
- **skills:** add mdd-ship skill and /ship command (`a4d95a6`)

## [0.8.0] - 2026-11-27

Estable · cambios desde `v0.7.0` (intervalo `v0.7.0..6854b6c`, 3 commits).

### Funcionalidades
- **release:** sync main with the published stable metadata (`e605d2c`)
- **release:** add a sticky version comment to preview PRs (`83b9ab3`)

### Otros cambios
- **release:** document the PR comment and main version sync (`0757037`)

## [0.7.0] - 2026-11-27

Estable · cambios desde `v0.6.0` (intervalo `v0.6.0..9baf20c`, 4 commits).

### Funcionalidades
- **contracts:** keep runs as current state with iterations and records (`fe74cd6`)
- **scripts:** add a read-only context audit for orchestrator sessions (`4ff0cb3`)
- **plugin:** warn on high context and checkpoint the run at compaction (`7c40f5f`)

### Otros cambios
- explain run resume, iterations and context settings (`607bd49`)

## [0.6.0] - 2026-11-20

Estable · cambios desde `v0.5.0` (intervalo `v0.5.0..072516a`, 10 commits).

### Funcionalidades
- **verify:** probe edge cases and classify findings by severity (`4092bed`)
- **apply:** write tests first and prove existing behavior holds (`9725dba`)
- **runs:** mirror runs to engram and version them only on request (`bdd0b5b`)
- **workflow:** rerun one reported check before accepting results (`63ccb59`)
- **workflow:** keep apply inside an explicit edit surface (`a2a0299`)
- **skills:** resolve skills once per run and pass them by path (`a78df8c`)

### Correcciones
- **contracts:** prefer focused tests and reuse valid evidence (`f63bf9c`)
- **release:** recognize identical tags before pushing (`4dfb250`)

## [0.5.0] - 2026-11-14

Estable · cambios desde `v0.4.0` (intervalo `v0.4.0..7675ce0`, 1 commits).

### Funcionalidades
- **reporting:** explain actor results and run outcomes (`1f049a1`)

## [0.4.0] - 2026-11-14

Estable · cambios desde `v0.3.2` (intervalo `v0.3.2..210cfe6`, 3 commits).

### Funcionalidades
- **release:** add verified tag-only release automation (`69bb96e`)
- **ci:** wire automated preview and stable release workflows (`2bd09b6`)

### Otros cambios
- **release:** track source-aware manual release metadata (`d1c709f`)

## [0.4.0-preview.1] - 2026-11-07

Preview · cambios desde `v0.3.0` (intervalo `v0.3.0..8e66bc8`, 7 commits).

### Funcionalidades
- **verify:** probe edge cases and classify findings by severity (`4092bed`)
- **apply:** write tests first and prove existing behavior holds (`9725dba`)
- **runs:** mirror runs to engram and version them only on request (`bdd0b5b`)
- **workflow:** rerun one reported check before accepting results (`63ccb59`)
- **workflow:** keep apply inside an explicit edit surface (`a2a0299`)
- **skills:** resolve skills once per run and pass them by path (`a78df8c`)

## [0.3.3-preview.1] - 2026-11-12

Preview · cambios desde `v0.3.2` (intervalo `v0.3.2..1f049a1`, 1 commits).

### Funcionalidades
- **reporting:** explain actor results and run outcomes (`1f049a1`)

## [0.3.2] - 2026-11-11

Estable · cambios desde `v0.3.1` (intervalo `v0.3.1..1edb065`, 2 commits).

### Correcciones
- **agents:** keep planning proportional to approved scope (`549d696`)
- **tests:** restore cross-platform suite reliability (`1edb065`)

## [0.3.1] - 2026-11-10

Estable · cambios desde `v0.3.0` (intervalo `v0.3.0..1c57831`, 2 commits).

### Funcionalidades
- **skills:** add visual explanation artifacts (`48fabce`)

### Correcciones
- **explain:** clarify output ownership and guard mobile readability (`2cb05ee`)

## [0.3.0] - 2026-11-05

Estable · cambios desde `v0.2.0` (intervalo `v0.2.0..8f55419`, 5 commits).

### Funcionalidades
- **release:** add release script with changelog and local tags (`664d67f`)
- **versions:** add version manager to switch between stable, preview and dev (`ec3f164`)

### Correcciones
- **apply:** strengthen integration and scoped verification guidance (`53a71ea`)
- **verify:** require scoped evidence and level-aware verification (`03fa8c0`)
- **contracts:** write files with native tools to keep text intact (`8f55419`)

## [0.2.0] - 2026-10-30

Estable · línea base histórica en el commit `34a93f6` (`34a93f67ba405aa50850839c7cc3405374e61544`).
La etiqueta `v0.2.0` se crea aparte con `npm run release -- --bootstrap`; este CHANGELOG y el script de
release no existen dentro de ese commit. No hay notas generadas para esta versión.

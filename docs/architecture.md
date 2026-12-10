# Arquitectura de MDD

MDD 0.2 es un conjunto de **agentes de OpenCode guiados por contratos en Markdown**, más un
plugin mínimo y un instalador. El orquestador lee los contratos y decide; ninguna herramienta
valida ni rechaza su trabajo. El plugin aplica el aislamiento de los jueces de Judgment Day y
asiste al orquestador con un aviso de contexto y un punto de control para la compactación.

## Componentes

| Componente | Dónde está | Qué hace |
|---|---|---|
| Contratos | `assets/opencode/contracts/` | Las guías: el flujo de trabajo (`workflow.md`), el formato del archivo de ejecución (`run-file.md`) y las reglas comunes de los actores (`actor.md`). |
| Agentes | `assets/opencode/agents/` | Un archivo por actor con su rol. Al instalarse, cada marcador `<!-- mdd:include contracts/… -->` se reemplaza por el texto del contrato, así que cada agente instalado se lee completo por sí solo. |
| Skills | `assets/opencode/skills/` | Procedimientos que se cargan solo cuando se piden: `mdd-grill`, `mdd-pr-body`, `mdd-judgment-day`, `mdd-doc`, `mdd-explain`, `mdd-cleanup` y `mdd-ship`. Las skills relevantes del proyecto o del host se resuelven una vez por ejecución, se anotan en el Scope del run file y se pasan a los actores por la ruta exacta de su `SKILL.md`. |
| Comandos | `assets/opencode/commands/` | `/ship` corre en la sesión actual de OpenCode y carga `mdd-ship`. Es el pedido explícito de publicar solo ese cambio, sin abrir una ejecución; la skill define el procedimiento. |
| Plugin | `src/opencode-plugin.ts` | Asigna modelos a los agentes MDD y valores por defecto a llamadas nuevas a `explore`/`general` desde el orquestador, agrega las preferencias (`mode`, `summary`), integra el aviso de contexto y el punto de control, y registra la única herramienta: `mdd_jd_inspect`, solo para los jueces. |
| Instalador y CLI | `src/cli.ts`, `src/setup*.ts`, `src/config-ui.ts`, `src/doctor.ts` | `mdd-ai setup`, `update`, `link`, `doctor`, `config` y `profile` de la versión activa. |
| Gestor de versiones | `src/version-*.ts`, `src/versions.ts` | `mdd-ai use` y `versions`, el asistente de versiones, el clon propio del origen, respaldos, caché y recuperación. Vive en `mdd/manager`, fuera del paquete instalado, y atiende `link`; `setup` y `update` abren primero el asistente y solo delegan en la versión activa si se conserva la actual; delega el resto sin cambios a la versión activa. Decisiones: [ADR 0001](adr/0001-git-tags-and-owned-clone.md), [0002](adr/0002-separate-version-manager.md), [0003](adr/0003-backup-and-replace-on-switch.md). |

```mermaid
flowchart LR
  U([Usuario]) --> O["mdd-orchestrator<br/>agente primario"]
  O -->|"lee"| C["Contratos<br/>(dentro de su prompt)"]
  O -->|"crea y actualiza"| R[(".mdd/runs/&lt;id&gt;.md")]
  O -->|"subagente"| A["Actores<br/>explore · risk · plan · propose<br/>spec · design · tasks · apply · verify"]
  A -->|"escriben su artefacto"| D[(".mdd/runs/&lt;id&gt;/NN-actor.md")]
  A -->|"reporte corto con Record"| O
  O -->|"Judgment Day"| J["Jueces A y B"]
  J -->|"mdd_jd_inspect<br/>única herramienta"| G[("Objetos Git<br/>comprometidos")]
  P["Plugin"] -.->|"modelos, preferencias,<br/>aviso de contexto y punto de control"| O
  P -.-> J
```

## Versiones y gestor

El comando `mdd-ai` apunta a `mdd/manager/entry.mjs`, no al paquete instalado. El gestor atiende
`use`, `versions` y `link`, abre el asistente de versiones y, para todo lo demás (`doctor`,
`config`, `profile`…), ejecuta la CLI de la versión activa y restaura los lanzadores al terminar.
Cada versión se obtiene de una etiqueta Git `v<versión>` en un clon propio del origen y se instala
tras un respaldo. Un diario y un bloqueo permiten revertir o terminar un cambio interrumpido. El
gestor solo avanza de revisión y nunca lo reemplaza un cambio de versión. Ver
[instalación](installation.md#elegir-y-cambiar-de-versión) y los ADR en [`adr/`](adr).

### Releases automáticos

Las etiquetas pueden crearse también desde un workflow (`scripts/release-auto.mjs`,
`scripts/release-smoke.mjs`, `.github/workflows/`). Una etapa de validación ejecuta el código del
candidato con permisos de solo lectura; una etapa de publicación con permiso de escritura solo
ejecuta la definición de `main`, no el código del candidato, y publica etiquetas anotadas
inmutables. Después sincroniza los metadatos de la última estable con un commit separado
`chore(release): v<versión>` y un push directo a `main` en avance rápido. Un job separado crea un
comentario de estado del preview por PR elegible y actualiza ese mismo comentario sin ejecutar
código de la PR. Se activa únicamente tras fusionarlo y verificar ajustes y permisos; hasta
entonces el release manual sin push es la vía vigente. Detalle en
[instalación](installation.md#releases-automáticos-preview-y-stable) y
[ADR 0004](adr/0004-automatic-releases.md).

## Por qué contratos y no herramientas

La versión 0.1 confiaba la calidad a un motor de unas 23.000 líneas: 13 herramientas `mdd_*` que
validaban contratos JSON, aprobaciones, alcances, huellas de archivos y la forma de cada reporte.
Cada validación era un punto donde el trabajo podía frenarse, y en la práctica se frenaba:

| Evidencia (registros en [`history/v0.1`](history/v0.1)) | Qué muestra |
|---|---|
| En 8 conversaciones reales, `mdd_adapt` se llamó 30 veces y 24 fueron para leer su esquema de 18 KB. Ninguna ejecución v3 llegó a admitirse. | El protocolo era más difícil de usar que el trabajo mismo. |
| 6 de 14 reportes de actores rechazados en un incidente, por contratos que se contradecían entre sí. | Los rechazos no venían de mal trabajo sino de reglas incoherentes. |
| El motor registraba la evidencia que reportaban los actores, sin certificar que los comandos se hubieran ejecutado. | Gran parte de la validación revisaba la forma de lo que el propio modelo escribía. Una guía clara logra casi lo mismo sin rechazar. |
| Cada arreglo de un bloqueo agregaba más código (casi 2.000 `throw`/`reject` en `src/`). | El costo de mantener las reglas crecía con cada mejora. |

La 0.2 invierte el enfoque: **el agente interpreta guías y nada lo bloquea**. Los permisos
nativos de OpenCode siguen siendo el límite real de lo que un agente puede hacer.

### Qué se pierde y por qué es aceptable

| Antes (0.1, por código) | Ahora (0.2, por guía) | Por qué alcanza |
|---|---|---|
| Aprobación nativa de un solo uso por operación | En modo interactivo, el orquestador pregunta antes de cada actor | La pregunta sigue siendo el formulario nativo de OpenCode; una respuesta clara en el chat también vale. |
| Reanudar desde un checkpoint sellado | Reanudar leyendo `.mdd/runs/<id>.md` | El archivo es legible por personas y por cualquier conversación; no depende del proceso del plugin. |
| Alcance de escritura cercado (`mdd_worker_edit`) | Cada Apply recibe las tareas y la lista de archivos que puede cambiar; el orquestador compara su diff con esa lista | Los permisos nativos de edición siguen aplicándose; la lista es parte de la guía, no un sandbox real. |
| Esquema JSON de cada reporte, validado | Reporte corto en Markdown y artefacto en disco | El orquestador lee prosa estructurada; no hay reportes "ilegibles" que rechazar. |
| Memoria Engram gestionada por MDD | Si Engram está instalado como MCP, el orquestador guarda en él una copia de cada ejecución y la usa para reanudar si falta el archivo local | MDD no instala ni arranca servicios; el archivo local sigue siendo la fuente de verdad. |

## Qué se aplica por código y qué es guía

La asignación de modelos sigue siendo responsabilidad del plugin, no un motor de enrutamiento.
`models` configura definiciones de agentes MDD; `subagentModels` es un mapa opcional por perfil
solo para `explore` y `general`. Un hook nativo `execute.before` comprueba el agente llamador
aportado por OpenCode (`mdd-orchestrator`) y el destino de la entrada estructurada de `subagent`.
Solo agrega un modelo si la llamada es nueva y no tiene uno explícito; no cambia llamadas
reanudadas, otras entradas, permisos ni definiciones nativas. La precedencia y el uso de perfiles
están en [configuración](installation.md#modelos-de-subagentes-nativos).

| Regla | Cómo se aplica |
|---|---|
| Los jueces de Judgment Day solo leen objetos Git comprometidos | **Código.** El plugin les niega todos los permisos salvo `mdd_jd_inspect` y quita cualquier otra herramienta de su contexto. La herramienta rechaza cualquier otro agente. |
| Aviso de contexto al alcanzar el umbral (70% por defecto) | **Código.** El plugin compara el uso de la sesión del orquestador con el límite que OpenCode informa para ese modelo. Sin datos válidos y compatibles no estima el porcentaje. Se puede apagar o cambiar de umbral por perfil; apagar el aviso no afecta al punto de control. |
| Punto de control al compactar | **Código.** Reconoce la ejecución activa solo por las escrituras de esa sesión en su archivo que siguen visibles en la solicitud de compactación, nunca por marcas repetidas en un resumen; sin ninguna, no agrega nada. Si la identifica, agrega su ID y el `## Now` completo leído del disco al material para el resumen. Si la lectura falla o supera los límites de seguridad, agrega el ID conocido y una indicación de releer, sin recortar la sección. Si el archivo no tiene `## Now`, indica retomar desde sus secciones y su registro. Si la asociación es ambigua, no incluye `## Now` de ninguna candidata. Se puede apagar por perfil sin afectar al aviso. |
| `mdd-security` no modifica nada | **Permisos del agente** (frontmatter): lectura y unos pocos comandos `git` de solo lectura. |
| `mdd-jd-fix` pide permiso para editar y ejecutar | **Permisos del agente**: `edit: ask`, `bash: ask`. |
| Flujo de trabajo (niveles, orden de actores, formato de reportes, verificación, cierre) | **Guía.** Está en los contratos y el orquestador lo interpreta. |

El plugin lee estas opciones al iniciar. Para cambiarlas, usá `mdd-ai config` → **Contexto** y
reiniciá OpenCode.

El aviso no pausa la sesión ni abre otra. El contrato le indica al orquestador terminar el paso,
actualizar `## Now`, intentar la copia en Engram y proponerte que retomes en una conversación nueva.
Sin ejecución activa, la propuesta lleva un resumen breve y el próximo paso. El modelo que
resume puede omitir el punto de control: después de la compactación, el orquestador relee el
encabezado y `## Now` desde el disco y reescribe `## Now`, lo que restablece la asociación.
La entrega del aviso y el límite efectivo todavía necesitan validación en uso real; no hay
garantía de evitar compactaciones ni de ahorrar tokens.

## Flujo de una ejecución

```mermaid
flowchart TD
  REQ["Pedido del usuario"] --> DEC{"¿Conviene una ejecución?"}
  DEC -- "No: pregunta o cambio chico" --> DIRECT["El orquestador lo resuelve directo"]
  DEC -- Sí --> LVL{"Nivel"}
  LVL -- low --> L["apply → checks"]
  LVL -- medium --> M["explore → plan → apply → verify"]
  LVL -- high --> H["explore → propose → spec → design<br/>→ tasks → apply → verify"]
  L --> V{"¿Verificado?"}
  M --> V
  H --> V
  V -- Sí --> OK(["completed"])
  V -- "No, modo automático" --> FIX["Hasta 2 rondas de corrección:<br/>apply con los bloqueantes → verify"]
  FIX --> V
  V -- "No, decide el usuario" --> CU(["closed-unverified<br/>con las brechas como límites"])
```

Verify separa los hallazgos en bloqueantes y advertencias: solo los bloqueantes (y los requisitos
incumplidos) abren rondas de corrección; las advertencias quedan como límites.

Después de cada actor, el orquestador explica en español qué produjo esa fase (qué se encontró,
decidió, cambió o comprobó) a partir de su reporte corto y, en modo automático, sigue sin esperar
confirmación. Al cerrar, una respuesta final explica la ejecución completa según la ruta seguida:
qué se entregó, por qué, qué se verificó y qué queda pendiente.

El detalle (cuándo escalar, preguntas, apply en paralelo, reportes, cierre, reanudación) está en
[`contracts/workflow.md`](../assets/opencode/contracts/workflow.md).

## El archivo de ejecución

Toda ejecución vive en el proyecto, en `.mdd/runs/<id>.md`, con sus artefactos al lado en
`.mdd/runs/<id>/`. Es la única fuente de verdad: pedido textual, criterios de aceptación, alcance,
decisiones, plan, registro, verificación y límites. El orquestador es el único que lo edita; cada
actor escribe solo su propio artefacto. Formato completo en
[`contracts/run-file.md`](../assets/opencode/contracts/run-file.md).

`## Now` se reescribe en cada paso con la fase, iteración, próximo paso, bloqueos y último estado
verificado. Para retomar, incluso después de compactar, el orquestador selecciona desde el disco
solo los metadatos iniciales y `## Now` completo, hasta el siguiente título del mismo nivel o el
fin del archivo. Si la herramienta limita la salida, lee los rangos faltantes o informa que el
punto de control no está disponible; no usa un fragmento como si fuera el punto de control completo.

### Selector local (piloto)

Desde la raíz de este checkout de confianza, sin instalar nada:

```sh
node scripts/run-select.mjs 20261209-run-selector-ab
node scripts/run-select.mjs 20261209-run-selector-ab --locate 'Verification'
```

Reemplazá el ID por el de una ejecución conocida. El primer comando devuelve solo los metadatos
iniciales y `## Now` completos. El segundo devuelve `INICIO FIN`: líneas inclusivas, numeradas
desde 1, para una lectura nativa. El título distingue mayúsculas y minúsculas. Ninguno edita
archivos ni requiere una herramienta del plugin.

Si no hay una copia de confianza, el comando falla o la salida llega incompleta, usá la búsqueda
nativa por título exacto y leé solo los rangos necesarios. El selector rechaza entradas de más
de 4 MiB o puntos de control de más de 32.000 unidades UTF-16 en vez de recortarlos. Medir dos
pares de sesiones sintéticas no alcanza para extrapolar el impacto sobre el contexto a otros usos.

### Consulta y edición

Para consultar o editar otra sección, primero ubica sus límites o la fila por su identificador.
Por ejemplo, para actualizar `## Verification`, lee solo la fila y el contexto necesario para
aplicar un parche puntual. No lee el archivo entero para retomar, resumir ni editar una ejecución
estándar. Si el estado falta o está desactualizado, lo recupera de secciones o informes pertinentes
e indica lo que no pudo confirmar. En ejecuciones anteriores sin `## Now`, usa las secciones y
el registro sin migrar el archivo ni mover artefactos.

| Qué se guarda | Dónde |
|---|---|
| Artefactos de la primera iteración (`I1`) | En la raíz de `.mdd/runs/<id>/`. |
| Artefactos de iteraciones siguientes | En `i<n>-<slug>/`, por ejemplo `i2-<slug>/`. |
| Evidencia de ejecución (logs de comandos, pruebas exploratorias, capturas) | En `evidence/`; los perfiles de navegador y otros datos pesados van fuera de `.mdd/runs/`. |
| Registro de una iteración cerrada | En `history.md`, con una línea de resumen enlazada desde el archivo de ejecución. |

Un cambio aprobado de la misma funcionalidad, después de llegar a Verify en una ejecución
activa, abre la siguiente iteración. Una corrección de la aceptación vigente queda en la actual;
una capacidad nueva o trabajo nuevo después del cierre va a una ejecución vinculada.

Una explicación en HTML pedida explícitamente con `mdd-explain` no abre una ejecución. Sin
ejecución se guarda en `.mdd/artifacts/<tema>/index.html`; si se asocia a una existente, en
`.mdd/runs/<id>/artifacts/<tema>/index.html`. Es material de lectura, no la fuente de verdad: esa
sigue siendo el archivo de ejecución.

Ventajas frente a un estado interno:

- **Se reanuda desde cualquier lado:** otra conversación, después de reiniciar, o una persona
  leyendo el archivo.
- **Evita releer artefactos:** los actores devuelven un `## Record` con los cambios al plan, checks
  y brechas que correspondan. El orquestador lo usa para actualizar el archivo y elegir qué check
  repetir; si falta un dato, se lo pide al mismo actor.
- **Es auditable:** el registro y la verificación quedan escritos en texto plano.

`.mdd/.gitignore` es el interruptor y su primera línea es la marca. Por defecto es local
(`# mdd: local`, con `*`): el orquestador lo crea si falta. Cuando pedís versionar las ejecuciones,
lo reescribe con `# mdd: versioned`, que deja pasar `.gitignore` y `runs/**`; así la decisión viaja
con el repositorio. `lessons.md` sigue local. Un `.gitignore` con otro contenido se respeta, y si
un `.gitignore` de la raíz sigue ignorando `.mdd/`, MDD pregunta antes de editarlo. MDD no hace
`git add` ni commit salvo que se lo pidas. Que falte el archivo nunca significa "versionado".

Cuando Engram está disponible, el orquestador guarda además una copia del archivo de ejecución
(solo ese, no los artefactos) en cada hito: después de cada actor, al cerrar una iteración o la
ejecución, y antes de proponer una conversación nueva. Si el archivo local falta,
retoma desde la copia de Engram de este proyecto; si existe, el local manda. Sin Engram el trabajo
continúa y la brecha queda en los límites.

### Copia local en Engram (piloto optativo)

MCP sigue siendo la vía predeterminada. Solo si elegís el piloto para una ejecución concreta,
el script del checkout lee el archivo desde disco y devuelve un recibo verificado, sin pasar
el cuerpo por la entrada ni la salida de la herramienta del asistente. No guarda el prompt.

Antes de usarlo, confirmá un checkout y un ejecutable de confianza (`engram --version` debe
mostrar `engram 3.7.2`), un almacén local sano, privado, ya inicializado y compatible, y su
proyecto canónico. Solo puede haber un escritor para ese proyecto y tema (`mdd/run/<id>`):
no alternes con MCP ni con clientes anteriores. El piloto no se activa por disponibilidad
del script, no migra el almacén ni instala o inicia servicios.

Desde el espacio de trabajo de confianza que contiene `.mdd/runs`, asigná `MIRROR` a la ruta
absoluta del `scripts/run-mirror.mjs` del checkout, `RUN_ID` al ID conocido, `DATA_DIR` a la
ruta absoluta normalizada del almacén (sin barra final) y `PROJECT` al proyecto canónico.

```sh
node "$MIRROR" save "$RUN_ID" --data-dir "$DATA_DIR" --project "$PROJECT"
node "$MIRROR" inspect "$RUN_ID" --data-dir "$DATA_DIR" --project "$PROJECT"
```

| Resultado | Qué significa |
|---|---|
| `saved` / `unchanged` | Copia v1 verificada byte a byte; si ya era idéntica, no vuelve a escribir. |
| `local-exists` | El archivo local manda. `inspect` no consulta el almacén. |
| `inspected` | Si falta el archivo, informa ID de observación, formato, tamaño, SHA-256, estado y fecha (`updated`, que puede faltar), no `## Now` ni el registro. |
| `not verified; store may have changed` | La copia no se verificó y el almacén pudo cambiar. Contrastá el estado en el mismo almacén antes de guardar otra vez; no sobrescribas ni reintentes por MCP. |

Si pedís comparar porque la copia local está desactualizada, ejecutá:

```sh
node "$MIRROR" inspect "$RUN_ID" --data-dir "$DATA_DIR" --project "$PROJECT" --compare
```

`--compare` requiere el archivo local y agrega sus metadatos al recibo, sin escribir. Para
recuperar, revisá el punto donde se detuvo la ejecución con evidencia ya autorizada o con
una recuperación confirmada a un área temporal. Si no se conoce, declaralo antes de pedir
confirmación. Una vez confirmada la recuperación, asigná `OBS_ID` y `SHA256` a `observationId`
y `sha256` del respaldo inspeccionado, no al hash local:

```sh
node "$MIRROR" recover "$RUN_ID" --data-dir "$DATA_DIR" --project "$PROJECT" --confirm "$OBS_ID" "$SHA256"
```

`recover` verifica ambos valores contra la observación actual y solo crea un archivo que no
existe. Si el archivo local está desactualizado, ejecutá el comando desde un espacio temporal
vacío y de confianza donde hayas preparado `.mdd/runs`. Revisá allí el punto de parada y,
para elegir entre copias, ambas fechas y las últimas líneas del registro; indicá lo que no
se pudo verificar. Reemplazar el archivo real requiere otra confirmación y una acción
nativa aparte. Registrá la restauración efectiva y los artefactos faltantes; no se copian
artefactos.

La recuperación de respaldos históricos en texto plano sigue disponible: devuelve lo que
quedó almacenado, no reconstruye espacios perdidos. El formato v1 preserva los bytes UTF-8
exactos hasta 16 KiB; si el formato es desconocido o está dañado, el piloto rechaza la
operación. Los clientes que solo leen texto plano deben rechazar el formato enmarcado, no
restaurarlo ni sustituirlo por texto plano. Usá solo ejecuciones no sensibles aprobadas
para respaldo: el cuerpo puede ser visible en los argumentos del proceso local de Engram.
El rechazo de marcas privadas no es un detector de secretos ni debe eludirse.

## Auditoría de contexto

Desde el checkout podés auditar, en solo lectura, el historial de SQLite o los mensajes
reconstruidos por OpenCode. Para el segundo caso, prepará un archivo local `sesiones.txt`
con un ID por línea de sesiones raíz de `mdd-orchestrator`.

```sh
node scripts/context-audit.mjs --view all
node scripts/context-audit.mjs --view live --since 0 --sessions-file sesiones.txt
```

| Vista | Qué informa |
|---|---|
| `all` | Agregados JSON históricos de SQLite; un paso que terminó en llamadas pero no tiene partes de herramienta registradas indica cobertura incompleta, no cero actividad. |
| `live` | Consulta la API local con la CLI de OpenCode; informa conteos y tamaños de entradas y resultados de herramientas por categoría, y el pico de tokens por sesión. No reemplaza páginas faltantes con datos de SQLite. |

Los tamaños se expresan en unidades de código UTF-16, no bytes ni tokens. El pico es el máximo
de `input + cache.read + cache.write + output` en un paso con uso válido, no la suma de la sesión
ni la ocupación actual. Revisá la cobertura antes de comparar: `0` indica un informe completo,
`1` indica evidencia incompleta y `2` un error de selección o entrada en `live`. Si faltan
pasos medibles, un pico observado es solo un mínimo del pico real; sin pico válido se informa `null`.

### Comparación A/B de la misma tarea

El replay usa el mismo chequeo exitoso de 1000 casos y el mismo próximo paso en ambos lados.
Compara el resultado completo y la lectura completa del archivo simulado (A) con el estado,
conteo y referencia a evidencia más la lectura de `## Now` (B).

```sh
node <<'JS'
const log = 'pass check\n'.repeat(1000);
const receipt = 'exit 0; 1000 passed; evidence/check.log';
const now = '## Now\nNext: verify\n';
const run = now + '## Log\n' + 'passed step\n'.repeat(100);
console.log({ A: [log.length, run.length], B: [receipt.length, now.length] });
JS
```

Resultado esperado en UTF-16: **A `[11000, 1227]`**, **B `[39, 20]`**. Solo se cuentan los
dos textos que recibe el orquestador; quedan fuera las escrituras, la copia íntegra en Engram,
los prompts y los tokens del modelo. La referencia al log es ilustrativa: el replay no crea
archivos. El chequeo independiente y Verify no se eliminan. Es un replay sintético, no evidencia de
adopción ni de ahorro real de tokens.

Para una comparación futura con `live`, ejecutá la misma tarea con y sin la guía en sesiones
separadas y registrá las versiones, el modelo, la selección de sesiones y la cobertura.
Compará los picos por separado de los tamaños; un pico histórico no es por sí solo un
contrafactual. La guía no impone un límite en tiempo de ejecución.

### Medición del piloto de Engram

Dos pares en orden alternado (A→B y B→A), con el mismo modelo y ocho hitos por sesión,
produjeron **32 guardados exactos verificados y cuatro sesiones completas**. Ambas variantes
usaron el mismo transporte local a Engram 3.7.2 y la misma verificación. A expuso el archivo
sintético completo una sola vez por guardado, en el resultado de la herramienta; B expuso
solo el mismo recibo. El crecimiento es el pico del último turno menos el del primero.

| Métrica por sesión (media) | A | B |
|---|---:|---:|
| Pico de tokens de un paso | 47.120,5 | 24.879 |
| Crecimiento del pico en tokens | 22.334,5 | 2.148 |
| Entradas de herramientas (unidades UTF-16) | 1.112 | 1.112 |
| Resultados de herramientas (unidades UTF-16) | 93.202 | 2.358 |
| Llamadas de shell / pasos | 8 / 16 | 8 / 16 |
| Tiempo de pared (s) | 50,8 | 55,5 |

La comparación mide una exposición del archivo, no que el modelo lo vuelva a pegar, ni el
transporte MCP de producción. No estima costos, no demuestra una mejora de latencia ni
permite extrapolar el ahorro de contexto a otros usos.

## Cómo extender MDD

| Quiero… | Hacé esto |
|---|---|
| Cambiar cómo trabaja el orquestador | Editá `contracts/workflow.md`. |
| Cambiar lo que todos los actores deben cumplir | Editá `contracts/actor.md`. |
| Agregar un contrato nuevo | Crealo en `assets/opencode/contracts/`, sumalo a `MDD_CONTRACTS` en `src/project-assets.ts` e incluilo con `<!-- mdd:include contracts/<nombre>.md -->` en los agentes que lo necesiten. |
| Agregar un actor | Creá `assets/opencode/agents/mdd-<rol>.md` (con el include de `actor.md`), sumá el rol a `MODEL_ROLES` en `src/settings.ts` y al esquema `docs/mdd-config.schema.json`, y mencionalo en `workflow.md`. |
| Agregar una herramienta | Pensalo dos veces: una herramienta solo se justifica si garantiza algo que una guía no puede (como el aislamiento de los jueces). |

Después de cualquier cambio en `assets/`, ejecutá `npm run build` y `mdd-ai update` desde el
checkout, y reiniciá OpenCode.

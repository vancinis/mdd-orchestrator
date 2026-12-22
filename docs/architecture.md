# Arquitectura de MDD

MDD 0.2 es un conjunto de **agentes de OpenCode guiados por contratos en Markdown**, más un
plugin mínimo y un instalador. El orquestador lee los contratos y decide; ninguna herramienta
valida ni rechaza su trabajo. El plugin aplica el aislamiento de los jueces de Judgment Day y
asiste al orquestador con un aviso de contexto y un punto de control para la compactación.

## Componentes

La raíz de `src/` conserva las entradas públicas y los módulos que consulta el gestor en cada
paquete. `plugin/` reúne el aviso de contexto y el punto de control; `install/`, la instalación
y los lanzadores; `config/`, las preferencias; `integrations/`, las herramientas opcionales;
`versions/`, la selección y el cambio de versión; y `shared/`, las utilidades comunes.

| Componente | Dónde está | Qué hace |
|---|---|---|
| Contratos | `assets/opencode/contracts/` | Las guías: el flujo de trabajo (`workflow.md`), el formato del archivo de ejecución (`run-file.md`), las reglas comunes de los actores (`actor.md`) y el grafo compartido de tareas (`task-graph.md`) para Plan en medium y Tasks en high. |
| Agentes | `assets/opencode/agents/` | Un archivo por actor con su rol. Al instalarse, cada marcador `<!-- mdd:include contracts/… -->` se reemplaza por el texto del contrato, así que cada agente instalado se lee completo por sí solo. |
| Skills | `assets/opencode/skills/` | El orquestador resuelve las skills relevantes una vez por ejecución, anota sus rutas en el Scope y pasa a los actores el `SKILL.md` exacto. Las copias privadas de MDD son el último recurso. |
| Comandos | `assets/opencode/commands/` | `/ship` corre en la sesión actual de OpenCode y carga `mdd-ship`. Es el pedido explícito de publicar solo ese cambio, sin abrir una ejecución; la skill define el procedimiento. |
| Plugin de servidor | `src/opencode-plugin.ts`, `src/session-profile.ts` | Aplica los modelos globales y de sesión, agrega las preferencias (`mode`, `summary`), integra el aviso de contexto y el punto de control, y registra la única herramienta: `mdd_jd_inspect`, solo para los jueces. |
| Selector en la terminal | `src/opencode-tui.ts` | Registra `/mdd-profile` y la entrada de la paleta; consulta y cambia la selección mediante RPC al servidor. Se carga desde `plugins/mdd-profile/tui.ts`, separado de `plugins/mdd.ts`. |
| Instalador y CLI | `src/cli.ts`, `src/setup.ts`, `src/install/`, `src/config/` | `mdd-ai setup`, `update`, `link`, `doctor`, `config` y `profile` de la versión activa. |
| Gestor de versiones | `src/version-*.ts`, `src/versions/versions.ts` | `mdd-ai use` y `versions`, el asistente de versiones, el clon propio del origen, respaldos, caché y recuperación. Vive en `mdd/manager`, fuera del paquete instalado, y atiende `link`; `setup` y `update` abren primero el asistente y solo delegan en la versión activa si se conserva la actual; delega el resto sin cambios a la versión activa. Decisiones: [ADR 0001](adr/0001-git-tags-and-owned-clone.md), [0002](adr/0002-separate-version-manager.md), [0003](adr/0003-backup-and-replace-on-switch.md). |

```mermaid
flowchart LR
  U([Usuario]) --> O["mdd-orchestrator<br/>agente primario"]
  O -->|"lee"| C["Contratos<br/>(dentro de su prompt)"]
  O -->|"crea y actualiza"| R[(".mdd/runs/&lt;id&gt;.md")]
  O -->|"subagente"| A["Actores<br/>explore · risk · plan · propose<br/>spec · tasks · apply · verify"]
  A -->|"escriben su artefacto"| D[(".mdd/runs/&lt;id&gt;/NN-actor.md")]
  A -->|"reporte corto con Record"| O
  O -->|"Judgment Day"| J["Jueces A y B"]
  J -->|"mdd_jd_inspect<br/>única herramienta"| G[("Objetos Git<br/>comprometidos")]
  P["Plugin"] -.->|"modelos, preferencias,<br/>aviso de contexto y punto de control"| O
  P -.-> J
```

## Skills privadas

`work-unit-commits`, `skill-creator` y `skill-registry` están en `MDD_PACKAGED_ASSETS`, no en
`MDD_ASSETS`. Se leen desde `mdd/node_modules/my-driven-development/assets/opencode/skills/`,
relativo a la raíz de configuración de OpenCode. Ni la instalación ni el cambio de versión las
registran como archivos administrados del host. Una ruta explícita tiene prioridad; si no hay
una, el orden es proyecto, host y paquete. `skill-registry` usa un ayudante Node incluido para
actualizar `.atl/skill-registry.md` solo a pedido y conserva los índices ajenos salvo autorización
explícita. No requiere Gentle AI.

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
| Memoria Engram gestionada por MDD | Si Engram está instalado como MCP, el orquestador guarda en él una copia de cada ejecución y la usa para reanudar si falta el archivo local | Ningún agente instala ni arranca servicios; el archivo local sigue siendo la fuente de verdad. Solo el usuario, desde `mdd-ai config` → **Integraciones** y tras una revisión, puede registrar Context7, Engram o CodeGraph (ver [integraciones](installation.md#integraciones-opcionales)). |

## Qué se aplica por código y qué es guía

La asignación de modelos sigue siendo responsabilidad del plugin, no un motor de enrutamiento.
`models` configura los 13 roles actuales de MDD. Al cargar, `models.mdd-design` funciona como
alias obsoleto de `models.mdd-plan` solo si falta la clave actual. Se validan ambas claves si
están presentes. La lectura no escribe el archivo y el guardado conserva solo roles actuales.

La configuración global sigue definiendo los modelos de los agentes MDD (`models`) y los valores
por defecto para `explore` y `general` (`subagentModels`). El selector no reescribe esas
definiciones: el servidor guarda el nombre del perfil en el almacenamiento del plugin de OpenCode,
por ID de sesión principal. También guarda la referencia al último modelo aplicado para respetar
un cambio manual confirmado. No copia el perfil ni escribe en el proyecto o `mdd.config.json`.

Al elegir un perfil desde el inicio se crea la sesión con el modelo del orquestador. Para las
sesiones con selección propia, el servidor vuelve a leer los modelos al admitir una solicitud del
orquestador o antes de una llamada nueva de subagente. El hook `execute.before` comprueba el
llamador (`mdd-orchestrator`), el destino estructurado y que no haya modelo explícito ni
`sessionID` de reanudación. Los roles ausentes se resuelven uno por uno desde el perfil global;
las preferencias y la política de contexto siguen siendo globales. Ver
[perfil de sesión](installation.md#perfil-de-sesión).

| Regla | Cómo se aplica |
|---|---|
| Los jueces de Judgment Day solo leen objetos Git comprometidos | **Código.** El plugin les niega todos los permisos salvo `mdd_jd_inspect` y quita cualquier otra herramienta de su contexto. La herramienta rechaza cualquier otro agente. |
| Las herramientas opcionales (Context7, Engram, CodeGraph) | **Guía y configuración explícita.** Los contratos las tratan como opcionales con respaldo nativo, sin identidad de sesión inventada ni dependencia de `codegraph_status`; los agentes nunca las instalan ni inicializan. Un módulo de integraciones separado del gestor de versiones (no importa sus bloqueos) hace la instalación solo cuando el usuario la confirma. No amplían permisos. |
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

## Dos formas de coordinar

El instalador incorpora `coordinator-common.md`, `workflow.md` y `run-file.md` al orquestador
clásico, que se usa por defecto. Con `freeMode: true` en el perfil activo, el plugin reemplaza
ese texto por `free-coordinator.md` seguido de `coordinator-common.md`. Valida ambos archivos
y limita el conjunto a 32 KiB antes de agregar preferencias. Si falla, no vuelve al clásico.

Free elige cómo avanzar según la evidencia que falta, el riesgo y el costo de integrar el trabajo.
Ambos flujos comparten idioma, preferencias, skills, persistencia y recuperación. Para retomar,
el archivo local debe indicar el mismo flujo: `workflow: free` sin `level`, o `level` sin
`workflow` para el clásico. Cambiar el perfil no convierte la ejecución.
[La comparación](free-comparison.md) distingue lo que recibe el modelo de lo que decide.

## Flujo de una ejecución clásica

```mermaid
flowchart TD
  REQ["Pedido del usuario"] --> DEC{"¿Conviene una ejecución?"}
  DEC -- "No: pregunta o cambio chico" --> DIRECT["El orquestador lo resuelve directo"]
  DEC -- Sí --> LVL{"Nivel"}
  LVL -- low --> L["apply → checks"]
  LVL -- medium --> M["explore → plan → apply → verify"]
  LVL -- high --> H["explore → propose → spec → plan<br/>→ tasks → apply → verify"]
  L --> V{"¿Verificado?"}
  M --> V
  H --> V
  V -- Sí --> OK(["completed"])
  V -- "No, corrección automática autorizada" --> FIX["Hasta 2 rondas por causa compartida:<br/>apply con los bloqueantes → verify"]
  FIX --> V
  V -- "No, decide el usuario" --> CU(["closed-unverified<br/>con las brechas como límites"])
```

Verify distingue la gravedad de un hallazgo del cumplimiento del pedido. Una advertencia que
no incumple ningún requisito queda como límite. Para corregir un bloqueante o un requisito
incumplido, la primera ronda automática requiere un arreglo autorizado. La segunda exige un
avance comprobado: reemplazar un fallo por otro igual de grave o peor no alcanza. Si no hubo avance o
quedan brechas tras la segunda, el usuario decide. Una regresión relacionada hereda el historial;
un defecto independiente tiene su propio presupuesto. Si el vínculo es incierto, se busca
evidencia antes de conceder otro presupuesto. Un check puntual no reemplaza la verificación
del cambio combinado.

Incluso dentro de un archivo asignado, Apply frena antes de ampliar materialmente el alcance
o el riesgo. Si se puede cumplir el pedido original, lo termina y verifica sin ampliar el
alcance. Si la ampliación es necesaria, el orquestador explica sus consecuencias y pide una
aprobación específica: qué cambia, qué queda afuera y cómo se comprueba que terminó. El trabajo
opcional queda para un pedido posterior; una brecha requerida no se da por resuelta.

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
verificado. Para retomar, empezá por el encabezado y esa sección, no por el historial. Si la
ejecución es anterior y no tiene `## Now`, siguen sirviendo sus secciones y su registro, sin migrar
el archivo ni mover artefactos.
Los enlaces en `## Now` llevan a los límites de cada aprobación y al historial de corrección
por causa. Confirmar la reanudación no aprueba una ampliación pendiente ni reinicia las rondas.

En `medium` y `high`, si cambia la prioridad o un bloqueo obliga a cambiar el próximo paso,
agregá junto a `Next` una sola línea `Evidence target`: el escenario aprobado pendiente y la
prueba observable que ese paso permitiría ejecutar. Usala para elegir la tarea, no para justificar
una ya agendada. Si ninguna acción autorizada acerca esa prueba, dejá registrado el bloqueo,
quién puede resolverlo y qué evidencia falta. Los traspasos rutinarios no agregan esa línea.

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

## Auditoría de contexto

Desde el checkout, ejecutá `node scripts/context-audit.mjs --view all` para obtener agregados
JSON de la base de OpenCode. El script es de solo lectura y mide el volumen registrado en
unidades de código UTF-16, no bytes, tokens ni ocupación actual del contexto. No mide el ahorro
de tokens del aviso ni del punto de control.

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

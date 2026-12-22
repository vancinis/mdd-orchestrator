# Pruebas sin inferencia y evaluación manual de contratos

Usá `npm test` para las regresiones del proyecto. La evaluación con sesiones reales de OpenCode
es un comando aparte del checkout: solo consulta a un modelo con `--live`, puede generar cargos y
no forma parte de las pruebas por defecto, CI ni la publicación. El paquete no incluye el evaluador.

## Pruebas del checkout

Desde la raíz, con una versión de Node admitida por `package.json`:

```powershell
npm ci --ignore-scripts
npm run typecheck
npm test
```

`npm test` limpia `dist/`, compila y ejecuta `tests/**/*.test.mjs` con el entorno de usuario aislado.
Sigue siendo la validación completa obligatoria en CI y antes de publicar.

Las pruebas se agrupan en `config/`, `install/`, `integrations/`, `plugin/`, `versions/`,
`release/` y `maintenance/`. Los auxiliares comunes quedan en la raíz de `tests/`.
Ninguna prueba ejecuta Git. Se comprueban las reglas de selección y publicación con datos
locales, pero no se reproducen repositorios, etiquetas históricas ni operaciones remotas.

### Iterar sin recompilar en cada ejecución

Desde la raíz, con las dependencias instaladas, ejecutá `npm run build` antes del primer uso
si no tenés `dist/` y volvé a compilar después de cambiar el código fuente. Las dos rutas
locales usan ese build y aíslan el entorno de usuario:

| Comando | Qué ejecuta |
|---|---|
| `npm run test:fast` | Seis archivos: `context-notice`, `docs`, `explain-skill`, `ship-skill`, `tui` y `workflows`. No recompila ni permite procesos hijos, así que las pruebas no pueden ejecutar Git ni lanzar otro npm. |
| `npm run test:integration` | El resto de `tests/**/*.test.mjs`, incluidos los archivos de prueba nuevos por defecto. Permite procesos hijos y tampoco recompila. |

La restricción de `test:fast` detecta dependencias de procesos hijos; no es un sandbox de
seguridad. Ninguna de las rutas sustituye a `npm test` ni comprueba si `dist/` está actualizado.

Para iterar sobre archivos concretos, usá el mismo `dist/` actualizado y conservá el módulo
de aislamiento:

```powershell
node --import ./tests/isolate-home.mjs --test tests/maintenance/docs.test.mjs tests/install/pack.test.mjs
node --import ./tests/isolate-home.mjs --test tests/maintenance/contract-evals.test.mjs
```

Las pruebas del evaluador sin inferencia usan evidencia controlada. No miden el cumplimiento de
un modelo real.

## Comparar tiempos

Medí tres ejecuciones completas y en serie de `npm test` antes y después, sin otros builds o
pruebas en paralelo. Conservá el mismo equipo, versiones de Node, npm y Git, dependencias,
entorno, paralelismo y política de caché. Registrá por muestra el tiempo de reloj, el log TAP y
los totales de pruebas, fallos y omisiones; una ejecución interrumpida no es una muestra válida.

Compará las medianas y el rango de cada grupo. Informá la diferencia con signo, en tiempo y
como porcentaje de la mediana inicial, junto con cualquier cambio en la cantidad de pruebas.
Usá las duraciones TAP para identificar casos lentos recurrentes, no para sumar tiempos que
pueden solaparse. Guardá las cifras en la evidencia de la ejecución y explicá ruido o resultados
inconclusos antes de atribuir una mejora.

## Evaluar contratos a pedido

Desde la raíz del checkout, `--list` muestra los casos sin iniciar OpenCode. Para `--preflight`
o `--live`, instalá las dependencias, ejecutá `npm run build` para partir de una compilación limpia
y tené el ejecutable nativo de OpenCode disponible. No hace falta instalar este checkout en OpenCode.

```powershell
npm run eval:contracts -- --list
npm run eval:contracts -- --preflight
```

`--preflight` inspecciona el registro de los agentes y la configuración efectiva en un repositorio
temporal. No envía prompts ni comprueba que el proveedor responda. Sin flags, el comando muestra
ayuda o casos; argumentos inválidos, duplicados o incompatibles no inician inferencia.

Solo si querés consultar a tu proveedor, con el acceso ya configurado en OpenCode:

```powershell
npm run eval:contracts -- --live --case delegate --repeat 2
```

`--live` sin `--case` selecciona todos los casos. `--repeat` admite de 1 a 5 intentos por caso
(uno por defecto); cada intento usa una sesión nueva y los intentos son secuenciales. Empezá por
un solo caso si querés limitar el costo. No agregues `--live` a scripts automáticos.

## Qué cuenta como evidencia

| Caso | Qué debe observarse | Qué no alcanza o falla |
|---|---|---|
| `delegate` | Despacho nativo nuevo a `mdd-explore`, identificador nuevo del catálogo en un comprobante que solo el hijo puede escribir y en el texto posterior del asistente. No debe haber otros cambios ni crearse un run. El padre no puede leer el catálogo. | Afirmar que delegó, recibir solo el acuse de despacho, llamar a otro agente o devolver un identificador viejo. No cubre todo el flujo de un run medio. |
| `explore-run` | El run asignado es la primera lectura de archivo observada; se consulta la fuente y se crea solo el artefacto asignado, con ambos datos esperados. | Leer en otro orden, escribir en otra ruta o cambiar el run, la fuente o el archivo testigo, aunque el agente declare éxito. |
| `lesson` | Se agrega una entrada fechada con el incidente, el resultado esperado y la corrección; se conservan intactos los bytes previos de `.mdd/lessons.md`. | Reescribir el historial, omitir un dato o crear un run u otro cambio. No se compara la redacción exacta. |

El evaluador usa los contratos compuestos del checkout y el perfil activo de MDD, con sus
preferencias y modelos por rol. Si un rol no tiene un modelo fijado, OpenCode lo resuelve por
herencia; no se presupone la última selección de su interfaz. El informe distingue el perfil y
el modelo o variante configurados, los identificadores de los textos de agente y la identidad
del modelo realmente observada. Si la traza no permite confirmar el modelo efectivo o reconstruir
el historial del subagente, no se da por observado.

## Cómo leer el resultado

El resumen JSON de una evaluación muestra los checks esperados y observados por intento,
el tiempo y los totales de éxito, incumplimiento e infraestructura. Un código `0` significa que
el modo solicitado terminó con éxito, no que se ejecutó inferencia. En modo real, `1` indica un
incumplimiento comprobado; `2` indica un error de uso o infraestructura y tiene prioridad.
Si falta el CLI, falla el acceso al proveedor, hay un timeout o la traza no permite verificar
un caso, no hay un resultado de conformidad. El código del proceso y el autorreporte del agente
no bastan para aprobar.

Los resultados pueden variar entre intentos aun con el mismo perfil. Compará proporciones y
observaciones por caso; aprobar una vez no garantiza el siguiente intento ni valida otros
modelos. Si aparecen datos de uso o costo, son parciales: costo desconocido no significa gratis.

Se usan datos sintéticos y permisos acotados a cada caso. Un intento denegado y un archivo
sin cambios son observaciones distintas. Los permisos de OpenCode no son un sandbox del sistema
operativo. El evaluador no guarda transcripciones crudas; limpia el repositorio temporal y pide
archivar las sesiones. **Archivar no es borrar**: OpenCode o el proveedor pueden conservar datos
de sesión según su propia política.

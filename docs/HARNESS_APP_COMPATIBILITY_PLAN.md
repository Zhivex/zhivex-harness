# Evolución de Harness con compatibilidad para Zhivex App

Plan propuesto el 15 de diciembre de 2026. La referencia revisada es Harness 1.8.2 en `fd40e9e8` y App en `e9afe5f`. La [CI de App](https://github.com/Zhivex/zhivex-app/blob/e9afe5f/.github/workflows/ci.yml) produce el paquete desde `49b38f6bbc5e6ec73796da448b5c1a357ec437e5`. Usar ese productor para la línea base y registrar el SHA-256 del archivo real. Al comenzar, actualizar estas referencias si cambió la versión adoptada.

**Objetivo** — Desktop y Code deben poder seguir usando sus imports, abrir el estado existente, continuar tareas y compartir un coordinador durante toda la migración. Mantener un solo paquete público de Harness. Cada fase puede liberarse por separado y debe poder revertirse sin convertir datos.

## Invariantes

- Conservar los diez subpaths que exige [Desktop](https://github.com/Zhivex/zhivex-app/blob/e9afe5f/packages/desktop/scripts/build/harness-contract.ts), con JavaScript, declaraciones, nombres y comportamiento. Incluso las APIs experimentales consumidas quedan protegidas durante este plan.
  - `/engine`, `/protocol`, `/service`, `/models`
  - `/desktop/v1/state`, `/desktop/v1/providers`
  - `/application`, `/application/client`, `/application/protocol`, `/assistant/managed/setup`
- Preservar los demás exports, binarios y niveles de estabilidad. Comparar las firmas con la referencia anterior a cada cambio. Revisar toda diferencia antes de regenerar contratos.
- Mantener protocolo v1, negociación, capacidades previas, eventos, errores, revisiones, idempotencia y semántica de cancelación. Toda extensión será opcional y negociada. El cliente anterior debe seguir funcionando con el servidor nuevo y viceversa.
- Mantener esquemas persistidos, rutas, identificadores, scopes, vínculos de proveedor, credenciales y decisiones pendientes según [la guía de continuidad](APPLICATION_MIGRATION.md). No cambiar identidad de Electron ni Keychain. Si una fase requiere conversión de datos, separarla de este plan y diseñar primero su reversión.
- Usar perfiles desechables, credenciales simuladas y repositorios temporales. Un solo propietario por perfil. Para comparar implementaciones usar copias independientes y evitar repetir efectos externos.

## Fase 0 · Fijar la referencia y automatizar la comparación

**Implementada y verificada localmente el 15 de diciembre de 2026.** La ejecución usó App `e9afe5f`, el productor `49b38f6b` y el candidato `ae02849f`. Ambos paquetes declararon 1.8.2. Las pruebas se ejecutaron en macOS arm64 con Bun 1.4.3, Node 22.21.0 y Electron 44.9.3. Este resultado cubre los artefactos indicados. Hay que repetirlo con cada candidato y confirmar los trabajos remotos antes de la adopción.

| Evidencia de fase 0 | Referencia | Candidato |
| --- | --- | --- |
| SHA-256 del tarball | `4cf7d7a677d8e2a38521002f8c2f6207b3f41d06914e96f8ba3da15433e28de6` | `e38340d922025746bd2882a945b604ca51d28cb0293cf987e914ad9ef7ad5993` |
| Desktop | 279 pasaron, 1 omitida por plataforma | 279 pasaron, 1 omitida por plataforma |
| Electron empaquetado | 14 comprobaciones y arranque con SQLite integrado | 14 comprobaciones y arranque con SQLite integrado |

Desde Harness, ejecutar `bun run scripts/check-app-compatibility.ts "$REFERENCE_CHECKOUT"` y el recorrido de estado de la fase 6. Desde App, ejecutar `bun run compatibility "$BASELINE_TGZ" "$CANDIDATE_TGZ"`. El reporte `results/compatibility.json` contiene hashes y tiempos por etapa. App CI recibe un SHA completo por `harness_candidate` y conserva artefactos y reportes. El candidato por defecto se fija en el workflow de App. Actualizar ambas referencias de CI al adoptar una versión, conservando un candidato distinto para la comparación.

**PR 0A en App.** Ampliar la CI existente con una ejecución de candidato en paralelo a la referencia fija. Usar commits revisados e inmutables. Transferir únicamente el tarball y su checksum al consumidor. Mantener el control de versión exacta de `prepare:harness`. Si cambia la versión, ajustar únicamente `packages/desktop/package.json → harness.version` en la copia de prueba. No modificar el código consumidor para que pase.

**PR 0B en Harness.** Capturar las firmas y los esquemas actuales, comprobar imports reales y compilar un consumidor TypeScript contra el paquete instalado fuera del monorepo. Crear fixtures reproducibles con una conversación, tarea de Code, checkpoint, aprobación pendiente y operación completada con clave idempotente. Registrar resultados y tiempos de referencia. Actualizar [arquitectura](ARCHITECTURE.md) y [API](ENGINE_API.md) con Application, Assistant, distribución de CLI y separación de Electron.

| Prueba | Combinaciones obligatorias | Qué debe demostrar |
| --- | --- | --- |
| Desktop empaquetado | App actual con referencia y con candidato | Compila, inicia y usa los diez contratos |
| Coordinador compartido | Cliente anterior y servidor nuevo, luego al revés | Negociación, conexión, estado, cierre del cliente sin detener al dueño |
| Continuidad | Referencia → candidato → referencia, cerrando cada dueño | Leer cambios nuevos, reanudar, conservar IDs y evitar duplicar efectos |
| Recuperación | Interrumpir antes y después de confirmar una operación | Al reiniciar hay una decisión coherente y un solo efecto |
| Distribución | Tarball limpio, CLI instalada y Electron empaquetado | Sin imports al código fuente ni dependencias privadas sin resolver |

**Salida.** La referencia pasa la matriz. Una copia de prueba con un export obligatorio ausente y otra con firma incompatible fallan por el motivo esperado. Conservar los artefactos y resultados. Si falla la infraestructura, mantener la CI actual y corregir el comparador antes de migrar.

## Fase 1 · Mantener disponible el coordinador

**Implementada y validada localmente el 15 de diciembre de 2026.** Se comparó el paquete de referencia de fase 0 con el candidato local 1.8.2 sobre `ae02849f`, SHA-256 `bc496b5edc588cd45f82606259d393ee57a524dacad16b350dc0d023e48da466`. En una medición con el proveedor simulado detenido cuatro segundos, se obtuvieron los siguientes tiempos de respuesta. Son resultados locales de una ejecución, sin garantía de latencia.

| Método | Referencia | Candidato |
| --- | --- | --- |
| `hello` | Timeout a los 3001,41 ms | 2,01 ms |
| `state` | Timeout a los 3001,38 ms | 1,07 ms |
| Segunda escritura sobre el mismo perfil | 4004,74 ms | 4002,10 ms |

**1A.** La prueba en `tests/application-coordinator.test.ts` bloquea la validación del proveedor por cuatro segundos. Dos clientes leen el mismo estado antes de que termine, con el plazo original de tres segundos. Tras la validación deben persistirse ambas escrituras una sola vez y en orden.

**1B.** La autenticación, el límite del cuerpo, la validación del protocolo y el cierre preceden al despacho. `hello` y `state` se atienden fuera de la cola, al igual que la lectura cancelable de agenda. Assistant y Code conservan por separado la última proyección confirmada durante sus transiciones. El área en transición informa `ready: false` y omite la ruta del host. Al finalizar, incluso por error, las lecturas vuelven a reflejar el estado efectivo. La misma protección cubre las escrituras asíncronas de OAuth.

**1C.** Se conserva una cola para mutaciones y consultas que requieren un host estable. La espera medida corresponde a escrituras sobre el mismo perfil. Solo hay un proyecto Code activo por coordinador y no se demostró contención entre proyectos independientes. Revisar la separación por recurso si cambia ese modelo.

**Verificación.** Pasaron la matriz de fase 0, Desktop empaquetado con ambos artefactos y los escenarios de carrera Node/Electron, recuperación, cambio de perfil, error de validación, fallo al guardar un proyecto y cierre concurrente. Desktop mantiene el pin de producción. Para revertir, reinstalar el tarball de referencia con el coordinador detenido. No hubo cambios de esquema.

## Fase 2 · Unificar capacidades de proveedores

1. Documentar con pruebas las decisiones actuales por proveedor, modelo, modalidad de API y opciones de razonamiento. Incluir Qwen Chat y Responses, modelos inyectados y proveedores desconocidos.
2. Crear un resolvedor puro en `providers/` que describa límites de salida, elección de herramientas y capacidades de streaming. Mover la normalización específica al adaptador y conservar los fragmentos opacos al reanudar. El runtime mantiene la decisión de autorizar y reservar presupuesto.
3. Migrar en PR separados la composición y streaming, luego presupuestos y contabilidad, finalmente reparación. Comparar decisiones antiguas y nuevas sobre los mismos inputs simulados. Mantener restricciones más estrictas de cada política, incluida la reserva compartida.

**Salida.** Igualdad de decisiones, uso registrado, mensajes persistidos y herramientas disponibles. Un proveedor nuevo de prueba se integra sin condicionales en el bucle de ejecución. Ante diferencias, revertir solo el grupo migrado. No ejecutar dos veces una llamada real para comparar.

### Verificación local de fase 2 (2026-12-15)

Se centralizaron las decisiones por solicitud en `providers/request-capabilities.ts` y el tratamiento del historial y streaming en `providers/run-adapter.ts`. Se mantuvieron el informe público, la identidad persistida de Meta y los controles de autorización y presupuesto en el runtime. La matriz de caracterización se ejecutó antes y después del cambio con nueve proveedores y nueve combinaciones de opciones. Se probó además una ejecución con un proveedor inyectado sin otorgarle confianza para tareas con presupuesto.

El candidato local 1.8.2 con SHA-256 `b5110ec7d353c54a41fbaeea5b67cac0b77f438d40b6a84272cb3599372206dd` pasó la matriz de compatibilidad frente al paquete de Desktop y frente al candidato de fase 1. El informe local de la app en `results/phase2-2026-12-15/report.json` identifica los tres paquetes por hash.

- Harness pasó 789 pruebas en 90 archivos y los controles estáticos. Code pasó ocho pruebas y ambos órdenes de instalación.
- Desktop pasó 279 pruebas por paquete con una omisión por plataforma. Cada ejecutable superó 14 comprobaciones y las pruebas de recuperación tras interrupción, restauración del ASAR y rechazo de paquetes sin firmar.
- El candidato pasó además los cinco escenarios de Desktop de las fases uno a cuatro, incluidos concurrencia y recuperación. Se usaron proveedores simulados y copias aisladas en macOS arm64.

## Fase 3 · Dividir los módulos críticos dentro de core

Una extracción por PR, conservando las fachadas, el orden de efectos y las identidades compartidas de errores y símbolos. Escribir primero pruebas sobre la interfaz existente.

| Orden | Módulo | Separación y evidencia |
| --- | --- | --- |
| 3A | Execution | Configuración, ciclo de vida OCI, procesos y recursos. Verificar cancelación, límites y limpieza con OCI real en un runner habilitado |
| 3B | Workspace | Resolución de rutas, lecturas, ediciones, locks y cambios. Probar concurrencia, enlaces simbólicos, diffs y restauración |
| 3C | Sessions y backups | Consultas, transacciones, retención y recuperación. Reabrir SQLite en ambos sentidos y probar interrupciones |
| 3D | Runtime | Separar preparación, ciclo de eventos, aprobaciones y finalización. Comparar orden de eventos, recibos, cancelación y costos |
| 3E | CLI y setup | Separar entrada, presentación, perfiles, credenciales y arranque. Probar consola, inicio sin Keychain y restauración |

**Salida.** Pasan la matriz y las pruebas del área. Comparar benchmark de workspace y arranque con la línea base en el mismo runner. Investigar regresiones reproducibles antes de avanzar. Revertir por fachada, sin tocar almacenamiento ni clientes.

### Verificación local de fase 3 (2026-12-15)

Se dividieron las cinco áreas en el árbol de trabajo de Harness. El [mapa de responsabilidades](ARCHITECTURE.md#core-facades) identifica las fachadas y sus colaboradores. Se mantuvieron los métodos de la clase `Workspace` y se extrajeron funciones internas con dependencias explícitas. La alternativa con herencia alteraba la firma estable. Se comprobó la igualdad de declaraciones sin regenerar los contratos.

El candidato 1.8.2 con SHA-256 `7419204a1c3b8fa400ef10100222bfa45db682cda5e8cd7075b31ddeba1dfecc` pasó las matrices frente a la referencia de Desktop y al candidato de fase 2. El informe quedó en `results/phase3-2026-12-15/report.json` de la app.

- Las 199 pruebas de caracterización pasaron antes y después. La suite completa de Harness pasó 2.547 pruebas en 326 archivos. Docker 29.9.2 pasó la prueba OCI obligatoria, con cancelación y limpieza. Code pasó ocho pruebas y los dos órdenes de instalación.
- Desktop pasó 279 pruebas con cada paquete y omitió una por plataforma. Cada ejecutable pasó 14 comprobaciones y la recuperación tras una actualización interrumpida. Los siete escenarios adicionales del candidato incluyeron el arranque concurrente y una lectura bloqueada del almacén de credenciales con recuperación explícita y cero escrituras.
- La actualización y vuelta a la referencia conservaron sesiones, aprobaciones e identidad de ejecución. Las pruebas usaron perfiles temporales y proveedores simulados en macOS arm64. La certificación de firma de producción queda fuera de esta ejecución.

Medianas en milisegundos de 13 pares alternados en el mismo equipo con Bun 1.4.3. El arranque usa procesos nuevos. Cada medición de workspace resume tres repeticiones de 1.000 archivos. Los datos completos están en `paired.json` junto al informe.

| Operación | Fase 2 | Fase 3 |
| --- | ---: | ---: |
| Importar core | 151,84 | 151,07 |
| CLI `--version` | 10,91 | 11,04 |
| Listar todas las páginas con digest | 18,76 | 18,84 |
| Tres búsquedas independientes | 42,28 | 42,25 |
| Búsqueda múltiple | 18,48 | 18,73 |

## Fase 4 · Separar Application, Code y Assistant por responsabilidad

- **4A.** Extraer contratos de servicios y mover la composición al host. El coordinador debe depender de interfaces pequeñas para perfiles, proyectos y tareas. Hoy arranca directamente `startManagedAssistant` y obtiene Code del manager.
- **4B.** Encapsular proyectos, worktrees, Git y PR en Code. Encapsular correo, agenda, notas y automatizaciones personales en Assistant. Application conserva coordinación, proyecciones, autorización compartida y ciclo de vida. Inyectar capacidades cruzadas por interfaces explícitas.
- **4C.** Mantener las fachadas de `engine/` y los diez imports de App. Añadir pruebas transitivas en `scripts/check-architecture.ts` para impedir que el motor cargue productos, que un producto importe la implementación del otro o que el renderer cargue Node. Verificar que se puede crear un agente independiente desde `/engine`.

**Salida.** Ejecutar Code y Assistant por separado y juntos, cambiar de proyecto, aprobar una tarea, consultar agenda y reiniciar con el mismo perfil. Mantener los adaptadores anteriores hasta comprobar paridad y revertir el cableado del host si falla.

### Verificación local de fase 4 (2026-12-15)

El [host de Application](ARCHITECTURE.md#application-services) compone los servicios de perfil, proyectos y tareas. El coordinador conserva la exclusión de operaciones, las proyecciones, la autenticación y el cierre. Code recibe una función para resolver conexiones por ID. Assistant puede arrancar solo, sin crear el registro de proyectos. La fachada instalada de setup conserva el gestor combinado y su propiedad `codeProjects`.

Se verificaron los límites transitivos con `bun run architecture:check ../zhivex-app` y pruebas negativas de dependencias indirectas. Se ejecutó un agente sin herramientas de Code desde `/engine` en ambos órdenes de instalación. Las pruebas de convivencia verificaron la consulta de agenda durante cambios de proyecto y la recuperación de las identidades de ambos productos tras reiniciar.

El candidato 1.8.2 con SHA-256 `f6fcb04ce95d4fd5dc44b2aed36778496ea71eca39a5ad901c606eb41aa93f69` pasó las matrices frente a Desktop y a la fase 3, incluidos los diez imports, el consumidor TypeScript, la aprobación interrumpida y la vuelta a la versión anterior.

- Harness pasó 2.550 pruebas en 327 archivos, Code pasó ocho y los controles estáticos quedaron en verde.
- Cada paquete pasó 279 pruebas de Desktop, con una omisión por plataforma, y 14 comprobaciones de Electron empaquetado. Se verificaron además restauración del ASAR, recuperación tras interrupción y rechazo de paquetes sin firma.
- Pasaron diez escenarios adicionales del candidato. Los tres de Today y calendario se repitieron con la referencia después de actualizar la navegación de prueba al menú de herramientas y la revisión automática. Los dos recorridos de escritura verificaron cero efectos antes de aprobar y un único efecto posterior con HTTP simulado.

Informe local de App en `results/phase4-2026-12-15/report.json`. Se usaron copias aisladas en macOS arm64 con modelos y credenciales de prueba. No se certificaron cuentas externas ni firmas de producción.

## Fase 5 · Ordenar la API y extraer paquetes internos

**5A.** Inventariar los exports de `package.json` frente a `contracts/engine-api.json`, `public-api.json` y las firmas estables. Registrar por símbolo su dueño, entorno, estabilidad vigente y consumidores. Documentar puntos de entrada recomendados sin retirar ni degradar los anteriores. Conservar adaptadores de compatibilidad durante toda la serie.

**5B.** Probar primero un paquete privado de contratos puros. Hoy `scripts/check-workspaces.ts` exige exactamente core y CLI, y el build fija la raíz en `packages/core/src`. Adaptar en el mismo PR manifiestos, lockfile, lista explícita de workspaces, recorrido de arquitectura, TypeScript, build, declaraciones y empaquetado. Probar que el tarball contiene todo lo necesario sin resolver `workspace:` ni rutas locales fuera del paquete.

**5C.** Si el piloto pasa, extraer de a uno Kernel, Providers, Execution, Application, Code y Assistant según sus dependencias. Mantener el runtime en core y el nombre público `@zhivex-ai/harness`. Si una extracción añade ciclos o rompe distribución, conservar el módulo interno de fase 4 y revertir únicamente esa extracción.

**Salida.** Instalación limpia fuera del repositorio, binarios y tipos funcionales, límites verificados en todos los workspaces y matriz completa contra App. Publicar el mapa final de dependencias y decisiones en un ADR.

### Verificación local de fase 5 (2026-12-15)

El [inventario](../contracts/api-inventory.json) cubre las 60 rutas públicas y 1.362 combinaciones de ruta y símbolo. Conserva las 121 firmas estables de la raíz. Los 33 nombres exclusivos de CLI sin nivel contractual siguen sin clasificación. El [ADR 0003](adr/0003-private-workspaces.md) registra las siete extracciones privadas y los adaptadores que quedan en core para evitar ciclos.

El piloto de contratos pasó la instalación limpia, el consumo TypeScript y la matriz de compatibilidad. El candidato final 1.8.2 con SHA-256 `2ef7470c8106cb61a4216f305d4762d81f6a5adc07cc4d14c52340565d0167c2` pasó la comparación con el productor fijado por Desktop y con el candidato de fase 4. La actualización de estado fue compatible. Se verificaron los tres binarios, las declaraciones y exports de cada ruta y los dos órdenes de instalación de Code.

- Harness pasó 2.551 pruebas en 327 archivos y Code pasó ocho.
- Desktop pasó 279 pruebas por artefacto, con una omisión por plataforma en cada ejecución. Los dos paquetes pasaron 14 controles de Electron, la recuperación de una interrupción, la restauración de ASAR y el rechazo de un paquete sin firma.
- Pasaron diez escenarios adicionales del candidato y los tres recorridos de Today y calendario de la referencia.

Informe local de App en `results/phase5-2026-12-15/report.json`. Se usaron copias aisladas en macOS arm64 con credenciales y servicios simulados. La firma de distribución y las cuentas externas quedan fuera de esta prueba. Se mantiene el pin de Desktop.

## Fase 6 · Adoptar cada candidato y ensayar la vuelta atrás

Repetir este procedimiento para cada versión que se decida adoptar. La corrección del coordinador puede salir tras la fase 1. Evitar acumular las extracciones en una sola actualización.

1. Ejecutar las comprobaciones siguientes en entornos limpios con los prerrequisitos de CI. Agregar las pruebas específicas de la fase y las combinaciones de fase 0. Los comandos actuales por sí solos no cubren toda la matriz propuesta.
2. Guardar commits de ambos repositorios, versiones, tarballs, SHA-256, versión de Bun, resultados y evidencia de recuperación. Verificar que el paquete evaluado sea el que se incorpora a Desktop.
3. Solo con la matriz en verde, actualizar en un PR de App la referencia de productor en `.github/workflows/ci.yml` y la versión exacta del manifiesto si cambió. Repetir CI y validar el digest. Si se reconstruye con otro hash, validar esos bytes antes de promoverlos.
4. Ante un fallo, detener la promoción. Si ya se adoptó, cerrar al propietario, restaurar la pareja anterior de App y Harness con su artefacto verificado y reabrir el perfil. Confirmar sesiones, decisiones y efectos antes de reactivar automatizaciones. Si el estado no abre, preservar la copia actual y seguir la [recuperación offline](APPLICATION_MIGRATION.md) sobre una copia. Nunca sobrescribir automáticamente el perfil activo.

### Comandos de referencia

Desde Harness, en un directorio de CI limpio con los prerrequisitos del workflow de release de Code. Definir `BASELINE_TGZ` con la ruta absoluta al tarball de referencia verificado.

```sh
bun run check:static
bun run test
mkdir -p artifacts
bun pm pack --ignore-scripts --quiet --filename artifacts/harness.tgz
(cd artifacts && shasum -a 256 harness.tgz > harness.sha256)
ARTIFACT="$PWD/artifacts/harness.tgz"
bun run smoke:artifact -- "$ARTIFACT"
bun run smoke:state-upgrade "$BASELINE_TGZ" "$ARTIFACT" compatible
bun run packages/cli/scripts/link-local-engine.ts --replace
bun run build:code
bun run typecheck:code
bun run test:code
HARNESS_CODE_HARNESS_ARTIFACT="$ARTIFACT" bun run smoke:engine-code
```

En el consumidor aislado de App, después de transferir ambos archivos e instalar los prerrequisitos de su CI en macOS arm64.

```sh
(cd artifacts && shasum -a 256 -c harness.sha256)
bun run prepare:harness "$PWD/artifacts/harness.tgz"
bun run audit
bun run boundary:check
bun run typecheck
bun run test
bun run package
bun run smoke:packaged
bun run packages/desktop/scripts/smoke/smoke-backup.ts --recovery
bun run packages/desktop/scripts/smoke/smoke-bundled-core.mjs
bun run packages/desktop/scripts/smoke/smoke-application-swap.ts
```

**Criterio final** — El código consumidor de Desktop permanece intacto, las versiones mixtas interoperan, la instalación funciona fuera del monorepo y el ensayo de regreso conserva el trabajo realizado con el candidato.

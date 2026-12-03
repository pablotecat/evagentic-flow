# Inventario de métricas de la telemetría local · Flujo en Proyecto

Implementa [#58](https://github.com/pablotecat/evagentic-flow/issues/58) de la serie de
telemetría local: contrastar, para cada métrica observable de una ejecución de ejemplo,
su fuente, su ámbito, si coincide con el lector independiente, si sólo se representa
fielmente en la webapp, o si la captura no permite medirla. **No decide qué métricas
conservar**: esa decisión es del operador, con la lista permitida y el alcance aprobados
en [#52](https://github.com/pablotecat/evagentic-flow/issues/52).

Todo el inventario se cierra conforme al código de esta entrega
(`scripts/inspect.mjs`, `webapp/evidence.mjs`, `webapp/server.mjs`,
`webapp/phoenix.mjs` y las vistas de `webapp/client/src/components/`): lo que no
producen esas piezas no aparece aquí como disponible. Los contratos de fondo están en
[captura v1](capture-v1.md) y los ADR
[0008](adr/0008-lector-independiente-y-semantica-de-evidencia.md),
[0013](adr/0013-coste-y-tokens-por-modelo.md),
[0014](adr/0014-exportacion-manual-a-phoenix-local.md),
[0015](adr/0015-reenvio-y-reinicio-de-phoenix.md) y
[0016](adr/0016-explorar-acciones-esperas-y-fallos.md).

## Las tres capas contrastadas

| Capa | Qué es | Fuente de verdad |
| --- | --- | --- |
| Lector | `node scripts/inspect.mjs <captura> <sesión> --tree / --tools / --metrics / --coverage`: diagnósticos JSONL con `value`, `status`(`observed`/`estimated`/`unknown`), `source`, `scope`, `evidence` y `horizons` | contrato de captura v1, sin runtime ni red |
| Webapp | `GET /api/executions/{id}/trace` (calculado sobre los mismos diagnósticos del lector, sin reproyección propia) y la pestaña `Traza` con sus cuatro subpestañas | lector + agregado por modelo (ADR 0013) |
| Phoenix | proyección manual y acreditada de `webapp/phoenix.mjs` en spans OTLP; lista cerrada de nombres y atributos verificada de forma independiente en `test/support/phoenix-receiver.mjs` | sólo lo listado en la sección de proyección |

Ámbito por consulta: `--metrics` selecciona la raíz y sus descendientes conocidos
(el mismo árbol que `--tree`); `--tools` selecciona **sólo la sesión consultada**. La
pestaña `Herramientas e intentos` de la webapp usa `--tools` (sesión seleccionada),
mientras que la exportación a Phoenix usa los intentos del árbol completo desde
`--metrics`: el mismo hecho tiene **denominadores distintos según la vista**, y la
pestaña y la exportación no son agregados intercambiables.

## Recorrido desde el navegador y recuentos separados

El recorrido de #58 (ejecución → su evidencia → su traza en Phoenix) vive en la prueba
opt-in `test/phoenix-real.test.mjs`, omitida por defecto y coordinada por el
orquestador contra la instancia dedicada de Phoenix 22.1.0 en `127.0.0.1`:

```sh
npm ci --offline && npm run build
EVAGENTIC_PHOENIX_REAL_URL=http://127.0.0.1:6006 \
  node --test --test-concurrency=1 test/phoenix-real.test.mjs
```

La primera prueba ejecuta el encargo sintético desde el navegador y, **antes de enviar
o abrir Phoenix**, recorre en la misma ejecución la pestaña `Traza` → `Métricas`:
comprueba que la tabla visible de pasos de modelo (`table[data-metrics-steps]`) tenga
exactamente tantas filas como `diagnostic.model-step` del lector independiente
(`--metrics` de la sesión raíz) y que los rótulos de «estimación de OpenCode» y
«tokens normalizados» estén visibles. Después envía a Phoenix y contrasta los spans
`model-step` recibidos (recuento, modelo, tokens, coste, primer fragmento) contra el
mismo lector, y abre la traza exacta en otra pestaña.

Para **repetir los recuentos por separado** sobre la misma ejecución cerrada:

1. Lector: `node scripts/inspect.mjs <capturas> <sesión-raíz> --metrics > m.jsonl`
   y contar las líneas con `"type":"diagnostic.model-step"`. Con los extremos
   `startedAt`/`endedAt` válidos de cada fila se obtiene el subconjunto que se
   proyecta como span.
2. Webapp: abrir el detalle de la ejecución, `Traza` → `Métricas`, y contar las filas
   de `table[data-metrics-steps]` (debe igualar el paso 1); el desglose por modelo está
   en `table[data-metrics-models]`.
3. Phoenix: consultar el proyecto `Flujo en Proyecto` por GraphQL (`projects … trace
   … spans { edges { node { name attributes } } }`) y contar los spans con
   `name = "model-step"`. Ese recuento iguala al subconjunto con intervalo válido del
   paso 1, no al total de filas del lector: los pasos sin intervalo válido o sin
   `messageID` quedan como contadores de omisión, no como spans.

Los recuentos de intentos de herramienta y esperas siguen el mismo patrón (lector →
pestaña `Herramientas e intentos` por sesión → spans `tool-attempt`/`wait` del árbol).

## Inventario por métrica

Leyenda de la columna «paridad»: **lect.** emitida por el lector independiente;
**webapp** representada en la webapp (API/UI); **sólo webapp** calculada o
representada únicamente en la webapp; **fénix** exportada a Phoenix; **no med.**
la captura no permite medirla.

### Modelo y proveedor

| Métrica | Fuente y unidad | Ámbito / denominador | Paridad | Límites |
| --- | --- | --- | --- | --- |
| Modelo por paso (`providerID/id`) | `session.step.started` (`measurement.model`) | paso (proyecto+sesión+mensaje) | lect., webapp, fénix (`llm.model_name`, `evagentic.provider`) con listas cerradas | referencia declarada por el runtime, no atestación del modelo servido ni de sus variantes/opciones; fuera de la lista cerrada de etiquetas, Phoenix no recibe la etiqueta |
| Modelo desconocido | despacho sin medición o modelos de despacho contradictorios (`multiple-dispatch-models`, `dispatch-measurement-not-observed`) | grupo aparte al final del agregado | lect., webapp | nunca se mezcla con los modelos conocidos; en `POST /api/executions/{id}/phoenix/export`, la guarda de elegibilidad (`phoenixEligibility`) rechaza la ejecución entera con HTTP `422` (`execution-not-synthetic`) y **no se envía ni recibe ningún span** en Phoenix; sólo una proyección directa con `projectPhoenixTrace` sin esa guarda emitiría el span `model-step` (con intervalo válido) sin etiquetas de modelo ni proveedor |
| Despachos por paso | cada `session.step.started` observado | paso | lect., webapp | sin consumo ni coste atribuido por proximidad; en Phoenix no se proyectan como spans propios |

### Tokens

| Métrica | Fuente y unidad | Ámbito / denominador | Paridad | Límites |
| --- | --- | --- | --- | --- |
| Tokens por paso: entrada, salida, razonamiento, caché lectura/escritura | primer resultado observado del paso (`session.step.ended`/`.failed`), tal como informa el runtime | paso | lect., webapp (tabla por paso y sumas por modelo) | sólo el primer resultado; resultados múltiples ⇒ paso `ambiguous` y consumo sin colapsar; base `runtime-normalized-unverified`, `providerReported: null`: **no** es medición del proveedor, incluso si informa cero |
| Tokens exportados a Phoenix | `llm.token_count.prompt` (entrada) y `llm.token_count.completion` (salida), enteros | span `model-step` | fénix, exacta por span con el lector | **no se exportan** razonamiento ni caché; no se envía `llm.token_count.total` (categorías potencialmente solapadas, total no definido); ausencia ⇒ atributo omitido, no cero |
| Suma por modelo | agregado de la webapp (ADR 0013) sobre las filas del paso | grupo `providerID/id` (+ desconocido) | sólo webapp | sólo pasos con tokens observados de ese modelo; cobertura separada de tokens y coste (`contributingSteps`, `unknownSteps`, `ambiguousSteps`, `failedWithConsumption`); una categoría sin observaciones de `metrics.models[].tokens` es `null`, nunca cero (también en el tipo del contrato) |
| Reintentos de modelo | `session.retry.scheduled` (número, `at`, error; `scheduledDelayMs` declarado) | paso | lect., webapp | consumo y espera real por intento desconocidos (`actualWaitMs: null`); no se reparte el consumo del desenlace entre intentos; los reintentos HTTP internos no observados no se inventan |
| Acumulado de sesión | `session.usage.updated` (snapshot acumulado del runtime) | sesión | lect., webapp (medición adicional) | **nunca** se suma a los pasos ni se exporta; puede contener uso auxiliar (título/generación transitoria) no descomponible; un snapshot no es consumo nuevo |
| Compactación | `session.compaction.ended`/`.failed` | sesión | lect., webapp (medición adicional) | no se mezcla con pasos ni pasos de modelo, ni se exporta |

### Coste estimado en USD

| Métrica | Fuente y unidad | Ámbito / denominador | Paridad | Límites |
| --- | --- | --- | --- | --- |
| Coste por paso | estimación del runtime (`costUSD`, `status: estimated`) | paso | lect., webapp, fénix (`evagentic.opencode_cost_estimate_usd`) | base `runtime-estimate-not-invoice`: no factura ni medición verificada del proveedor (rotulado «estimación de OpenCode»); coste cero no demuestra gratuidad; sin tarifa configurada el coste queda ausente aunque los tokens se sumen |
| Coste por modelo | agregado de la webapp (ADR 0013, sólo pasos con coste observado de ese modelo) | grupo por modelo | sólo webapp | **denominador independiente** del de tokens (`costUSD.contributingSteps`/`unknownSteps` frente a `tokens.contributingSteps`/`unknownSteps`): un paso con tokens observados y sin tarifa (coste ausente) suma en tokens pero queda en `costUSD.unknownSteps` (ausente, no cero); pasos ambiguos excluidos de ambos y contados aparte; la presentación con formato compartido (#59) omite el ruido binario de la suma y nunca redondea a cero un positivo menor que 0,0000005 USD, mientras el contrato de la respuesta conserva la suma bruta |
| Coste propio de Phoenix | Phoenix puede derivar resúmenes de coste en su modelo/vistas | trazas en Phoenix | derivación del visor | la exportación **no envía** `llm.cost.*`; cualquier cifra de coste mostrada por Phoenix es cálculo suyo y no se declara equivalente a la estimación de OpenCode |

### Duraciones e intervalos

| Métrica | Fuente y unidad | Ámbito / denominador | Paridad | Límites |
| --- | --- | --- | --- | --- |
| Duración de paso (`elapsedMs`) | primer despacho comparable → desenlace, `sourceTime` | paso | lect., webapp | incluye esperas de reintento; sin primer despacho comparable ⇒ `dispatch-order-not-established` o `dispatch-measurement-not-observed`; orden no acreditado ⇒ `step-duration-order-not-established` |
| Cuerpo del proveedor (`providerBodyMs`) | inicio observado del despacho único → `streamed` | paso | lect., webapp | sólo con un único despacho; varios despachos ⇒ nulo (`multiple-dispatches-body-duration-not-attributable`); **no se exporta** |
| Tiempo hasta el primer fragmento observado (`firstFragmentMs`) | despacho → primer sobre `session.text.delta` inequívocamente asociado, mismo diario y segmento | paso | lect., webapp, fénix (`evagentic.time_to_first_fragment_ms` sólo si está acreditado) | no son sustitutos el inicio de bloque, el fin del cuerpo, la hora de escritura del diario ni el fin del paso; asociación ambigua, reintentos o límites múltiples ⇒ sin medida con motivo; no es TTFT ni tiempo hasta el renderizado; nunca se proyecta texto del fragmento |
| Intervalo de ejecución | pares `session.execution.started`/terminal dentro del mismo diario, proyecto, sesión y agregado | sesión | lect., webapp, fénix (envolvente de sesión/span de sesión) | `intervalRef` no es un ID causal de ejecución; un nuevo inicio deja abierto el anterior; huecos declarados no se cruzan; en Phoenix, si falta este intervalo, el span `session` usa la envolvente parcial basada en pasos observados (fila siguiente) |
| Envolvente parcial de sesión (sólo pasos) | unión de intervalos válidos de pasos observados de una sesión sin intervalo de ejecución acreditado | sesión | lect. (pasos), webapp (línea temporal), fénix (span `session` parcial, #61) | basada sólo en pasos observados: no se estira para cubrir acciones posteriores, no inventa extremos ni suma ramas; una acción (`tool-attempt`/`wait`) puede quedar fuera con sus propios tiempos exactos; la latencia derivada por Phoenix (`end − start`) **no acredita la duración total de la sesión** (Phoenix no expresa acreditación temporal según fuente; la fuente fiel sigue siendo lector/webapp) |
| Duración de espera externa | solicitud → réplica/cancelación (`sourceTime`) por `requestID` | espera (permiso/formulario) | lect., webapp, fénix (sólo esperas cerradas válidas) | esperas abiertas ⇒ `waiting-external-decision` con total y desenlace desconocidos; una espera no prueba que las demás ramas hayan parado |
| Duración de intento de herramienta | `calledAt` → desenlace terminal (`sourceTime`) | intento (sesión+mensaje+llamada) | lect. (`--metrics`), fénix (span `tool-attempt`); UI sólo muestra marcas de tiempo | el lector `--metrics` calcula `elapsedMs`, pero la pestaña `Herramientas e intentos` usa `--tools` y sólo muestra las marcas `startedAt`/`calledAt`/`endedAt`; inicio de ejecución real no observado; sin desenlace ⇒ sin extremo y sin span |
| Duración total del flujo | no existe | — | **no med.** | `flowElapsedMs: null` («los límites causales del flujo no se exponen»): no se suman ramas concurrentes ni se resta espera compartida; la envolvente del span `execution` es un intervalo transcurrido, no tiempo de CPU ni suma |

### Acciones: intentos de herramienta, esperas, skills y subejecuciones

| Métrica | Fuente y unidad | Ámbito / denominador | Paridad | Límites |
| --- | --- | --- | --- | --- |
| Intentos de herramienta (desenlace) | fases del intento compuesto; `outcome` `success`/`error`/`not-observed` | intento | lect., webapp (por sesión seleccionada), fénix (spans `tool-attempt` del árbol con intervalo válido e identidad completa) | fallo recuperado = intento `error` + intento `success` posteriores, casos distintos; intento sin desenlace observado: sin span, contado aparte y **fuera del denominador** de cualquier tasa; no existe tasa de fallos en ninguna capa |
| `executed` / `reportedError` | booleanos públicos del evento `session.tool.*`, sin reinterpretar | evento de herramienta | lect. (sólo filas crudas) | no figuran en `diagnostic.tool-attempt` ni en la webapp; `executed: false` no prueba que no se ejecutara el ejecutor local; Code Mode puede emitir `session.tool.success` con `metadata.error: true` (reflejado como `outcome: error`) |
| Consumo de una acción | no expuesto | — | **no med.** | `consumption: null` (desconocido, no cero); el consumo observado se publica sólo a nivel de paso de modelo; no se reparte entre herramientas, skills o intentos |
| Contadores de intentos por sesión | `tool_attempts_success`, `tool_attempts_error`, `tool_attempts_not_observed`, `tool_attempts_without_valid_interval` | sesión | lect. (`--metrics`, detalle por intento), webapp (totales de sesión seleccionada en UI), fénix (contadores en span `session`) | sólo `tool_attempts_success`, `tool_attempts_error` y `tool_attempts_not_observed` se emiten con ceros reales cuando la sesión tiene algún intento (si no hay intentos, se omiten); `tool_attempts_without_valid_interval` se emite **sólo si es `> 0`** |
| Contadores de esperas por sesión | `open_waits`, `waits_without_observed_start`, `waits_without_valid_interval` | sesión | lect. (`diagnostic.wait`), webapp (detalle en línea temporal), fénix (contadores en span `session`) | se emiten en Phoenix **sólo si son `> 0`** (nunca como cero); las esperas abiertas no existen como spans y ningún intervalo abierto entra en percentiles (no se calculan) |
| Skills observadas | activaciones y cargas observadas (`runtime-activation-event`, `successful-skill-tool-result`) | sesión | lect. (filas de evento y `recorder.observation`), webapp (agrupación en API `/trace` y vista con procedencia), fénix (sólo etiquetas `evagentic.skills_observed` de lista cerrada) | una skill **disponible** (`availability`) o **admitida** sin activación observada no cuenta como uso; no hay intervalo de uso de skill ni consumo por skill (`skill-consumption-not-exposed`); definiciones y entorno no se exportan |
| Subejecuciones y relaciones | árbol acreditado: `view-root`, `delegation-call-observed`, `parent-observed-call-unknown`, `unknown` | sesión | lect. (`--tree`: sesiones y delegaciones), webapp (clasificación `relation` en API `/trace` y árbol UI), fénix (`evagentic.relation` y `parentSpanId` sólo acreditado) | un padre conocido sin llamada acreditada no inventa filiación (`orphaned_references`); un hijo ambiguo queda sin padre; no se deducen relaciones ausentes |
| Contadores de proyección | `capture_gap_rows`, `orphaned_references`, `incomplete_sessions_omitted`, `incomplete_intervals_omitted`, `steps_without_valid_interval` | ejecución / sesión | fénix (atributos del span `execution`/`session`) | describen omisiones de la proyección, no hechos del flujo |

### Desenlaces y bloqueo

| Métrica | Fuente y unidad | Ámbito / denominador | Paridad | Límites |
| --- | --- | --- | --- | --- |
| Desenlace del paso (`outcome`, `finish`, `state`) | primer resultado observado; `finish` de vocabulario cerrado incl. `content-filter` | paso | lect., webapp, fénix (`evagentic.outcome`, `evagentic.finish`; estado 1/2) | `succeeded` de la ejecución sólo acredita conclusión normal declarada por OpenCode; resultados múltiples ⇒ `ambiguous` sin colapsar |
| Bloqueo de contenido | señal explícita `finish: content-filter` del paso | paso | lect. (`state: blocked`), webapp, fénix (atributo) | **no** se convierte en tasa de guardrails ni en resultado de evaluación; no se deduce bloqueo de cualquier error |
| Motivo de finalización de ejecución | `lifecycle.reason` público (`user`, `shutdown`, `superseded`, `inactivity`) | ejecución | lect., API `/trace` (no visible en `TraceTimeline`) | emitido por el lector en `diagnostic.execution-interval` y expuesto en el JSON de `GET /api/executions/{id}/trace`, pero no mostrado en la UI (`TraceTimeline`); trabajo textual pendiente no expuesto (`pendingWork: null`, no lista vacía); ausencia de fin nunca acredita éxito |
| Inbox pendiente | admisión sin entrega/cancelación observada al horizonte leído | sesión | lect., webapp | no es una ejecución completada ni un snapshot causal del instante de fin; **no** se totalizan mensajes entre sesiones ni se exporta |

## Casos que cambian recuentos o denominadores

- Paso ambiguo (resultados múltiples sin colapsar): excluido del agregado por modelo,
  contado aparte; su consumo no se suma y, sin intervalo válido, no es un span.
- Paso fallido con consumo observado: se conserva en las sumas («fallido con consumo
  observado») y, con intervalo válido, es un span con estado de error.
- Intento de herramienta sin desenlace observado: sin span, contado en
  `tool_attempts_not_observed` y fuera del denominador de cualquier tasa de fallos.
- Despacho sin medición, modelos de despacho contradictorios o identidad incompleta:
  modelo/consumo desconocidos (grupo «desconocido»), nunca cero informado.
- Despachos, reintentos y resultados adicionales de un paso: no añaden consumo ni filas
  al agregado; sólo el resultado único observado del paso suma.
- Acumulado de sesión y compactación: mediciones adicionales, nunca parte del agregado
  por modelo ni de la proyección; un snapshot puede contener uso auxiliar no atribuible.
- Ámbito de consulta: la pestaña de herramientas cuenta por sesión seleccionada
  (`--tools`), la exportación cuenta el árbol (`--metrics`); reencuadrar la traza a
  una subejecución excluye las sesiones ajenas a ese subárbol.
- Ausencia frente a cero: un valor ausente es `desconocido` (y en Phoenix, atributo
  omitido); sólo un cero explícitamente informado del runtime se agrega como cero.

## Paridad exacta por span frente a agregados no equivalentes

**Exacta por span** (contrastada en pruebas contra Phoenix real y el receptor local):
tokens de entrada/salida, coste estimado de OpenCode, desenlace, `finish`,
`time_to_first_fragment_ms` y la identidad/timestamps de cada span `model-step`,
`tool-attempt` y `wait` contra las filas del lector con extremos válidos.

**No equivalentes como agregado:**

- El agregado por modelo (pasos, sumas, cobertura) existe sólo en la webapp; Phoenix
  no recibe ningún agregado propio de esta proyección.
- Los acumulados, latencias, percentiles, costes derivados o totales que muestre
  Phoenix son cálculos del visor sobre los spans recibidos; no replican la semántica de
  la evidencia (esperas abiertas, intentos sin desenlace, uso auxiliar, ambigüedad).
- La latencia que Phoenix deriva de un span es un cálculo genérico `end − start` sobre
  los extremos observados recibidos y **no acredita la duración total de la sesión ni
  del flujo**: cuando una sesión carece de intervalo de ejecución acreditado, su span
  `session` conserva la envolvente parcial basada en pasos observados, una acción
  posterior puede quedar fuera con sus propios tiempos exactos y Phoenix no expresa
  acreditación temporal según fuente (ADR
  [0016](adr/0016-explorar-acciones-esperas-y-fallos.md), #61).
- Un atributo ausente en Phoenix es indistinguible entre «desconocido» y «etiqueta
  fuera de la lista cerrada»; la webapp conserva el motivo exacto de cada ausencia.
- El coste de OpenCode y el que Phoenix calcule aparte se distinguen por base y fuente
  (`evagentic.cost_basis`/`cost_source`); no se declara su equivalencia.

## Registro de comprobaciones en el entorno aislado

Evidencia previa registrada por el orquestador tras cada corte, **sin capturas ni
datos del consumidor**. Sólo datos sintéticos de la webapp en instancia aislada,
Phoenix 22.1.0 dedicado en `127.0.0.1` con recursos externos desactivados, acceso
exclusivo del operador y borrado de trazas sintéticas al terminar (máximo 24 horas,
verificado por listado REST). Conforme al alcance actualizado en #52, **no** se
certifica una auditoría de red a nivel del host (ni ausencia de intentos de red del
sistema): lo acreditado es la inspección OTLP por lista permitida y la exclusión de
señuelos sintéticos.

| Corte | Probado | No probado / límite declarado |
| --- | --- | --- |
| #53 tokens/coste por modelo | tras integrar: lint/typecheck/build y **30/30** focales; paridad webapp-lector con dos modelos sintéticos en OpenCode real, casos límite de proyección | la ejecución completa de `npm test` agotó el tiempo sin informe final; no se declaró pasada |
| #54 traza exacta en Phoenix | **32/32** (22 contrato/servido, 8 API/navegador, 2 Phoenix 22.1.0 real en serie): envío manual tras cierre acreditado, enlace a la traza exacta en otra pestaña, lista permitida, exclusión de señuelos; destino apagado con error visible y evidencia intacta | reenvío/reinicio quedaron en #57; sin piloto real ni servicio compartido |
| #55 acciones/esperas/fallos | **45/45** (33 contrato/evidencia/servido, 9 navegador/API, 3 Phoenix real): intentos recuperados y sin desenlace, esperas form/permission, relaciones sin padre inventado, `content-filter` sin tasa | sin piloto real ni servicio compartido; seguimiento no bloqueante #61 |
| #56 primer fragmento | **71/71** tras integrar (54 contrato/lector/OpenCode aislado, 14 navegador/API, 3 Phoenix real); `evagentic.time_to_first_fragment_ms` sólo con `firstFragmentMs` acreditado | la mejora de diagnóstico del arnés quedó en #60; borrado de trazas verificado por listado REST |
| #57 reenvío y reinicio | **72/72** tras integrar #57 (53 contrato/lector, 14 navegador/API, 5 Phoenix 22.1.0 real en serie): fallo transitorio, pérdida de respuesta, reenvío sin duplicar (una sola traza, misma huella y consumo), doble entrega real sin acumulación, reinicio con almacenamiento persistente y misma traza, diario intacto; borrado por ID y listados vacíos en ambas suites | la idempotencia depende de que Phoenix siga descartando spans duplicados por `span_id`; seguimiento #62 |
| #58 recorrido desde el navegador | sobre el candidato completo `071dece` contra Phoenix 22.1.0 dedicado en `127.0.0.1`: `test/phoenix-real.test.mjs` **3/3**; la nueva prueba en navegador acreditó el recuento de filas de `Traza` → `Métricas` igual al lector (`diagnostic.model-step`) y los rótulos «estimación de OpenCode» y «tokens normalizados» visibles antes de enviar, seguida de envío manual, traza exacta en Phoenix, valores estructurales por span autorizados y privacidad, fallo con destino apagado, y acciones/esperas del árbol; listado REST quedó vacío tras el borrado por ID de las trazas propias por el coordinador | la comprobación de UI no coteja numéricamente cada celda ni el agregado por modelo, ni vigila red o DNS del host; reenvío y reinicio conservan evidencia previa sobre `260c869` y no se reejecutaron sobre el candidato de #58 |

## Retención y limpieza

La retención de hasta 24 horas y el borrado son política del despliegue local de
Phoenix (decisión #52): el enlace desaparece cuando la traza deja de acreditarse, pero
la app no gestiona el borrado en Phoenix. El arnés de reenvío/reinicio
(`test/phoenix-retry-real.test.mjs`) borra por ID la traza sintética que crea vía REST
(`DELETE /v1/traces/{id}`); en cambio, `test/phoenix-real.test.mjs` no borra
automáticamente y requiere coordinación externa del operador/coordinador para eliminar
por ID sus trazas sintéticas vía REST (`DELETE /v1/traces/{id}`). En ningún caso se
borra el proyecto ni trazas ajenas.

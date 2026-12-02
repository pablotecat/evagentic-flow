# Exportación manual acreditada a Phoenix local

Implementa [#54](https://github.com/pablotecat/evagentic-flow/issues/54) de la serie de
telemetría local de «Flujo en Proyecto», bajo la decisión de elegibilidad, lista
permitida y alcance de validación aprobada y actualizada por el operador en
[#52](https://github.com/pablotecat/evagentic-flow/issues/52) (comentarios de cierre de
alcance y retirada de auditoría de red del host). No sustituye las decisiones de captura
de los ADR 0005 y 0007: las conserva.

## Decisiones

- **Proyección estructural desde la captura, sin tiempos ni totales inventados.** La
  traza se proyecta en `webapp/phoenix.mjs` exclusivamente desde la captura filtrada que
  publican el lector independiente (`webapp/evidence.mjs`, ADR 0008) y el estado terminal
  del índice de la app:
  - Identificadores opacos y estables derivados por hash del identificador de ejecución
    (nunca los identificadores crudos del runtime).
  - Relaciones acreditadas del árbol observado sin relaciones colgantes ni falsa
    causalidad: la sesión `view-root` cuelga del span `execution`; una sesión
    `delegation-call-observed` sólo enlaza a su padre delegado si ese span de sesión fue
    emitido; `parent-observed-call-unknown` y `unknown` se emiten sin `parentSpanId`
    inventado.
  - Sólo intervalos del runtime observados y compatibles (`startedAt` y `endedAt` finitos,
    `> 0` y `endedAt >= startedAt`) procedentes de `timeline.intervals` y `metrics.steps`.
    Nunca se usan `createdAt` ni `finishedAt` del índice de la app para métricas ni
    límites de spans. No se emiten spans OTLP incompletos sin ambos timestamps válidos ni
    spans con duraciones inventadas a cero; los huecos y omisiones se conservan mediante
    contadores explícitos (`evagentic.capture_gap_rows`, `evagentic.orphaned_references`,
    `evagentic.incomplete_sessions_omitted`, `evagentic.incomplete_intervals_omitted`,
    `evagentic.steps_without_valid_interval`). Si no existen intervalos del runtime
    observados válidos, la proyección se rechaza sin inventar tiempos.
  - Vocabularios cerrados estrictos para estado, despacho, relación, fase, desenlace,
    `finish`, base y fuente de tokens/coste; los valores fuera de vocabulario se omiten o
    normalizan a `unknown`/`not-observed`.
  - Tokens normalizados (`llm.token_count.prompt`, `llm.token_count.completion`) sin
    sintetizar `llm.token_count.total`, dado que el runtime expone categorías
    potencialmente solapadas (`reasoning`, `cache`) sin un total no solapado definido.
  - Estimación de OpenCode en USD (`evagentic.opencode_cost_estimate_usd`) con su fuente y
    su base; intervalo al primer fragmento (`evagentic.time_to_first_fragment_ms`) sólo si
    el lector lo acreditó. Desde [#56](https://github.com/pablotecat/evagentic-flow/issues/56)
    ese intervalo proyecta exclusivamente el `firstFragmentMs` del lector —del inicio observado
    del despacho al primer fragmento de texto observado—, nunca el fin del cuerpo del proveedor
    (`providerBodyMs`) ni otro sustituto; sin acreditación, el atributo se omite. Ninguna
    métrica nativa de Phoenix tiene ese significado (ni la latencia del span, ni TTFT, ni
    tiempo hasta el renderizado), de modo que la proyección no las usa: el número llega como
    atributo del span `model-step` y la webapp sigue siendo la vista que lo rotula «tiempo
    hasta el primer fragmento observado».
  - Proveedor, modelo, herramienta y skill sólo se exportan como etiquetas de listas
    cerradas declaradas; las ausentes se omiten. No se copian contenidos, argumentos,
    resultados, entregables, rutas, identidad del proyecto, credenciales ni errores en
    texto libre.
  - El nombre de proyecto OpenInference fijo local es el alias «Flujo en Proyecto».
- **Apagada por defecto y no habilitable en producción.** La exportación sólo se activa
  con el parámetro `phoenix` de `startApp`, como `evaluationFixtures` en el corte #28:
  no existe clave de configuración local (se rechaza como clave desconocida), variable
  de entorno ni valor por defecto. El destino exige estrictamente HTTP sobre IP literal
  `127.0.0.1` (`http://127.0.0.1[:puerto]`, puerto `1..65535`, sin `localhost`, sin DNS,
  sin esquemas arbitrarios, sin ruta ni credenciales). El transporte usa `node:http`
  directo a `127.0.0.1` con lookup restringido a `127.0.0.1`, sin proxies de entorno y sin
  seguir redirecciones. Los endpoints responden `403 phoenix-not-enabled` cuando falta.
- **Sólo ejecuciones sintéticas acreditadas, tras cierre técnico y sobre índice sano.**
  El envío manual (`POST /api/executions/{id}/phoenix/export`) exige índice disponible (si
  el índice está en `review-required` responde `503 index-review-required`), ejecución
  terminal con `finishedAt`, captura legible sin avería del registrador, y acreditación
  sintética independiente de todos los pasos y mediciones observados (cualquier paso o
  medición con proveedor desconocido o ajeno a `syntheticProviders` excluye la ejecución
  completa). No despacha trabajo, no escribe el índice ni la captura, y no relanza el
  encargo. `GET /api/executions/{id}/phoenix` aplica las mismas guardas de habilitación e
  índice.
- **Transporte OTLP/HTTP Protobuf y acreditación GraphQL Relay Connection.** Contrastado
  contra el código y documentación públicos de Arize Phoenix (`arize-phoenix` 14.2.0+ /
  22.1.0):
  - El envío usa `POST {baseURL}/v1/traces` con `Content-Type: application/x-protobuf` y
    carga binaria `opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest`
    (`trace_id` de 16 bytes, `span_id`/`parent_span_id` de 8 bytes, timestamps `fixed64` en
    nanosegundos). Phoenix rechaza `application/json` con HTTP 415 e ingiere de forma
    asíncrona en segundo plano.
  - Un 2xx de OTLP no basta: tras el envío se consulta `POST {baseURL}/graphql` con la
    Relay Connection `projects(first: 50, filter: { col: name, value: $projectName }) {
    edges { node { name trace(traceId: $traceId) { traceId } } } }`, exigiendo
    coincidencia exacta del nombre de proyecto fijo `Flujo en Proyecto` y del `traceId`
    opaco. Se aplica espera acotada de consistencia eventual ante `trace-not-verified`; si
    agota el plazo o falla la consulta, nunca se ofrece el enlace.
  - El enlace público «Ver en Phoenix» apunta a `{baseURL}/redirects/traces/{traceID}`
    (ruta pública documentada en Phoenix 14.2.0+ que redirige a la vista de detalle de la
    traza exacta) y se abre en otra pestaña (`target="_blank"`,
    `rel="noopener noreferrer"`). No se ofrece antes de la acreditación y desaparece si
    deja de acreditarse.
- **Guardas de secuencia en la interfaz y errores sanitizados.** En el cliente React
  (`usePhoenix`), cada carga, envío y error queda acotado al `executionId` y secuencia
  activos para impedir que respuestas en vuelo o errores de una ejecución contaminen otra.
  Los fallos se publican con códigos de vocabulario cerrado (`phoenix-unreachable`,
  `phoenix-rejected`, `trace-not-verified`, `invalid-verification-response`,
  `export-too-large`, `index-review-required`) sin texto libre, rutas ni detalles del
  proveedor, manteniendo intacta la evidencia y el diario.

## Frontera de pruebas

- `test/phoenix.test.mjs`: validación estricta de `http://127.0.0.1` (rechazo de
  `localhost`, `https://`, `ftp://`, puertos inválidos y rutas), rechazo de configuración
  local, proyección estructural con vocabularios cerrados estrictos, ausencia de
  `llm.token_count.total`, timestamps exclusivamente del runtime sin usar
  `createdAt`/`finishedAt` del índice, omisión de spans incompletos sin timestamps válidos
  y prevención de relaciones colgantes o falsa causalidad, contadores explícitos de
  huecos, rechazo de pasos/mediciones con fuente desconocida o ajena, intervalo al primer
  fragmento exportado sólo cuando el lector lo acreditó y nunca a partir del fin del
  cuerpo del proveedor, codificación y
  decodificación OTLP/HTTP Protobuf (`application/x-protobuf`, rechazo 415/422 en
  receptor), acreditación GraphQL Relay Connection exigiendo nombre exacto de proyecto,
  consistencia eventual con espera acotada, ausencia de enlace tras 2xx no acreditado, y
  rechazo de redirecciones sin seguirlas.
- `test/webapp.test.mjs`: contra la instancia aislada y el proveedor sintético: apagada
  por defecto (`403`), rechazo sobre índice en `review-required` (`503`), envío antes del
  cierre (`409`), envío OTLP Protobuf decodificado y acreditado vía GraphQL Relay
  Connection al receptor local, enlace `/redirects/traces/{traceID}`, contraste de
  `evagentic.time_to_first_fragment_ms` contra el lector (sólo `firstFragmentMs`
  acreditado, nunca `providerBodyMs` ni texto del fragmento), diario y tráfico
  sintético inalterados, y avería del receptor con error sanitizado y evidencia intacta.
- `test/browser-ui.test.mjs`: panel en la interfaz, enlace `/redirects/traces/{traceID}`
  con `target="_blank"` y `rel="noopener noreferrer"` sólo tras acreditación, error
  sanitizado con evidencia intacta, ausencia del panel cuando está apagado, y aislamiento
  por `executionId` al cambiar entre ejecuciones durante carga/envío/error.
- `test/phoenix-real.test.mjs` (opt-in mediante
  `EVAGENTIC_PHOENIX_REAL_URL=http://127.0.0.1:<puerto>`, omitida por defecto en
  `npm test`): reutiliza Playwright, la webapp (habilitando Phoenix únicamente con el
  parámetro `phoenix` de `startApp` en el arnés, nunca por defecto), la instancia
  OpenCode sintética aislada, la lista independiente de nombres y atributos permitidos de
  `test/support/phoenix-receiver.mjs` (sin acoplar las aserciones a `webapp/phoenix.mjs`)
  y el lector independiente (`scripts/inspect.mjs`). Comprueba la aceptación real mínima
  en dos capas claramente separadas:
  - **Capa OTLP enviada** (acreditada offline en `test/phoenix.test.mjs` y
    `test/webapp.test.mjs` mediante `test/support/phoenix-receiver.mjs`): verifica los
    bytes OTLP/HTTP Protobuf realmente enviados al cable, la lista cerrada de nombres y
    atributos permitidos, la ausencia de `llm.token_count.total` enviado, la ausencia de
    atributos `llm.cost.*` y la exclusión de señuelos/secretos/identificadores crudos.
  - **Capa observada en Phoenix real** (`test/phoenix-real.test.mjs`): ejecución sintética
    con consumo desde la webapp (esperando el estado observado `succeeded` / etiqueta
    `Finalizada`), ausencia de enlace antes del envío, envío manual, inspección por
    GraphQL exigiendo sólo nombres/tipos/atributos admitidos y ausencia de
    `llm.token_count.total` y `llm.cost.*` en atributos (distinguiendo lo realmente
    enviado de cualquier total o resumen de coste derivado que Phoenix calcule aparte en
    su propio modelo/vista), correspondencia paso a paso entre los `model-step` emitidos y
    el lector independiente con la estimación de coste de OpenCode distinguible por base y
    fuente y `evagentic.time_to_first_fragment_ms` desde `firstFragmentMs` acreditado (nunca
    `providerBodyMs` ni texto), exclusión de señuelos, resolución en otra pestaña a la URL final del proyecto
    y traza exactos (por GlobalID de GraphQL o `traceId` exacto, sin aceptar la ruta
    previa a la redirección, listados ni otras trazas), y preservación del diario sin
    relanzar; además de una prueba separada de fallo visible contra un puerto loopback
    dedicado sin listener (sin detener un Phoenix gestionado externamente).

## Límites y estado de validación

- **Decisión de entorno y alcance de la validación:** el operador retiró la exigencia de bloqueo y
  monitorización de tráfico de red/DNS a nivel del sistema (#52 comentario `7359549183`,
  #54 comentario `7359556010`) y autorizó preparar una instancia local de Arize Phoenix
  real en un entorno Python temporal local en `127.0.0.1`, sin instalación global ni
  servicio compartido, con recursos externos desactivados y retención máxima de 24 horas
  (borrado al concluir la prueba). No se certificará ausencia de intentos de red a nivel
  del host, ni se autoriza enviar datos fuera de la máquina ni activar el piloto real:
  sólo datos sintéticos de instancia dedicada, envío manual tras cierre acreditado, lista
  permitida y señuelos excluidos. Las pruebas offline con
  `test/support/phoenix-receiver.mjs` acreditan la capa OTLP/HTTP Protobuf enviada, la
  lista independiente de campos/señuelos, la ausencia de `llm.token_count.total` enviado y
  GraphQL Relay Connection. `test/phoenix-real.test.mjs` pasó **2/2** en el entorno
  dedicado con Phoenix 22.1.0: envío manual y apertura de la traza exacta en otra
  pestaña, paridad de modelo y consumo con el lector, y aviso ante destino apagado sin
  cambiar la evidencia ni relanzar el trabajo. El proyecto sintético se borró al
  terminar y se verificó que ya no estaba disponible en Phoenix.
- **Alcance del detalle de acciones por sesión (#55 separado):** este corte proyecta la
  traza mínima (envolvente de ejecución, sesiones con intervalo observado válido y pasos
  de modelo completos con listas resumidas de herramientas y skills permitidas). No cubre
  ni finge cobertura de spans individuales por acción de sesión (intentos de herramienta,
  esperas externas o desglose de acciones por sesión), cuyo alcance pertenece a la issue
  separada #55 y se decide en
  [ADR 0016](0016-explorar-acciones-esperas-y-fallos.md).
- **Habilitación productiva:** sigue fuera de este corte; hoy sólo las pruebas pasan el
  parámetro `phoenix` a `startApp`.
- **Retención a 24 horas (#52):** la persistencia en reinicios de prueba y el borrado en
  un máximo de 24 horas son política del despliegue de Phoenix local; el enlace desaparece
  cuando la traza deja de acreditarse, pero la app no gestiona el ciclo de vida de
  borrado en Phoenix.
- **Distinción de costes:** el coste estimado se publica sólo como estimación de OpenCode
  con su fuente y base; Phoenix puede calcular el suyo aparte y su vista lo distingue.
- **Intervalo al primer fragmento en Phoenix sólo como atributo (#56):** Phoenix no tiene
  una métrica nativa con el significado de «tiempo hasta el primer fragmento observado»
  (no es latencia del span, ni TTFT, ni tiempo hasta el renderizado). La exportación envía
  únicamente el atributo `evagentic.time_to_first_fragment_ms` cuando el lector lo
  acredita, nunca `providerBodyMs` ni texto del fragmento; la webapp conserva el rótulo
  explícito y la causa cuando no puede acreditarse.

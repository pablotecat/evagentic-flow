# Exportación manual acreditada a Phoenix local

Implementa [#54](https://github.com/pablotecat/evagentic-flow/issues/54) de la serie de
telemetría local de «Flujo en Proyecto», bajo la decisión de elegibilidad y lista
permitida aprobada por el operador en [#52](https://github.com/pablotecat/evagentic-flow/issues/52).
No sustituye las decisiones de captura de los ADR 0005 y 0007: las conserva.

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
    el lector lo acreditó.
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
  huecos, rechazo de pasos/mediciones con fuente desconocida o ajena, codificación y
  decodificación OTLP/HTTP Protobuf (`application/x-protobuf`, rechazo 415/422 en
  receptor), acreditación GraphQL Relay Connection exigiendo nombre exacto de proyecto,
  consistencia eventual con espera acotada, ausencia de enlace tras 2xx no acreditado, y
  rechazo de redirecciones sin seguirlas.
- `test/webapp.test.mjs`: contra la instancia aislada y el proveedor sintético: apagada
  por defecto (`403`), rechazo sobre índice en `review-required` (`503`), envío antes del
  cierre (`409`), envío OTLP Protobuf decodificado y acreditado vía GraphQL Relay
  Connection al receptor local, enlace `/redirects/traces/{traceID}`, diario y tráfico
  sintético inalterados, y avería del receptor con error sanitizado y evidencia intacta.
- `test/browser-ui.test.mjs`: panel en la interfaz, enlace `/redirects/traces/{traceID}`
  con `target="_blank"` y `rel="noopener noreferrer"` sólo tras acreditación, error
  sanitizado con evidencia intacta, ausencia del panel cuando está apagado, y aislamiento
  por `executionId` al cambiar entre ejecuciones durante carga/envío/error.

## Límites y bloqueo por infraestructura real

- **Validación pendiente y bloqueada por infraestructura real (#54 sigue bloqueada y no
  integrada):** en este entorno no hay una instancia real de Arize Phoenix disponible
  (Docker inaccesible y sin servicios compartidos) ni un mecanismo autorizado para
  bloquear y monitorizar todo el tráfico saliente no local, incluido DNS, del recorrido
  completo (**navegador, webapp, OpenCode aislado, proveedor sintético y Phoenix real**).
  Las pruebas offline acreditan el contrato OTLP/HTTP Protobuf, GraphQL Relay Connection y
  la proyección frente al receptor local controlado `test/support/phoenix-receiver.mjs`,
  pero **no acreditan** la apertura de la traza en un Phoenix real, los metadatos visibles
  en su interfaz ni el aislamiento real de red/DNS exigidos por #52 y #54.
- **Alcance del detalle de acciones por sesión (#55 separado):** este corte proyecta la
  traza mínima (envolvente de ejecución, sesiones con intervalo observado válido y pasos
  de modelo completos con listas resumidas de herramientas y skills permitidas). No cubre
  ni finge cobertura de spans individuales por acción de sesión (intentos de herramienta,
  esperas externas o desglose de acciones por sesión), cuyo alcance pertenece a la issue
  separada #55.
- **Habilitación productiva:** sigue fuera de este corte; hoy sólo las pruebas pasan el
  parámetro `phoenix` a `startApp`.
- **Retención a 24 horas (#52):** la persistencia en reinicios de prueba y el borrado en
  un máximo de 24 horas son política del despliegue de Phoenix local; el enlace desaparece
  cuando la traza deja de acreditarse, pero la app no gestiona el ciclo de vida de
  borrado en Phoenix.
- **Distinción de costes:** el coste estimado se publica sólo como estimación de OpenCode
  con su fuente y base; Phoenix puede calcular el suyo aparte y su vista lo distingue.

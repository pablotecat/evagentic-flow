# Reenvío y reinicio de Phoenix sin duplicar métricas

Implementa [#57](https://github.com/pablotecat/evagentic-flow/issues/57) de la serie de
telemetría local de «Flujo en Proyecto», bajo la decisión de cierre de alcance de [#52]
(comentarios del operador) y reutilizando el corte de exportación manual de #54 (ADR 0014).
No cambia la proyección de detalle por acción (#55) ni el intervalo al primer fragmento
(#56): sólo el transporte, el reintento y el estado de acreditación del envío.

## Decisiones

- **Acreditación exacta de todos los spans proyectados.** `verifyPhoenixTrace`
  (`webapp/phoenix.mjs`) consulta en GraphQL `numSpans` y `spans(first: $spanFirst) { edges
  { node { spanId } } }` sobre la Relay Connection del proyecto fijo «Flujo en Proyecto» y
  exige coincidencia exacta de proyecto, `traceId`, recuento (`numSpans === expected.size` y
  `edges.length === expected.size`) e identidades de `spanId` esperadas por la proyección.
  No acredita trazas parciales ni excedentes. En `GET /api/executions/{id}/phoenix`, la
  proyección se calcula desde el lector sólo cuando Phoenix está habilitado y la ejecución
  está cerrada; si la evidencia o la proyección no están disponibles, responde `200` con
  `trace-not-verified` y `trace: null` sin degradar ni fallar el estado de la ejecución.
- **Reenvío con acreditación previa y sin reenvío ciego ante errores.** `sendPhoenixTrace`
  (`webapp/phoenix.mjs`) consulta primero `verifyPhoenixTrace` con los `spanId` esperados
  de la proyección:
  - Si todos los spans esperados están acreditados, responde `delivery: 'already-verified'`
    y **no** re-entrega la captura OTLP.
  - Si la traza está ausente o incompleta (`trace-not-verified`), entrega la carga OTLP
    Protobuf determinista y espera con plazo acotado a que `verifyPhoenixTrace` acredite
    todos los spans esperados (`delivery: 'otlp'`).
  - Si la consulta previa falla por destino inaccesible, rechazo o respuesta de verificación
    inválida (`phoenix-unreachable`, `phoenix-rejected`, `invalid-verification-response`),
    devuelve ese error inmediatamente y **no** reenvía OTLP a ciegas.
- **Posible éxito, pérdida transitoria y reenvío antes de que llegue.** Una entrega cuya
  respuesta se pierde se reporta como fallo no confirmado (`phoenix-unreachable`) aunque
  Phoenix la haya recibido y persistido; el reintento la re-acredita sin re-entregar cuando
  todos sus spans ya son visibles y, si aún falta alguno, re-entrega la **misma carga byte
  a byte** (la proyección determinista de ADR 0014 produce `traceId`, `spanId`s, marcas de
  tiempo y atributos idénticos en cada envío de la misma captura cerrada). La deduplicación
  real reside en el consumidor: Phoenix inserta cada span con conflicto `DO NOTHING` único
  por `span_id` (`insert_span` en `src/phoenix/db/insertion/span.py` del código público de
  Arize Phoenix), de modo que la duplicación de una entrega no crea filas ni acumula
  recuentos. Esa idempotencia no se asume: el arnés opt-in la contrasta empíricamente con
  una doble entrega real de los mismos bytes.
- **Sin estado de envío en la app y sin efectos secundarios.** La webapp no registra
  estado de exportación: el enlace «Ver en Phoenix» se ofrece sólo mientras la
  acreditación en vivo lo respalda y desaparece si deja de acreditarse. Ni fallar, ni
  reintentar, ni una doble entrega crean otra ejecución, cambian su desenlace, despachan
  trabajo o modifican el diario/captura: el envío sigue siendo de sólo lectura sobre la
  evidencia cerrada. La exportación sigue apagada por defecto y sólo se habilita con el
  parámetro `phoenix` de `startApp`; no hay claves de configuración, variables de entorno
  ni estado persistido nuevos. La respuesta de `POST .../phoenix/export` incluye el campo
  obligatorio de vocabulario cerrado `delivery ∈ {'otlp', 'already-verified'}`; el resto no
  cambia (`GET .../phoenix` sigue devolviendo `verified` o el motivo cerrado de no
  acreditación).
- **Reinicio de Phoenix con almacenamiento persistente.** Tras reiniciar la instancia con
  el mismo almacenamiento, la traza sigue visible en Phoenix y el enlace de la webapp abre
  la misma traza exacta (identificadores opacos y estables derivados por hash del
  identificador de ejecución, ruta pública `/redirects/traces/{traceID}` de #54), porque la
  acreditación se vuelve a consultar en vivo contra los datos persistidos. No se esperan
  ni rellenan huecos: si tras un reinicio la traza no estuviera acreditada al completo, el
  enlace no se ofrece y el operador puede reenviar, con las garantías de idempotencia
  anteriores.

## Frontera de pruebas

- `test/phoenix.test.mjs`: repetir el envío de una traza ya acreditada no vuelve a
  entregar OTLP y reporta `already-verified`; reintentar sin traza visible reenvía la misma
  carga byte a byte bajo la misma identidad de traza; existencia parcial reenvía OTLP y
  espera ingesta asíncrona hasta acreditar todos los spans esperados, rechazando
  excedentes; los errores de verificación o rechazos en el pre-chequeo (`500`, respuesta
  inválida, redirección `302`) no envían OTLP a ciegas; validación de puerto loopback y
  filtrado de cabeceras hop-by-hop en el proxy de reenvío. Los casos previos de #54 se
  conservan.
- `test/webapp.test.mjs` (receptor local): tras un fallo no confirmado se reintenta el
  envío sin traza visible y el reenvío re-entrega los mismos bytes; cuando la traza llega,
  la exportación responde `delivery: 'already-verified'` sin nueva entrega OTLP; una sola
  identidad de traza, diario y tráfico sintético inalterados y el resto de guardas de #54
  (apagado `403`, `503` en `review-required`, `409` antes del cierre) intactas.
- `test/phoenix-retry-real.test.mjs` (opt-in, omitida en `npm test`; requiere
  `EVAGENTIC_PHOENIX_REAL_URL=http://127.0.0.1:<puerto>`): reutiliza el arnés de #54
  (instancia OpenCode sintética aislada, webapp sólo con el parámetro `phoenix`,
  Playwright) más:
  - **Proxy de reenvío en loopback** (`test/support/phoenix-proxy.mjs`): valida el puerto
    loopback (`1..65535`), filtra cabeceras hop-by-hop en ambos sentidos, observa los bytes
    OTLP realmente entregados y simula pérdida de respuesta (`silent`: reenvía
    `POST /v1/traces` y destruye el socket del cliente). En esta fase la webapp se configura
    con `proxy.baseURL` y el arnés exige `viewerURL` con el origen del proxy.
  - **Huella completa de traza y proyecto** consultada por GraphQL: exige `traceCount === 1`
    en el proyecto en cada fase acreditada, `spans.pageInfo.hasNextPage === false`,
    `spans.length === numSpans` (sin truncamiento silencioso), conjunto exacto de spans con
    `spanId`, nombre, tipo, atributos y consumo materializado por Phoenix
    (`tokenCountPrompt/Completion`, `cumulativeTokenCountPrompt/Completion`) no vacuo y
    coincidente con los atributos exportados. Se compara idéntica tras el reenvío, tras una
    doble entrega real de los mismos bytes al endpoint OTLP y tras el reinicio.
  - **Integridad del diario byte a byte**: el arnés verifica el directorio de captura con
    SHA-256 sobre cada `.jsonl` (`hashCapture`), además del recuento de ejecuciones,
    desenlace y tráfico sintético.
  - **Limpieza segura por traza**: antes de empezar y al terminar comprueba ausencia real de
    trazas mediante la lista directa sin caché `GET /v1/projects/{project}/traces?limit=2`
    (`404` si el proyecto no existe o `data: [], next_cursor: null`), ya que `Project.traceCount`
    en GraphQL de Phoenix 22.1.0 usa un dataloader con caché TTL invalidado de forma asíncrona
    tras `DELETE /v1/traces/{trace_identifier}`. Durante las fases acreditadas exige además
    `traceCount === 1` en GraphQL y coincidencia exacta de 1 traza en la lista REST. Calcula el
    `traceID` opaco desde `executionId` antes de cualquier envío y registra
    `DELETE /v1/traces/{trace_identifier}` (`204` o `404`) en `t.after` para ejecutarse incluso
    ante fallos previos a la respuesta. Nunca borra el proyecto ni datos preexistentes.
  - **Reinicio con caída observada**: requiere además
    `EVAGENTIC_PHOENIX_RESTART_CMD=<comando que para y arranca Phoenix con el mismo
    almacenamiento>`. El arnés lanza el comando de forma asíncrona mientras sondea
    `127.0.0.1:<puerto>`, separa salida del proceso (`exit`) y cierre de pipes (`close`) con
    drenado acotado y liberación de handles heredados según ADR 0009, detiene siempre el bucle
    de sondeo en `finally` ante cualquier resultado o rechazo, y exige salida `0`,
    indisponibilidad observada durante la ventana de reinicio (rechazando comandos no-op) y
    recuperación posterior de GraphQL con huella idéntica, `traceCount === 1` y enlace exacto
    al origen upstream de Phoenix en otra pestaña.

## Límites y estado de validación

- **Ejecución coordinada:** la prueba real se ejecuta contra la instancia dedicada de
  Phoenix 22.1.0 en `127.0.0.1:6006` bajo coordinación del operador (el arnés está
  omitido por defecto). Desde el checkout:
  `npm ci --offline && npm run build`, y después
  `EVAGENTIC_PHOENIX_REAL_URL=http://127.0.0.1:6006` (+ `EVAGENTIC_PHOENIX_RESTART_CMD`
  para el reinicio) con
  `node --test --test-concurrency=1 test/phoenix-retry-real.test.mjs`.
- **Alcance de la limpieza:** el arnés borra únicamente la traza exacta creada por cada
  ejecución mediante `DELETE /v1/traces/{trace_identifier}` y nunca elimina el proyecto
  completo ni toca trazas ajenas. La retención máxima de 24 horas de #52 y cualquier
  limpieza adicional del proyecto al cerrar la campaña corresponden al operador/orquestador.
- **Responsabilidades en el reinicio:** el arnés garantiza salida `0` del comando de
  reinicio, caída real observada en `127.0.0.1:<puerto>`, recuperación de GraphQL y
  persistencia intacta de la traza y su enlace; el comando aportado por el orquestador es
  quien garantiza el cambio de PID, la liberación/reapertura del puerto y la reutilización
  de la misma ruta de base de datos SQLite.
- **Idempotencia del consumidor:** la no duplicación ante doble entrega depende de que
  Phoenix siga descartando spans duplicados por `span_id`; si una versión futura dejara de
  hacerlo, la doble entrega del arnés opt-in lo detectaría (la huella cambiaría y la prueba
  fallaría), y el envío con acreditación previa mantiene la entrega única en los reintentos
  una vez acreditados todos los spans esperados.
- **Independencia del arnés:** el archivo de prueba real mantiene sus propias consultas e
  interpretación de GraphQL (como #54 mantiene su propia lista permitida independiente de
  `test/support/phoenix-receiver.mjs`); se duplica a propósito frente a
  `test/phoenix-real.test.mjs` para que las aserciones de cada corte no compartan
  interpretación.
- **Validación con Phoenix real registrada:** pendiente de la ejecución coordinada; este
  corte entrega la implementación y el arnés preparados.

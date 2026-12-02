# Reenvío y reinicio de Phoenix sin duplicar métricas

Implementa [#57](https://github.com/pablotecat/evagentic-flow/issues/57) de la serie de
telemetría local de «Flujo en Proyecto», bajo la decisión de cierre de alcance de [#52]
(comentarios del operador) y reutilizando el corte de exportación manual de #54 (ADR 0014).
No cambia la proyección de detalle por acción (#55) ni el intervalo al primer fragmento
(#56): sólo el transporte, el reintento y el estado de acreditación del envío.

## Decisiones

- **Reenvío con acreditación previa y carga idempotente.** `sendPhoenixTrace`
  (`webapp/phoenix.mjs`) consulta primero la acreditación de la traza con la misma
  verificación Relay Connection de #54. Si la traza ya está acreditada en Phoenix con el
  nombre de proyecto y `traceId` exactos, la exportación responde con
  `delivery: 'already-verified'` y **no** re-entrega la captura: un envío repetido de algo
  que ya llegó vuelve a acreditar la traza persistida en lugar de enviar una segunda copia.
  Cualquier otro resultado de la consulta (traza ausente, aún no visible por consistencia
  eventual, destino inaccesible o respuesta rechazada) continúa con el envío único de la
  carga y la acreditación posterior con espera acotada, exactamente como en #54. El
  desenlace de la petición no cambia: los mismos motivos de error de vocabulario cerrado,
  sin rutas ni detalles del proveedor.
- **Posible éxito, pérdida transitoria y reenvío antes de que llegue.** Una entrega cuya
  respuesta se pierde se reporta como fallo no confirmado (`phoenix-unreachable`) aunque
  Phoenix la haya recibido y persistido; el reintento la re-acredita sin re-entregar cuando
  ya es visible y, si todavía no lo es, re-entrega la **misma carga byte a byte** (la
  proyección determinista de ADR 0014 produce `traceId`, `spanId`s, marcas de tiempo y
  atributos idénticos en cada envío de la misma captura cerrada). La deduplicación real
  reside en el consumidor: Phoenix inserta cada span con conflicto `DO NOTHING` único por
  `span_id` (`insert_span` en `src/phoenix/db/insertion/span.py` del código público de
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
  ni estado persistido nuevos. La respuesta de `POST .../phoenix/export` añade el campo
  de vocabulario cerrado `delivery ∈ {'otlp', 'already-verified'}`; el resto no cambia
  (`GET .../phoenix` sigue devolviendo `verified` o el motivo cerrado de no acreditación).
- **Reinicio de Phoenix con almacenamiento persistente.** Tras reiniciar la instancia con
  el mismo almacenamiento, la traza sigue visible en Phoenix y el enlace de la webapp abre
  la misma traza exacta (identificadores opacos y estables derivados por hash del
  identificador de ejecución, ruta pública `/redirects/traces/{traceID}` de #54), porque la
  acreditación se vuelve a consultar en vivo contra los datos persistidos. No se esperan
  ni rellenan huecos: si tras un reinicio la traza no estuviera acreditada, el enlace no se
  ofrece y el operador puede reenviar, con las garantías de idempotencia anteriores.

## Frontera de pruebas

- `test/phoenix.test.mjs`: repetir el envío de una traza ya acreditada no vuelve a
  entregar OTLP y reporta `already-verified`; reintentar sin traza visible reenvía la misma
  carga byte a byte bajo la misma identidad de traza, y ambas entregas decodifican la
  proyección exacta. Los casos previos de #54 (acreditación Relay, consistencia eventual,
  2xx sin enlace, errores sanitizados, rechazo 415/422, no seguir redirecciones) se
  conservan.
- `test/webapp.test.mjs` (receptor local): tras un fallo no confirmado se reintenta el
  envío sin traza visible y el reenvío re-entrega los mismos bytes; cuando la traza llega,
  la exportación responde `delivery: 'already-verified'` sin nueva entrega OTLP; una sola
  identidad de traza, diario y tráfico sintético inalterados y el resto de guardas de #54
  (apagado `403`, `503` en `review-required`, `409` antes del cierre) intactas.
- `test/phoenix-retry-real.test.mjs` (opt-in, omitida en `npm test`; requiere
  `EVAGENTIC_PHOENIX_REAL_URL=http://127.0.0.1:<puerto>`): reutiliza el arnés de #54
  (instancia OpenCode sintética aislada, webapp sólo con el parámetro `phoenix`,
  Playwright) más tres piezas nuevas:
  - **Proxy de reenvío en loopback** (`test/support/phoenix-proxy.mjs`): la webapp envía al
    proxy y éste reenvía a Phoenix real, lo que permite observar los bytes OTLP realmente
    entregados y simular la pérdida de respuesta (`silent`: reenvía `/v1/traces` y destruye
    el socket del cliente), es decir, un fallo no confirmado por una entrega que sí llegó.
  - **Huella de traza acreditada** consultada por GraphQL: `numSpans`, conjunto de spans
    con `spanId`, nombre, tipo, atributos y los recuentos y consumo materializados por el
    propio Phoenix (`tokenCountPrompt/Completion`,
    `cumulativeTokenCountPrompt/Completion`). La huella se exige con consumo real (tokens y
    estimación de OpenCode mayores que cero y coincidentes con los atributos exportados) y
    se compara idéntica tras el reenvío, tras una doble entrega real de los mismos bytes al
    endpoint OTLP, y tras el reinicio.
  - **Secuencia completa de reintento** sobre una misma ejecución sintética: envío fallido
    contra un puerto loopback cerrado (nada entregado, mismo diario y desenlace), reenvío
    por el proxy en modo silencioso (entrega que llega a Phoenix con respuesta perdida:
    posible éxito), espera acotada a que la traza se acredite pese al fallo del remitente,
    reenvío tras la llegada (responde `already-verified` sin nueva entrega OTLP), doble
    entrega real de los mismos bytes, y un último reenvío que sigue acreditando sin
    entregar.
  - **Limpieza y namespace**: cada ejecución sintética genera su propia identidad de traza
    (no depende de trazas persistentes de otras pruebas) y el arnés borra el proyecto
    sintético al terminar (`DELETE /v1/projects/{nombre}`, contrato público de Phoenix,
    aceptando 204 o 404) verificando después que la traza deja de acreditarse, según la
    retención de #52.
  - El caso de reinicio requiere además
    `EVAGENTIC_PHOENIX_RESTART_CMD=<comando de shell que para y arranca Phoenix con el
    mismo almacenamiento>`; espera a que GraphQL vuelva a servir, comprueba que la traza y
    su huella permanecen idénticas y que el enlace de la webapp abre la misma traza
    exacta en otra pestaña.

## Límites y estado de validación

- **Ejecución coordinada:** la prueba real se ejecuta contra la instancia dedicada de
  Phoenix 22.1.0 en `127.0.0.1:6006` bajo coordinación del operador (el arnés está
  omitido por defecto). Desde el checkout:
  `npm ci --offline && npm run build`, y después
  `EVAGENTIC_PHOENIX_REAL_URL=http://127.0.0.1:6006` (+ `EVAGENTIC_PHOENIX_RESTART_CMD`
  para el reinicio) con
  `node --test --test-concurrency=1 test/phoenix-retry-real.test.mjs`.
- **Alcance de la limpieza:** el borrado elimina el proyecto completo del alias
  «Flujo en Proyecto» (agregado, no trazas individuales) porque no hay contrato público de
  borrado por traza; el operador debe tenerlo en cuenta si conserva otras trazas de
  validación bajo ese proyecto. La retención máxima de 24 horas de #52 sigue siendo política
  del despliegue.
- **Idempotencia del consumidor:** la no duplicación ante doble entrega depende de que
  Phoenix siga descartando spans duplicados por `span_id`; si una versión futura dejara de
  hacerlo, la doble entrega del arnés opt-in lo detectaría (la huella cambiaría y la prueba
  fallaría), y el envío con acreditación previa mantiene la entrega única en los reintentos
  hasta que la traza es visible.
- **Independencia del arnés:** el archivo de prueba real mantiene sus propias consultas e
  interpretación de GraphQL (como #54 mantiene su propia lista permitida independiente de
  `test/support/phoenix-receiver.mjs`); se duplica a propósito frente a
  `test/phoenix-real.test.mjs` para que las aserciones de cada corte no compartan
  interpretación.
- **Reinicio:** el arnés no gestiona el ciclo de vida de Phoenix: exige el comando del
  operador y no valida por sí mismo que el almacenamiento sea el mismo; si no lo fuera, la
  traza no volvería a acreditarse y la prueba fallaría por diseño.
- **Validación con Phoenix real registrada:** pendiente de la ejecución coordinada; este
  corte entrega la implementación y el arnés preparados.

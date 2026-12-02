# Exportación manual acreditada a Phoenix local

Implementa [#54](https://github.com/pablotecat/evagentic-flow/issues/54) de la serie de
telemetría local de «Flujo en Proyecto», bajo la decisión de elegibilidad y lista
permitida aprobada por el operador en [#52](https://github.com/pablotecat/evagentic-flow#52).
No sustituye las decisiones de captura de los ADR 0005 y 0007: las conserva.

## Decisiones

- **Proyección estructural desde la captura, no reenvío de evidencia.** La traza se
  proyecta en `webapp/phoenix.mjs` exclusivamente desde la captura filtrada que ya
  publican el lector independiente (`webapp/evidence.mjs`, ADR 0008) y el índice de la
  app: identificadores opacos y estables (derivados por hash del identificador de la
  ejecución, nunca los identificadores crudos del runtime), relaciones acreditadas del
  árbol observado, clase de acción y desenlaces de vocabulario cerrado, tiempos
  observados (incluido el intervalo al primer fragmento sólo si el lector lo acreditó),
  tokens normalizados y estimación de OpenCode en USD con su fuente y su base. No se
  copian contenidos, argumentos, resultados, entregables, rutas, identidad del
  proyecto, credenciales ni errores en texto libre. Proveedor, modelo, herramienta y
  skill sólo se exportan como etiquetas de listas cerradas; las ausentes se omiten.
  El nombre de proyecto OpenInference es el alias «Flujo en Proyecto».
- **Apagada por defecto y no habilitable en producción.** La exportación sólo se activa
  con el parámetro `phoenix` de `startApp`, como `evaluationFixtures` en el corte #28:
  no existe clave de configuración local (se rechaza como clave desconocida), variable
  de entorno ni valor por defecto. El parámetro declara el destino (sólo loopback, sin
  ruta ni credenciales), los proveedores sintéticos que acreditan la ejecución y las
  listas cerradas de etiquetas. Los endpoints responden `403 phoenix-not-enabled`
  cuando falta. La habilitación real en una infraestructura aislada autorizada queda
  fuera de este corte.
- **Sólo ejecuciones sintéticas de una instancia aislada, tras cierre técnico
  acreditado.** El envío es un contrato manual del operador (`POST
  /api/executions/{id}/phoenix/export`) que exige ejecución terminal con `finishedAt`,
  captura legible sin avería del registrador (los huecos explícitos no bloquean: se
  cuentan como filas `recorder.gap`) y pasos de modelo con proveedor sintético
  acreditado; un solo paso observado de proveedor ajeno excluye la ejecución completa.
  No despacha trabajo, no escribe el índice ni el destino de captura, y no relanza el
  encargo. `GET /api/executions/{id}/phoenix` publica su estado y rechaza igual si la
  exportación está apagada.
- **Enlace «Ver en Phoenix» sólo con la traza acreditada.** Un 2xx de OTLP no basta:
  el envío sólo se declara acreditado cuando la consulta posterior por el
  identificador opaco de la traza devuelve esa traza concreta. El enlace apunta a
  `{baseURL}/traces?traceid={traza}` y se abre en otra pestaña (`target="_blank"`,
  `rel="noopener noreferrer"`); no se ofrece antes de que la consulta la acredite y
  desaparece si deja de acreditarla. El identificador de traza es determinista por
  ejecución, así que el estado se reconstruye tras reiniciar la app sin persistir nada.
- **Contrato del receptor documentado, no un Phoenix real en pruebas.** El envío usa
  OTLP/JSON en `POST {baseURL}/v1/traces` y la acreditación `POST {baseURL}/graphql`
  con `{ projects { trace(traceId: "…") { traceId } } }`, con destino loopback
  validado, redirecciones prohibidas (`redirect: 'error'`) y plazos acotados. Las
  pruebas usan el receptor local controlado `test/support/phoenix-receiver.mjs` con ese
  contrato. Sin redirecciones, payloads libres ni destinos externos.
- **Errores sanitizados que no afectan evidencia, diario ni ejecución.** Los fallos de
  envío y de acreditación se publican con códigos de vocabulario cerrado
  (`phoenix-unreachable`, `phoenix-rejected`, `trace-not-verified`,
  `invalid-verification-response`, `export-too-large`) sin texto, rutas ni detalles del
  proveedor. Son visibles en el panel del detalle y no mutan el índice, la captura ni el
  estado de la ejecución.

## Frontera de pruebas

- `test/phoenix.test.mjs`: validación estructural de la proyección con filas sintéticas
  —claves permitidas y nada más, señuelos y identificadores crudos fuera, correlación
  opaca y estable, relaciones acreditadas frente a `parent-observed-call-unknown`,
  etiquetas sólo de listas cerradas, huecos contados sin rellenar, rechazo de
  configuración local que pretenda habilitar la exportación, elegibilidad sintética,
  y las averías del receptor: 2xx sin traza acreditada, rechazo HTTP, apagado,
  respuesta no interpretable y redirección no seguida.
- `test/webapp.test.mjs`: contra la instancia real aislada y el proveedor sintético:
  apagada por defecto (`403`), envío antes del cierre (`409`), envío acreditado
  estructuralmente al receptor local, enlace verificado por consulta, diario y tráfico
  sintético byte a byte inalterados por el envío, y avería del receptor con error
  sanitizado y evidencia consultable. La elegibilidad de proveedor ajeno se comprueba en
  la frontera pura porque la instancia sintética no expone otro proveedor.
- `test/browser-ui.test.mjs`: render del panel —botón de envío manual, enlace en otra
  pestaña con `noopener noreferrer` sólo tras la acreditación, error sanitizado visible
  con la evidencia intacta y ausencia total del panel con la exportación apagada.

## Límites

- La validación contra un Phoenix real (esquema GraphQL, URL del visor, formato OTLP
  aceptado) y el bloqueo y monitoreo de tráfico no local, incluido DNS, quedan reservados
  a la infraestructura aislada autorizada de la decisión #52; este corte acredita el
  contrato con el receptor local controlado. En este entorno Docker está inaccesible y
  no se inició ningún sistema compartido.
- La habilitación productiva exige un mecanismo aún no diseñado para instancias
  aisladas autorizadas; hoy sólo las pruebas pueden pasar el parámetro.
- La acreditación de retención, copia y borrado a las 24 horas de #52 es política del
  destino, no de esta app: el enlace desaparece cuando la traza deja de acreditarse,
  pero la app no puede forzar el borrado en Phoenix.
- El coste estimado se publica sólo como estimación de OpenCode con su fuente; Phoenix
  puede mostrar el suyo y la vista de Phoenix lo distingue por su propio lado.

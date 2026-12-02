# Acciones, esperas y fallos explorables en la traza proyectada

Implementa [#55](https://github.com/pablotecat/evagentic-flow/issues/55) de la serie de telemetría
local de «Flujo en Proyecto»: abrir desde la webapp una traza delegada y explorar sus pasos de
modelo, intentos de herramienta, usos observados de skills, esperas y subejecuciones, conservando
el contexto del gasto sin inventar atribuciones. Extiende la proyección de
[ADR 0014](0014-exportacion-manual-a-phoenix-local.md) con el desglose de acciones por sesión que
aquella dejó fuera deliberadamente; no toca el transporte OTLP, la acreditación GraphQL ni los
reintentos (issue #57), y tampoco el cálculo del intervalo al primer fragmento (issue #56).

## Decisiones

- **Spans de acción con relación acreditada.** La proyección añade spans `tool-attempt` (kind
  OpenInference `TOOL`) y `wait` (kind `CHAIN`) colgados del span de la sesión acreditada de su
  acción, con los identificadores opacos por hash de siempre. Igual que las sesiones, una acción
  de una sesión sin span emitido no cuelga de un padre inventado: se contabiliza como referencia
  huérfana (`evagentic.orphaned_references`). Los intervalos proceden sólo del runtime observado:
  intentos de `calledAt` a `endedAt` (llamada a desenlace terminal, `sourceTime`, el mismo
  recorrido que `--tools` del lector) y esperas del `requested` al `replied`/`cancelled`. Los
  intervalos válidos de acciones extienden la envolvente de ejecución igual que los pasos.
- **Fallo recuperado e intento sin desenlace como casos distintos.** Cada intento con intervalo
  válido es un span propio con su desenlace (`evagentic.outcome` `success`/`error`, código de
  estado 1/2): un fallo recuperado se ve como un intento con error seguido de otro posterior con
  éxito, cada uno con identidad independiente, sin agrupar reintentos por nombre, argumentos ni
  proximidad. Un intento sin desenlace observado no tiene extremo terminal y no se emite: la
  sesión lo conserva contado en `evagentic.tool_attempts_not_observed`, junto a
  `evagentic.tool_attempts_success` y `evagentic.tool_attempts_error` (los tres publicados con
  ceros reales cuando hay intentos, porque son recuentos de la evidencia, no ausencias). No se
  publica una tasa de fallos: quien derive una en Phoenix tiene al lado el número de intentos
  que quedan fuera de su denominador. La vista de herramientas de la webapp muestra el mismo
  desglose con el aviso explícito de que no hay tasa y de qué queda fuera del denominador.
- **Esperas cerradas frente a abiertas.** Sólo es span la espera con ambos extremos observados.
  Una espera abierta (inicio observado, fin no) no puede ser un span OTLP sin inventar un fin
  conforme a ADR 0014: se difunde como contador `evagentic.open_waits` de su sesión; una espera
  sin inicio observado no se puede posicionar y se cuenta como
  `evagentic.waits_without_observed_start`. La proyección no suma ramas solapadas, no fabrica
  duración global ni percentiles, y ningún intervalo abierto entra en ellos. Lo que Phoenix
  agregue después en sus vistas propias es cálculo suyo: la proyección no envía tales totales ni
  finge paridad con la fidelidad de la webapp, que conserva esperas abiertas y cerradas
  distinguibles en la línea temporal.
- **Alcance de los intentos heredado del lector.** El desglose de intentos sigue el contrato de la
  traza de #31: `--tools` es por sesión, así que la exportación de una ejecución proyecta los
  intentos de su sesión raíz y no los de los descendientes, mientras pasos, esperas y sesiones
  cubren el árbol acreditado. Es la misma asimetría que la vista de herramientas de la webapp,
  no una atribución nueva.
- **Sin atribución de consumo ni tasa de guardrails.** Los spans de acción no llevan tokens ni
  coste: el consumo observado sigue publicándose sólo a nivel de paso de modelo (ADR 0013, ADR
  0014) y ningún intento, herramienta o skill recibe consumo repartido. Un bloqueo de contenido
  observado sigue siendo el valor `evagentic.finish` (`content-filter`) de un paso: no se
  convierte en tasa de guardrails ni en resultado de evaluación.
- **Skills observadas, no disponibles.** Las activaciones y cargas observadas permanecen como
  etiquetas de lista cerrada por sesión (`evagentic.skills_observed`, ya en ADR 0014); sus usos
  no tienen intervalo del runtime observable y no se proyectan como spans. Las skills
  disponibles y las definiciones y entorno del registro siguen fuera de la exportación: son
  lecturas posteriores al hecho, no fotos históricas.
- **Sólo metadatos autorizados por #52.** De cada acción se copia clase, relación, desenlace de
  vocabulario cerrado, etiqueta de herramienta si está en la lista cerrada y contadores; nada
  de contenido, argumentos, resultados, errores en texto libre, rutas ni identificadores crudos
  del runtime. La webapp conserva el detalle fiel por acción (identidad, evidencia, entradas y
  resultados autorizados): la proyección no sustituye la evidencia, la resume.

## Frontera de pruebas

- `test/phoenix.test.mjs` añade, sobre fixtures sintéticos del contrato del lector: emisión de
  spans `tool-attempt` y `wait` con desenlace, timestamps y padre por sesión; distinción entre
  fallo recuperado (error seguido de éxito, spans distintos) e intento sin desenlace (sin span,
  contado); esperas cerradas emitidas y abiertas o sin inicio sólo contadas; vocabularios
  cerrados que filtran desenlaces, clases de espera y etiquetas de herramienta no reconocidas;
  ausencia de atributos de consumo en los spans de acción y de contenido o identificadores
  crudos en la carga; determinismo repetida la proyección.
- `test/webapp.test.mjs` añade una prueba con instancia real aislada y proveedor sintético contra
  el receptor local: ejecución con fallo recuperado y ejecución con esperas (pregunta de la raíz y
  delegado con permiso `ask` respondido desde la app), exportadas manualmente y contrastadas con
  el lector independiente —intentos emitidos por intervalo, desenlace y timestamps, esperas con
  ambos extremos, contadores por sesión, esperas del permiso del delegado cerradas con
  `replied`—, sin consumos atribuidos, sin secretos ni identificadores crudos en la carga, y con
  diario y tráfico sintético inalterados. La regresión de exportación de #54 se mantiene.
- `test/browser-ui.test.mjs` comprueba en la vista de herramientas el resumen de desenlaces con
  los intentos sin desenlace explícitamente fuera del denominador y la ausencia de tasa.
- `test/support/phoenix-receiver.mjs` (verificador estructural independiente) y el arnés
  `test/phoenix-real.test.mjs` amplían sus listas cerradas con los nuevos nombres de span,
  atributos y kinds (`tool-attempt` → `tool`, `wait` → `chain`), sin acoplar las aserciones a
  `webapp/phoenix.mjs`.

## Límites

- **Phoenix no representa la semántica abierta.** Ni la espera abierta ni el intento sin
  desenlace existen como spans (exigen fin observado): sólo son contadores por sesión. Es un
  límite declarado, no una paridad simulada; la fuente fiel es la webapp.
- **Los intervalos de intentos son llamada→terminal.** No miden tiempo del proveedor ni colas
  internas del runtime; el intervalo al primer fragmento sigue en su issue (#56).
- **La validación con Phoenix real queda pendiente del orquestador.** Los nuevos spans se
  acreditan offline y contra el receptor local; la instancia Phoenix real preparada para #54 no
  se usa desde este corte y la prueba opt-in (`test/phoenix-real.test.mjs`) queda actualizada
  pero sin ejecutar aquí.
- Lo que Phoenix muestre como duraciones, agregados o percentiles derivados en sus vistas es
  cálculo suyo sobre los spans enviados; la proyección no envía totales ni controla esas
  derivaciones.

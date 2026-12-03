# Acciones, esperas y fallos explorables en la traza proyectada

Implementa [#55](https://github.com/pablotecat/evagentic-flow/issues/55) de la serie de telemetría
local de «Flujo en Proyecto»: abrir desde la webapp una traza delegada y explorar sus pasos de
modelo, intentos de herramienta, usos observados de skills, esperas y subejecuciones, conservando
el contexto del gasto sin inventar atribuciones. Extiende la proyección de
[ADR 0014](0014-exportacion-manual-a-phoenix-local.md) con el desglose de acciones por sesión que
aquella dejó fuera deliberadamente; no toca el transporte OTLP, la acreditación GraphQL ni los
reintentos (issue #57), y tampoco el cálculo del intervalo al primer fragmento (issue #56).

## Decisiones

- **Spans de acción con relación e identidad acreditadas.** La proyección añade spans
  `tool-attempt` (kind OpenInference `TOOL`) y `wait` (kind `CHAIN`) colgados del span de la sesión
  acreditada de su acción, con los identificadores opacos por hash de siempre. Igual que las
  sesiones, una acción sin sesión emitida, o cuya identidad sea insuficiente (`tool-attempt` sin
  `messageID`/`callID`, `wait` sin `requestID`/`kind`, o `model-step` sin `messageID`), no inventa
  filiación ni identificador sintético: se omite su span y se contabiliza en
  `evagentic.orphaned_references`. Del mismo modo, una sesión `delegation-call-observed` sólo
  enlaza a `parentSpanId` cuando tiene un único `parentSessionID` delegado no ambiguo, coherente con
  `observedParents` (si existen) y presente entre las sesiones emitidas; si el padre es ambiguo o
  `parent-observed-call-unknown`, queda sin `parentSpanId` inventado. Los intervalos proceden sólo
  del runtime observado: intentos de `calledAt` a `endedAt` (llamada a desenlace terminal,
  `sourceTime`) y esperas del `requested` al `replied`/`cancelled`. Los intervalos válidos de
  acciones extienden la envolvente de ejecución igual que los pasos.
- **Fallo recuperado e intento sin desenlace como casos distintos.** Cada intento con intervalo e
  identidad válidos es un span propio con su desenlace (`evagentic.outcome` `success`/`error`,
  código de estado 1/2): un fallo recuperado se ve como un intento con error seguido de otro
  posterior con éxito, cada uno con identidad independiente, sin agrupar reintentos por nombre,
  argumentos ni proximidad. Un intento sin desenlace observado no tiene extremo terminal y no se
  emite: la sesión lo conserva contado en `evagentic.tool_attempts_not_observed`, junto a
  `evagentic.tool_attempts_success` y `evagentic.tool_attempts_error` (los tres publicados con
  ceros reales cuando hay intentos, porque son recuentos de la evidencia, no ausencias). No se
  publica una tasa de fallos: quien derive una en Phoenix tiene al lado el número de intentos
  que quedan fuera de su denominador. La vista de herramientas de la webapp muestra el mismo
  desglose con el aviso explícito de que no hay tasa y de qué queda fuera del denominador.
- **Esperas cerradas frente a abiertas e inválidas.** Sólo es span la espera con ambos extremos
  observados válidos e identidad suficiente. Una espera abierta (inicio observado, sin `endedAt` ni
  desenlace terminal `replied`/`cancelled`) no puede ser un span OTLP sin inventar un fin conforme
  a ADR 0014: se difunde como contador `evagentic.open_waits` de su sesión. Una espera cerrada o con
  fin inválido/invertido (`endedAt < startedAt`, fin no válido o desenlace cerrado sin fin válido)
  se separa explícitamente de las esperas abiertas y se cuenta en
  `evagentic.waits_without_valid_interval` (nunca en `evagentic.open_waits`). Una espera sin inicio
  observado se cuenta en `evagentic.waits_without_observed_start`. La proyección no suma ramas
  solapadas, no fabrica duración global ni percentiles, y ningún intervalo abierto entra en ellos.
  Lo que Phoenix agregue después en sus vistas propias es cálculo suyo: la proyección no envía tales
  totales ni finge paridad con la fidelidad de la webapp, que conserva esperas abiertas y cerradas
  distinguibles en la línea temporal.
- **Intentos de herramienta del árbol acreditado desde `--metrics`, sin alterar la pestaña web.**
  El lector independiente (`scripts/inspect.mjs`) ya emite `diagnostic.tool-attempt` para todo el
  árbol acreditado en `--metrics` (mientras `--tools` selecciona sólo la sesión consultada). Para la
  exportación a Phoenix, `webapp/evidence.mjs` expone una proyección cerrada
  (`readTreeToolAttempts`, reutilizando la caché de `--metrics`) que conserva únicamente metadatos
  estructurales (`sessionID`, `messageID`, `callID`, `toolName`, `outcome`, `calledAt`, `endedAt`)
  sin argumentos, entradas, resultados ni errores. Así se exportan los intentos y
  `evagentic.tools_observed` de la raíz y de los hijos acreditados (incluidos los
  `parent-observed-call-unknown` bajo su propia sesión), manteniendo intacto el alcance por sesión
  de `GET /api/executions/:id/trace` y de la pestaña de herramientas de la webapp.
- **Sin atribución de consumo ni tasa de guardrails.** Los spans de acción no llevan tokens ni
  coste: el consumo observado sigue publicándose sólo a nivel de paso de modelo (ADR 0013, ADR
  0014) y ningún intento, herramienta o skill recibe consumo repartido. Un bloqueo de contenido
  observado sigue siendo el valor `evagentic.finish` (`content-filter`) de un paso: no se
  convierte en tasa de guardrails ni en resultado de evaluación.
- **Skills observadas, no disponibles ni admitidas.** Las activaciones y cargas observadas
  permanecen como etiquetas de lista cerrada por sesión (`evagentic.skills_observed`, ya en ADR
  0014); sus usos no tienen intervalo del runtime observable y no se proyectan como spans. Las
  skills disponibles (`availability`), admitidas sin activación observada (`admitted-skill`),
  definiciones y entorno del registro siguen fuera de la exportación.
- **Sólo metadatos autorizados por #52.** De cada acción se copia clase, relación, desenlace de
  vocabulario cerrado, etiqueta de herramienta si está en la lista cerrada y contadores; nada
  de contenido, argumentos, resultados, errores en texto libre, rutas ni identificadores crudos
  del runtime. La webapp conserva el detalle fiel por acción (identidad, evidencia, entradas y
  resultados autorizados): la proyección no sustituye la evidencia, la resume.

## Frontera de pruebas

- `test/evidence.test.mjs`: comprueba que `readTreeToolAttempts` proyecta en formato cerrado los
  `diagnostic.tool-attempt` de todo el árbol acreditado desde `--metrics` (excluyendo sesiones
  ajenas y todo contenido de entrada/salida) sin cambiar el alcance por sesión de `readTrace`.
- `test/phoenix.test.mjs`: sobre fixtures sintéticos del contrato del lector, comprueba emisión de
  spans `tool-attempt` (raíz e hijos) y `wait` con desenlace, timestamps y padre por sesión;
  distinción entre fallo recuperado (error seguido de éxito, spans distintos) e intento sin
  desenlace (sin span, contado); separación entre espera cerrada, espera abierta (`open_waits`),
  espera cerrada/invertida (`waits_without_valid_interval`, nunca abierta) y espera sin inicio
  (`waits_without_observed_start`); ausencia de filiación inventada ante padre ambiguo, conflicto
  con `observedParents`, `parent-observed-call-unknown` o identidad de acción insuficiente;
  skills observadas frente a disponibles/admitidas no observadas; `finish: 'content-filter'` sin
  tasa de guardrails ni atributos de evaluación; vocabularios cerrados y determinismo.
- `test/webapp.test.mjs`: contra instancia aislada real y receptor local:
  - ejecución con fallo recuperado y ejecución con esperas (`form` en raíz y `permission` `ask` en
    hijo) contrastadas con `--metrics` sin cambiar el alcance por sesión de la pestaña web;
  - delegación concurrente (`SYNTHETIC_TREE_ROOT`, ramas solapadas y nieto) combinada con hijos
    `parent-observed-call-unknown` sin `parentSpanId` inventado, herramientas de hijos (`subagent` y
    `synthetic_actions_inspect` recuperada) exportadas desde `--metrics`, y skill observada
    (`transformed`) frente a disponibles no observadas (`unused`, `observed`);
  - preservación de la regresión de exportación de #54, ausencia de consumo atribuido a acciones,
    ausencia de contenido/secretos/identificadores crudos y diario/tráfico inalterados.
- `test/browser-ui.test.mjs`: comprueba en la vista de herramientas el resumen de desenlaces con
  los intentos sin desenlace explícitamente fuera del denominador y la ausencia de tasa.
- `test/support/phoenix-receiver.mjs` y `test/phoenix-real.test.mjs` (opt-in con
  `EVAGENTIC_PHOENIX_REAL_URL`): amplían las listas cerradas independientes (`tool-attempt` →
  `tool`, `wait` → `chain`, `evagentic.waits_without_valid_interval`) y añaden una prueba real
  opt-in de #55 que acredita en GraphQL y en el visor de Phoenix las acciones (`tool-attempt`
  recuperada en hijo), esperas (`form` y `permission`), relaciones (`view-root` y
  `parent-observed-call-unknown` sin padre inventado) y ausencia de contenido, manteniendo intactas
  las dos pruebas de regresión de #54.

## Límites, cobertura verdadera y seguimientos

- **Semánticas no representables en Phoenix:**
  - Las esperas abiertas y los intentos sin desenlace observado carecen de fin válido del runtime y
    no existen como spans OTLP; sólo se conservan como contadores por sesión (`open_waits`,
    `tool_attempts_not_observed`, `tool_attempts_without_valid_interval`).
  - Las esperas cerradas con fin inválido/invertido (`waits_without_valid_interval`) y las acciones
    con identidad insuficiente o padre ambiguo (`orphaned_references`) no se materializan como spans
    ni relaciones causales.
  - Los usos observados de skills no tienen intervalo del runtime en la captura y se exportan sólo
    como etiquetas por sesión (`evagentic.skills_observed`), no como spans ni con consumo atribuido.
  - Los totales, duraciones globales, tasas de fallos o percentiles que Phoenix muestre en sus
    vistas son derivaciones propias del visor sobre los spans recibidos: la proyección no suma ramas
    solapadas, no incluye intervalos abiertos ni publica tasas de fallos o guardrails. La fuente
    fiel para intervalos abiertos, contenido autorizado y detalle forense sigue siendo la webapp.
  - **Envolvente parcial de sesión (#61, opción conservadora A):** cuando una sesión carece de
    intervalo de ejecución acreditado (`session.execution.started`/terminal), su span `session`
    conserva la envolvente parcial formada sólo por sus pasos de modelo observados (`model-step`),
    sin estirarla para cubrir acciones posteriores, sin inventar extremos ni sumar ramas
    concurrentes, y sin añadir atributos ni nombres de span nuevos. Las acciones válidas
    (`tool-attempt`, `wait`) de esa sesión conservan sus propios tiempos observados y pueden quedar
    fuera de esa envolvente parcial (extendiendo sólo la envolvente `execution`). Dado que Phoenix
    deriva `end − start` de forma genérica sin expresar acreditación temporal según fuente, la
    latencia derivada del span `session` **no acredita la duración total de la sesión**; la fuente
    fiel sigue siendo el lector y la webapp (documentado también en
    [`docs/metrics-inventory.md`](../metrics-inventory.md)).
- **Cobertura verdadera en este corte:**
  - Verificado con pruebas automatizadas offline y contra instancia OpenCode aislada + receptor
    local: proyección cerrada de árbol desde `--metrics`, delegación concurrente real + hijos
    `parent-observed-call-unknown`, herramientas de hijos, skills observadas vs disponibles/admitidas,
    separación de esperas abiertas/cerradas/inválidas, rechazo de filiación ambigua o identidad
    insuficiente, `content-filter` sin tasa de guardrails/evaluación, envolvente parcial de sesión
    sin intervalo acreditado con acciones posteriores fuera de la envolvente (#61), y UI de
    herramientas.
  - La prueba opt-in contra Phoenix real (`test/phoenix-real.test.mjs`) queda preparada y verificada
    en sintaxis/carga (omitida sin `EVAGENTIC_PHOENIX_REAL_URL`), pendiente de ejecución por el
    orquestador contra la instancia local dedicada.
- **Seguimientos no bloqueantes:**
  - **#56:** cálculo y contraste del intervalo al primer fragmento (`providerBodyMs` /
    `time_to_first_fragment_ms`), intacto en este corte.
  - **#57:** transporte OTLP, reintentos, reenvío idempotente y comportamiento tras reinicios (deja
    reservado el número ADR 0015 para esa issue).
  - **#61:** cerrado por opción conservadora A (documental y regresión): se conserva la proyección
    y relaciones existentes sin nuevos atributos ni cambios en la verificación de #57, documentando
    arriba y en [`docs/metrics-inventory.md`](../metrics-inventory.md) la envolvente parcial basada
    en pasos observados, que las acciones posteriores conservan sus propios tiempos fuera de ella y
    que la latencia derivada de Phoenix no acredita la duración total de la sesión.

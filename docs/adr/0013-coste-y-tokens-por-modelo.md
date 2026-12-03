# Coste estimado y tokens por modelo en la traza

Implementa el corte vertical de [#53](https://github.com/pablotecat/evagentic-flow/issues/53)
de [#24](https://github.com/pablotecat/evagentic-flow/issues/24): en el detalle de una
ejecución, ver el coste estimado en USD y los tokens conocidos por proveedor y modelo, e
identificar qué pasos componen cada cifra, sin depender de Phoenix (el alcance de copia de
[#52](https://github.com/pablotecat/evagentic-flow/issues/52) no es prerrequisito). No
sustituye las decisiones del
[ADR 0010](0010-webapp-local-ejecucion-simple.md): las conserva y las extiende.

## Decisiones

- **Agregado derivado de las filas públicas del lector.** La vista de métricas de la traza
  (`GET /api/executions/{id}/trace`, ya existente) añade `metrics.models`: un grupo por
  `providerID/id` distinto observado en el campo público `model` de los pasos, más un grupo
  aparte para el modelo desconocido (`null`). El agregado se calcula en el servidor
  exclusivamente sobre las filas `diagnostic.model-step` del mismo modo `--metrics` del lector
  independiente que ya alimenta la respuesta: no se relee la captura, no se recalcula ninguna
  proyección distinta y el índice persistente no guarda contenido nuevo. Cada grupo expone las
  sumas por categoría (entrada, salida, razonamiento, caché lectura/escritura) y de coste, con
  cuántos pasos componen cada cifra, cuántos quedaron sin consumo informado, los ambiguos
  excluidos y los fallidos con consumo observado, además de la referencia por índice a cada
  paso de `metrics.steps` para identificarlo. Una categoría sin observaciones de
  `metrics.models[].tokens` permanece `null`, nunca cero, y el tipo del contrato de la
  respuesta lo declara así, alineado con el resto de la proyección (atributo omitido, no
  cero).
- **Rotulado conservador.** El coste agrupado hereda el rotulo de estimación del runtime —
  «estimación de OpenCode, no una factura ni una medición verificada del proveedor»— y los
  tokens, el de «tokens normalizados que informa el runtime de OpenCode», igual que la vista
  por paso. La suma de ceros informados sigue siendo un cero observado; una ausencia nunca se
  imprime como cero. El coste se presenta en toda la vista de métricas con un formato
  compartido que no muestra el ruido de la aritmética binaria como precisión de la estimación
  (la suma sintética de 0,05 + 0,01 USD se muestra 0,06 USD), no presenta como cero un
  positivo menor que 0,0000005 USD y distingue siempre el cero informado de la ausencia
  («desconocido»); el recorte es sólo de presentación, la respuesta de la API conserva la
  suma bruta.
- **Sólo el resultado único observado del paso se agrega.** Las sumas leen únicamente el
  consumo publicado a nivel de paso por su único resultado observado, nunca los despachos, los
  reintentos ni los resultados adicionales: si el paso tiene varios resultados sin colapsar,
  es ambiguo y su consumo no se suma. Los acumulados de sesión (`session.usage.updated`) y la
  compactación no se mezclan con los pasos: siguen publicándose como mediciones adicionales y
  fuera del agregado por modelo.
- **Exclusiones y conservaciones explícitas.** Un paso con desenlace ambiguo (resultados
  múltiples sin colapsar) queda excluido del agregado y contado aparte con su motivo; un paso
  fallido conserva su consumo observado en las sumas y se contabiliza como «fallido con consumo
  observado»; un paso sin consumo informado se cuenta como ausencia, no como cero. El modelo
  desconocido (despacho sin medición o modelos de despacho contradictorios) forma su propio
  grupo al final, sin contaminar las cifras de los modelos conocidos.
- **Alcance heredado.** El agrupamiento respeta el alcance de la consulta (`?session=`) igual
  que el resto de la traza: las cifras por modelo del subárbol seleccionado no mezclan sesiones
  ajenas a ese alcance.

## Frontera de pruebas

- `test/webapp.test.mjs` añade dos pruebas para #53:
  - Una ejecución en instancia real de OpenCode con dos modelos sintéticos (el agente delegado
    configura un segundo modelo con tarifa propia) cuyos pasos informan tokens y coste; contraste
    de `metrics.models` con el lector independiente `--metrics` en proceso aparte — agrupación,
    orden con desconocido al final, sumas por categoría y coste, recuentos y referencias por
    índice — y verificación de que ambos modelos exponen cifras observadas.
  - Una prueba determinista de la proyección real backend (`startApp` + `GET /api/executions/{id}/trace`
    y `?session=` contrastado con `scripts/inspect.mjs --metrics`) sobre un diario JSONL sintético
    válido v1 en directorio temporal aislado: modelo desconocido (despacho omitido y modelos de
    despacho contradictorios), paso ambiguo excluido, pasos fallidos (con tokens y coste, sólo con
    tokens, y sin consumo), ausente vs cero informado vs coste positivo `< 5e-7`, exclusión de
    acumulados de sesión, compactación y reintentos/despachos duplicados, y reencuadre acreditado
    al subárbol de una sesión hija (rechazando sesiones ajenas con 404).
- `test/browser-ui.test.mjs` añade #53: render puro con fixtures de la frontera pública
  `/api/executions/{id}/trace` — modelos ordenados y desconocido aparte, ausencia agregada
  (todos los campos en «desconocido»), cero informado frente a coste positivo `< 5e-7` sin
  redondear a cero, paso ambiguo excluido, composición separando cobertura de tokens y coste de
  forma independiente (incluido el papel de pasos fallidos), rótulos de estimación de OpenCode y
  tokens normalizados, exclusión de columnas dinámicas ajenas al agregado v1 y no mezcla de
  acumulados de sesión ni compactación.
- El seguimiento [#59](https://github.com/pablotecat/evagentic-flow/issues/59) añade pruebas en
  ambas fronteras sobre la presentación y el contrato del coste agregado: en el backend
  (`test/webapp.test.mjs`), la suma decimal sintética (0,05 + 0,01 USD) devuelta sin redondear,
  un coste positivo menor que 0,0000005 USD, el cero informado distinto de la ausencia
  (`tokens.value` y `costUSD.value` en `null`) y la conservación de la inclusión de pasos, los
  denominadores independientes y los valores y referencias de la evidencia original; en la
  frontera UI (`test/browser-ui.test.mjs`), la presentación compartida sin ruido binario
  (`0.06 USD`), positivos pequeños (`< 5e-7` y extremos representables hasta `Number.MIN_VALUE`)
  sin redondear a cero, el cero informado distinto de la ausencia, y las categorías `null` de
  `metrics.models[].tokens` (contrato tipado) sin ceros fabricados.
- El proveedor HTTP sintético (`postman/mocks/synthetic-model/default.js`) admite el segundo
  identificador de modelo (eco del modelo solicitado en la respuesta) y una rama de delegación
  con uso informado por hijo, marcador `SYNTHETIC_USAGE_TREE`; `test/support/instance.mjs` expone
  la opción `secondaryModel` para configurar ese modelo secundario con su tarifa. Ningún flujo
  existente cambia.

## Límites

- El agregado por modelo no descompone los pasos de un modelo por agente ni por sesión: es la
  cifra del modelo en el alcance consultado; el desglose fino sigue en la tabla por paso.
- El contrato de agregado v1 cubre las cinco categorías base de tokens (entrada, salida,
  razonamiento, caché lectura y caché escritura) y tolera objetos de tokens parciales sin
  fabricar ceros: una categoría sin observaciones es `null` en `metrics.models[].tokens`,
  también en el tipo del contrato de la respuesta de la webapp.
- El coste del runtime sólo existe cuando el proveedor informa uso y el modelo tiene tarifa
  configurada; sin tarifa el coste de ese modelo permanece ausente, no cero, aunque los tokens
  se sumen.
- La instancia real de OpenCode ejercita la paridad con el lector independiente, dos modelos y
  tarifas distintas; los escenarios no deterministas en runtime (modelo desconocido, paso ambiguo,
  consumo fallido parcial o conservado, ausencia agregada, cero informado, importe `< 5e-7`,
  exclusión de acumulados/compactación y reencuadre) se prueban en el backend real sobre un diario
  JSONL sintético controlado y en la frontera UI con fixtures.

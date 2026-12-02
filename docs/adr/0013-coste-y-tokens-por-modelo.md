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
  paso de `metrics.steps` para identificarlo.
- **Rotulado conservador.** El coste agrupado hereda el rotulo de estimación del runtime —
  «estimación de OpenCode, no una factura ni una medición verificada del proveedor»— y los
  tokens, el de «tokens normalizados que informa el runtime de OpenCode», igual que la vista
  por paso. La suma de ceros informados sigue siendo un cero observado; una ausencia nunca se
  imprime como cero.
- **Sólo el resultado por paso se agrega.** Las sumas leen únicamente el consumo publicado a
  nivel de paso (su primer resultado observado), nunca los despachos, los reintentos ni los
  resultados adicionales: esas acciones relacionadas no duplican categorías ni consumo. Los
  acumulados de sesión (`session.usage.updated`) y la compactación no se mezclan con los pasos:
  siguen publicándose como mediciones adicionales y fuera del agregado por modelo.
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

- `test/webapp.test.mjs` añade #53: una ejecución real con dos modelos sintéticos (el agente
  delegado configura un segundo modelo con tarifa propia) cuyos pasos informan tokens y coste;
  contraste de `metrics.models` con el lector independiente `--metrics` en proceso aparte —
  agrupación, orden con desconocido al final, sumas por categoría y coste, recuentos y
  referencias por índice — y verificación de que ambos modelos exponen cifras observadas.
- `test/browser-ui.test.mjs` añade #53: render puro con fixtures de la frontera pública
  `/api/executions/{id}/trace` — dos modelos y un desconocido aparte, ausencia distinta de
  cero informado, paso ambiguo excluido, paso fallido con consumo observado conservado,
  composición identificable por mensaje con su papel en el agregado, rótulos de estimación de
  OpenCode y tokens normalizados, y acumulados de sesión/compactación sin mezclar.
- El proveedor HTTP sintético (`postman/mocks/synthetic-model/default.js`) admite el segundo
  identificador de modelo y una rama de delegación con uso informado por hijo, marcador
  `SYNTHETIC_USAGE_TREE`; `test/support/instance.mjs` expone la opción `secondaryModel` para
  configurar ese modelo secundario con su tarifa. Ningún flujo existente cambia.

## Límites

- El agregado por modelo no descompone los pasos de un modelo por agente ni por sesión: es la
  cifra del modelo en el alcance consultado; el desglose fino sigue en la tabla por paso.
- El coste del runtime sólo existe cuando el proveedor informa uso y el modelo tiene tarifa
  configurada; sin tarifa el coste de ese modelo permanece ausente, no cero, aunque los tokens
  se sumen.
- La ausencia determinista de consumo (paso abierto o sin medición del proveedor) no siempre es
  reproducible en la instancia real: esa distinción se comprueba en la frontera UI con
  fixtures, mientras la instancia real ejercita paridad, dos modelos, consumo fallido conservado
  y tarifas distintas.

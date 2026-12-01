# Provider Wire

Classifies how `OllamaProvider.read` interprets one parsed `/api/chat` NDJSON record.

## Reading

- Each row concludes `verdict` and `disposition` from the wire fields `error`, `model`, `done`, and `reason`.
- Blank condition cells admit every value along that axis.

## Axes

| column      | part      | from                                                            |
| ----------- | --------- | --------------------------------------------------------------- |
| error       | condition | Record `error` field (`present`, `absent`)                      |
| model       | condition | Record `model` field (`match`, `mismatch`, `absent`)            |
| done        | condition | Boolean `done` completion flag (`true`, `false`)                |
| reason      | condition | Record `done_reason` field (`load`, `length`, `stop`, `absent`) |
| verdict     | outcome   | Whether reading returns or throws (`accept`, `refuse`)          |
| disposition | outcome   | Exact increment or refusal class                                |

## Rules

| id              | error   | model           | done  | reason         | verdict | disposition    | why                                                                                | state |
| --------------- | ------- | --------------- | ----- | -------------- | ------- | -------------- | ---------------------------------------------------------------------------------- | ----- |
| provider-wire-1 | present |                 |       |                | refuse  | daemon-error   | A present in-band error refuses reading immediately.                               | holds |
| provider-wire-2 | absent  | mismatch        |       |                | refuse  | model-mismatch | Once error is absent, a foreign model tag is rejected.                             | holds |
| provider-wire-3 | absent  | match \| absent | true  | load           | refuse  | model-load     | A done record carrying reason load refuses because no turn ran.                    | holds |
| provider-wire-4 | absent  | match \| absent | true  | length         | accept  | truncated      | A done record carrying reason length accepts the increment and marks it truncated. | holds |
| provider-wire-5 | absent  | match \| absent | true  | stop \| absent | accept  | complete       | A done record carrying stop or no reason finishes the turn cleanly.                | holds |
| provider-wire-6 | absent  | match \| absent | false |                | accept  | delta          | When done is false, reading emits an open delta.                                   | holds |

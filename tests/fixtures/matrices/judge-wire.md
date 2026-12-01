# Judge Wire

Classifies how `OllamaJudge.read` decodes one raw `/api/generate` response against a request.

## Reading

- Each row concludes `outcome` and error `code` from `questions`, `done`, `model`, `logprobs`, `tokens`, and `labels`.
- Blank condition cells admit every value along that axis.

## Axes

| column    | part      | from                                                       |
| --------- | --------- | ---------------------------------------------------------- |
| questions | condition | Request question entry count (`one`, `many`)               |
| done      | condition | Response `done` completion flag (`true`, `false`)          |
| model     | condition | Response `model` tag (`match`, `mismatch`, `absent`)       |
| logprobs  | condition | First-position `logprobs` structure (`valid`, `malformed`) |
| tokens    | condition | Candidate token uniqueness (`unique`, `repeated`)          |
| labels    | condition | Candidate label coverage (`complete`, `missing`)           |
| outcome   | outcome   | Decoded result kind (`answer`, `refusal`, `throws`)        |
| code      | outcome   | Thrown `JudgeError` code or `ok`                           |

## Rules

| id           | questions | done  | model           | logprobs  | tokens   | labels   | outcome | code     | why                                                                               | state |
| ------------ | --------- | ----- | --------------- | --------- | -------- | -------- | ------- | -------- | --------------------------------------------------------------------------------- | ----- |
| judge-wire-1 | many      |       |                 |           |          |          | throws  | PROTOCOL | Multiple questions violate the single-question raw read contract.                 | holds |
| judge-wire-2 | one       | false |                 |           |          |          | throws  | PROTOCOL | With one question, an uncompleted done flag throws immediately.                   | holds |
| judge-wire-3 | one       | true  | mismatch        |           |          |          | throws  | PROTOCOL | With one done response, a foreign model tag throws immediately.                   | holds |
| judge-wire-4 | one       | true  | match \| absent | malformed |          |          | throws  | PROTOCOL | Once model matches or is omitted, malformed logprobs fail with a protocol error.  | holds |
| judge-wire-5 | one       | true  | match \| absent | valid     | repeated |          | refusal | ok       | Valid logprobs containing repeated tokens resolve to a refusal listing every key. | holds |
| judge-wire-6 | one       | true  | match \| absent | valid     | unique   | missing  | refusal | ok       | Unique logprobs missing a candidate label resolve to a partial refusal.           | holds |
| judge-wire-7 | one       | true  | match \| absent | valid     | unique   | complete | answer  | ok       | Complete unique logprobs for one done response produce a calibrated answer.       | holds |

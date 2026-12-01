# Daemon Lifecycle

Tracks the caller-driven lifecycle transitions and outcomes of an `OllamaDaemon` session.

## Reading

- Each row concludes `to` and `outcome` for one current `from` state, caller `event`, and optional `signal` guard.
- A row whose `signal` cell is blank applies across both signal states.

## Axes

| column  | part      | from                                                                |
| ------- | --------- | ------------------------------------------------------------------- |
| from    | condition | Current lifecycle state (`idle`, `running`, `stopped`, `destroyed`) |
| event   | condition | Caller action (`start`, `unload`, `stop`, `destroy`)                |
| signal  | condition | Pre-call `AbortSignal` state (`clear`, `aborted`)                   |
| to      | outcome   | Next lifecycle state                                                |
| outcome | outcome   | Call disposition (`accepted`, `refused`, `aborted`)                 |

## Transitions

| id                  | from      | event   | signal  | to        | outcome  | why                                                               | state |
| ------------------- | --------- | ------- | ------- | --------- | -------- | ----------------------------------------------------------------- | ----- |
| daemon-lifecycle-1  | idle      | start   | clear   | running   | accepted | A clear signal lets startup spawn, verify, and record identity.   | holds |
| daemon-lifecycle-2  | idle      | start   | aborted | idle      | aborted  | An aborted signal rejects before spawn without stopping reuse.    | holds |
| daemon-lifecycle-3  | idle      | unload  |         | idle      | refused  | Unload requires a verified running daemon.                        | holds |
| daemon-lifecycle-4  | idle      | stop    |         | stopped   | accepted | Stopping before launch seals the session permanently.             | holds |
| daemon-lifecycle-5  | idle      | destroy |         | destroyed | accepted | Destroying before launch stops the session and closes events.     | holds |
| daemon-lifecycle-6  | running   | start   |         | running   | accepted | Starting while verified returns the shared startup identity.      | holds |
| daemon-lifecycle-7  | running   | unload  |         | running   | accepted | Unload posts keep-alive zero per model and remains running.       | holds |
| daemon-lifecycle-8  | running   | stop    |         | stopped   | accepted | Stopping tears down the owned daemon tree and verifies digest.    | holds |
| daemon-lifecycle-9  | running   | destroy |         | destroyed | accepted | Destroying while running stops the daemon tree and closes events. | holds |
| daemon-lifecycle-10 | stopped   | start   |         | stopped   | refused  | A stopped session refuses restart.                                | holds |
| daemon-lifecycle-11 | stopped   | unload  |         | stopped   | refused  | A stopped session refuses maintenance.                            | holds |
| daemon-lifecycle-12 | stopped   | stop    |         | stopped   | accepted | Repeated stop shares the original cleanup barrier.                | holds |
| daemon-lifecycle-13 | stopped   | destroy |         | destroyed | accepted | Destroying after stop closes the observation emitter.             | holds |
| daemon-lifecycle-14 | destroyed | start   |         | destroyed | refused  | A destroyed session refuses restart.                              | holds |
| daemon-lifecycle-15 | destroyed | unload  |         | destroyed | refused  | A destroyed session refuses maintenance.                          | holds |
| daemon-lifecycle-16 | destroyed | stop    |         | destroyed | accepted | Stopping after destroy shares the original cleanup barrier.       | holds |
| daemon-lifecycle-17 | destroyed | destroy |         | destroyed | accepted | Repeated destroy shares the original teardown promise.            | holds |

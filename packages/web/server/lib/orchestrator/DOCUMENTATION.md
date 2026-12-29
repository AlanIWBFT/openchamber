# Orchestrator storage

`database.ts` owns `<dataDir>/openchamber.sqlite` on the server. Watch,
lead history and Squad open separate connections lazily and close only their
own connection. `schema.ts` reserves `watch_`, `lead_`, `pools` and `pool_`.
Search can rebuild `message-search.sqlite` independently. OpenCode owns
its own database.

## Why writers take the lock before reading

WAL lets readers see the last commit during a write. `BEGIN IMMEDIATE` waits
up to three seconds for the writer across processes, before a read can pin a
snapshot that SQLite cannot upgrade. Keep callbacks synchronous. Finish the
transaction before notifying another service or asking it to write.

## First open after upgrade

Stop old writers before upgrading. The first writer checks `user_version`
again under the lock, creates the schema and imports `watch/watch.sqlite`,
`leads/history.sqlite` and `pools.sqlite` if present. Each source uses a
query-only snapshot. SQLite can still open WAL sidecars on a clean shutdown.
Keep row order, event and decision sequences, and their high-water marks:
an old quota cursor must never hide a new event. Inline squad facts move
into `pool_facts` in order.

The version commits with all three imports. Failure rolls back the schema
and data and propagates to the caller. Fix the source and retry. Once the
version commits, retained originals cannot repopulate deleted records on
restart. Future schema changes belong here, never in a feature's opener.

Version 8 splits each owner snapshot into one `lead_pool_rows` record per
squad, preserving newest-first fallback order. The squad body stays canonical.
`pool_schedule` is a revision-matched projection, never an independent
source of claims. Both migrations and regular writes commit atomically.

Version 9 adds `pool_artifacts` without rewriting squads. A report and its
attachments commit in the same transaction. Deleting a squad also deletes its
attachments, including on connections with SQLite foreign keys disabled.
An owner deletion can precede the last worker report. The same transaction
removes the bytes and records the affected squad IDs in
`pool_artifact_revocations` so late reports cannot recreate the files.

Version 10 adds `boards` and `board_` tables from `../boards/schema.ts`.
The board runtime owns a lazy connection. Publishing the post, updating
thread activity and recording notices commit together. Squad grants follow
the canonical queue in its own transaction. Triggers retire notices on
revocation and remove discussions with a deleted board or squad.

Version 11 adds `board_groups` and `board_reviewers`. The empty request key,
which earlier versions rejected, reserves one default board per owner and
Lead mark. The first local enrollment writes that row, the board, channel
and both grants under one immediate lock. The row ID starts as `lead:<mark>:<owner>`.
After closure the closed board ID becomes the next row ID. This lets concurrent
dispatches agree on a new board and rejects stale grants across closure.
Old task rows have nonempty keys. Their pins, subscriptions and batches
stay separate. Keep reviewer pins until child deletion.

Version 12 creates `local_refs`, `board_calls` and `control_operations` in
the same transaction as the version change. The three modules export their
SQL separately from the runtimes that open the database. A failed
upgrade leaves version 11 and its memberships intact.

The assignment indexes leave `user_version` at 12 so earlier builds can
still open the same data. New databases and upgrades create the indexes
in the schema transaction. On version 12, the opener checks `sqlite_schema`
by index name and skips the write transaction when all three exist.
Otherwise it checks again under the write lock and creates only the missing
indexes. A failure rolls back those additions. The next open retries.

`lead_assignment_direction`
orders a direction's assignments by sent time and ID. `lead_fact_assignment`
locates that owner's report facts by assignment and sequence.
`control_operation_assignment` matches a caller and the assignment ID in
each receipt. Its expression treats missing and malformed JSON as null.

## Local numbers

Use `localRefs(db)` inside a transaction on an existing connection. Opening
a second writer while holding the first lock can time out. A service without
its own connection can use `openLocalRefs(dataDir)` and close it on shutdown.
`issue({ caller, kind, scope }, id)` allocates the next positive number for
that caller and kind in one insert. Concurrent writers issuing the same
identity read back the same number. `resolve` requires the original scope.
`lookup(scope, id)` reads an existing number and returns null for a missing
mapping. It never allocates a number.
Use a durable scope such as a membership ID when a grant can be replaced.

Keep mappings after revocation and deletion. A stale number must never select
a new object, even after a scope change. Each consumer checks current access
before using a resolved ID. Owners can still use a local child number to
filter their own recorded Watch reports.

# Raft Memory Reflect

The local MCP server and CLI share the [SQLite store](../../reflect/store.ts). A trusted launcher selects one project and Raft conversation. The current Raft identity is confirmed before opening SQLite, and channel scope keys contain a server-confirmed channel UUID. SQL reads and writes constrain all evidence, cursors, receipts and history to that scope. Workspace exports cover the whole workspace and stay under local filesystem access. See [ADR 0002](../decisions/0002-typescript-reflect.md) and [the CLI contract](../contracts/0002-raft-reflect-cli.md).

- [Configuration and CLI](../../reflect/cli.ts) implements manual refresh, query, history, submit, withdrawal and export through a line-delimited stdio MCP server or CLI.
- [Refresh](../../reflect/service.ts) separates message import and judgment progress. Failed source reads leave both cursors intact and hide that source from subsequent classifications and projections. Existing active batches touching the source are invalidated. Successfully re-reading the source restores its local visibility. Tool results include discovery gaps, per-source gaps and export status.
- [SQLite](../../reflect/store.ts) keeps source messages, observations, version history and receipts. Ordered, bounded batches are stable across restart. A write transaction validates the full batch, stores versions and moves judged cursors. An as-of query applies the effective date and revision ordering, including stops and appended reversals. The default date is UTC today.
- [HTML](../../reflect/overview.ts) escapes every supplied string, uses native expandable quotes and can be opened offline. Export assembles a snapshot without holding a write lock. It writes a temporary file and atomically replaces the page only if the generation is still current. A failed export preserves the decision and old page:

  `node reflect/cli.ts --config /absolute/config.json export`

The evidence is the Raft CLI history text as received, including CLI body annotations. Imported messages are immutable on disk. Edits and deletions to already imported IDs are not synchronized by this trial. The adapter has a bounded number of pages per source per refresh and leaves its old cursor on a history gap. The host must maintain a distinct authorized process per scope and protect local configuration, credentials and the workspace from untrusted callers. Query visibility is determined by the process binding and the most recent read status, not a complete viewer ACL or a remote publishing mechanism.

[Autonomous collection](../../reflect/automatic.ts) binds its local SQLite catalog to the confirmed Agent identity. [Participation discovery](../../reflect/participation.ts) identifies authored conversations, followed threads, and followed or assigned tasks. A Raft reminder wakes the Agent, which invokes the runner and judges each source through a local CLI. See [ADR 0003](../decisions/0003-autonomous-runner.md).

The automatic judgment CLI includes a bounded page of same-source decision context with each batch. Its version-checked transaction also saves optional project-rule metadata against the exact revision. The additive SQLite table leaves existing decisions scoped to their original source. See [ADR 0004](../decisions/0004-judgment-context.md).

[Task recall](../../reflect/recall.ts) gates the pilot on the local Agent and project, current Reflect App grant, and a fresh exact-task delivery. It rechecks the original source before listing summaries or opening a revision. The local catalog logs recall outcomes without copying the decision text. See [ADR 0005](../decisions/0005-task-recall.md).

Verification: `npm run typecheck`, `make test`, `make ci` and `node reflect/examples/demo.ts`. The synthetic fixture uses a followed thread absent from configuration to correct the channel decision.

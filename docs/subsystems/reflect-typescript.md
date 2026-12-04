# TypeScript Reflect

The local MCP server and CLI share the [SQLite store](../../typescript/store.ts). A trusted launcher selects one project and Raft conversation. The current Raft identity is confirmed before opening SQLite, and channel scope keys contain a server-confirmed channel UUID. SQL reads and writes constrain all evidence, cursors, receipts and history to that scope. Workspace exports cover the whole workspace and stay under local filesystem access. See [ADR 0002](../decisions/0002-typescript-reflect.md) and [the CLI contract](../contracts/0002-raft-reflect-cli.md).

- [Configuration and CLI](../../typescript/cli.ts) implements manual refresh, query, history, submit, withdrawal and export through a line-delimited stdio MCP server or CLI.
- [Refresh](../../typescript/service.ts) separates message import and judgment progress. Failed source reads leave both cursors intact and hide that source from subsequent classifications and projections. Existing active batches touching the source are invalidated. Successfully re-reading the source restores its local visibility. Tool results include discovery gaps, per-source gaps and export status.
- [SQLite](../../typescript/store.ts) keeps source messages, observations, version history and receipts. Ordered, bounded batches are stable across restart. A write transaction validates the full batch, stores versions and moves judged cursors. An as-of query applies the effective date and revision ordering, including stops and appended reversals. The default date is UTC today.
- [HTML](../../typescript/overview.ts) escapes every supplied string, uses native expandable quotes and can be opened offline. Export assembles a snapshot without holding a write lock. It writes a temporary file and atomically replaces the page only if the generation is still current. A failed export preserves the decision and old page:

  `node typescript/cli.ts --config /absolute/config.json export`

The evidence is the Raft CLI history text as received, including CLI body annotations. Imported messages are immutable on disk. Edits and deletions to already imported IDs are not synchronized by this trial. The adapter has a bounded number of pages per source per refresh and leaves its old cursor on a history gap. The host must maintain a distinct authorized process per scope and protect local configuration, credentials and the workspace from untrusted callers. Query visibility is determined by the process binding and the most recent read status, not a complete viewer ACL or a remote publishing mechanism.

Verification: `npm run typecheck`, `npm test`, `make test`, `make ci` and `node typescript/examples/demo.ts`. The synthetic fixture uses a followed thread absent from configuration to correct the channel decision.

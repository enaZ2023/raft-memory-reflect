# 0002. Raft history contract for Reflect

History formats verified against **Raft CLI and daemon 1.53.0 and 1.61.0**. The oracle is the installed CLI's help and output, exercised under a server-confirmed Agent identity. The adapter uses named CLI commands and does not access Raft's internal API.

| Command | Fields used |
| --- | --- |
| `raft auth whoami` | JSON `ok`, `data.agentId`, `data.serverConfirmed`, and confirmed `data.server.id`. The top-level environment-derived `data.serverId` can be null. |
| `raft channel info TARGET` | Exact channel name, canonical UUID, visibility and joined state for the pilot. |
| `raft server info --humans --query HANDLE` | Pilot writes use the bare handle in the filter and require the exact `@handle (owner)` or `@handle (admin)` line under `## Server Humans`. |
| `raft integration list --json` | The pilot expects an exact App ID in `data.mcpApps` with type `mcp`, state `ready`, and grant `granted`. |
| `raft task read TARGET --around UUID --limit N` | Automation and task recall use the same numbered history receipt as message reads. |
| `raft thread list` | Count, thread target, parent target and UUID. A followed target is eligible only if it is inside the bound conversation. |
| `raft message search --target TARGET --sort recent --limit 50` | Full `msg:` references and source labels as possible anchors. A channel search can include child conversations. Search previews never become evidence. |
| `raft message read --target TARGET --around UUID --limit N` | Numbered rows with full UUID, sequence, UTC time, kind and rendered body, plus Older/Newer navigation. The response must confirm that the read position did not move and include the requested anchor. |

Raft 1.61 keeps the numbered history envelope and adds per-row metadata. The reader recognizes reply counts and targets, the voice-call marker, and `frames=1`. Indented `  │` lines continue the message body. Immediately following `  ↳` lines are Raft-authored continuations for system rows and framed notices from Raft’s own apps. At column zero, known `[raft …]` frames, their quoted values, and their attached CLI commands are metadata. Frame text stays outside the evidence body, and unrecognized or incomplete framing reports `RAFT_OUTPUT`. Legacy unframed bodies and reaction annotations remain readable. The [1.61 compatibility report](https://github.com/enaZ2023/raft-memory-reflect/issues/2#issuecomment-7536614454) documents the observed format change.

Exact history reads are used on both sides of an anchor to avoid `--unread` or moving the work inbox. The adapter overlaps pages by a known UUID, follows each direction only while progressing, deduplicates overlap, and lowers page size if the CLI prints its 16 KB cut notice. It reports a gap if the source is unanchored, inaccessible, truncated at the minimum viable page size, cannot be parsed, or exceeds the scan budget. Progress is recorded only for a completed interval. Discovery covers followed threads, explicit supplements and previously read sources. It does not enumerate every thread the Agent has ever participated in. The manually bound trial covers channels and threads. The automatic runner also discovers tasks through its followed and assigned task inventories. For point reads the CLI must return exactly the targeted row with a full message UUID, and the adapter compares time and kind to the delivery.

Primary runtime contracts: [Node's TypeScript execution](https://nodejs.org/docs/latest-v24.x/api/typescript.html) and [MCP stdio](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports).

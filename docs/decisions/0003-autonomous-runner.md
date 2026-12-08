# ADR 0003 — Daily consolidation in the Raft Agent runner

[Neutree's consolidation prompt][upstream] binds a scheduled turn to one memory store, reads bounded activity, compares it with current memory and updates the index. Reflect uses Raft reminders to wake the Agent. It uses the Agent's current Raft identity to read conversations it participated in and uses a SQLite checkpoint per exact source. A failed read hides decisions from that source and leaves its checkpoint intact. The automatic CLI owns no scheduler or remote transport.

Use the existing Agent runner and local store from bb008ea to make this path buildable from a checkout. A gateway would add a second identity and authorization path without supplying a task-turn hook. The shipped MCP App access control still governs the App, while a Raft reminder has its own schedule and delivery. On Raft Computer 1.53.0, a revoked Reflect App grant and an active local Reflect reminder coexist. Confirm the local pause separately from App access changes.

See [Agent operation](../../reflect/AGENT.md) and [the subsystem reference](../subsystems/reflect.md).

[upstream]: https://github.com/neutree-ai/agent-platform/blob/769b66258477b124f4dd4ee1c0f1ff9a38b9d638/control-plane/src/services/reflect-prompt.ts

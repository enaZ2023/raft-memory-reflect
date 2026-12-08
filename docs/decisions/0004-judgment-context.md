# ADR 0004 — Compare existing decisions before consolidation

[Neutree's consolidation prompt][upstream] compares new activity with prior memory before merging, superseding or synthesizing. Reflect places the first page of same-source decision summaries beside the frozen evidence batch. Later pages use an exclusive key cursor, and the details for one key come from scoped history. Submission still compares the latest base version and either commits all decisions, evidence, metadata and progress together or rolls the whole batch back.

A new SQLite table links explicit public-project rule metadata to the version that established it. An unmarked decision stays local to its original conversation. Repeated evidence and one-time exceptions are observations, leaving the active revision untouched. Updating a rule appends a revision. The judge marks a new revision for project reuse only if that revision is explicitly intended to apply to the entire project. The old schema opens with its existing data and creates the added table in the Store initialization transaction.

[upstream]: https://github.com/neutree-ai/agent-platform/blob/769b66258477b124f4dd4ee1c0f1ff9a38b9d638/control-plane/src/services/reflect-prompt.ts

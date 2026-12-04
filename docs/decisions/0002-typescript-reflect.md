# 0002. Run the TypeScript trial as a workspace-local MCP server

**State**: Implemented for independent trial.

The original prototype established the scoped SQLite workflow. Its implementation and fixtures are archived in Git at `51094b1`. The active trial uses the TypeScript schema and entrypoint. It starts with its own workspace database.

The trial uses Node 24 native TypeScript execution, node:sqlite and MCP stdio. This gives the existing Agent a direct judgment tool and makes the same workspace usable from a shell without an app server or a separate LLM account. A local file produces a lightweight and browser-readable projection. Hosting live SQLite or an HTTP API would require a separate access model and provide no benefit for this trial's single-agent manual use.

The trusted host binds one project and conversation per process. The Agent decides what the evidence means. The service checks source eligibility, batch completeness, revisions and cursor consistency in a transaction. HTML is rebuilt from the database and does not participate in the commit. History and scope are facts, while the filtered as-of query and HTML are derived views.

---
'livekit-server-sdk': minor
---

Add the agents 2.0 grants, `agentEndpoint`, `agentThread` and `agentDatabase`, with `AccessToken.addAgentEndpointGrant`, `addAgentThreadGrant` and `addAgentDatabaseGrant`. The thread and database grants are typed as discriminated unions, so a thread grant names at least one subject (`scope`, `threadIds` or `all`), only a grant with a `scope` can `create`, `threadIds` alone cannot `list`, and a database grant's `read`, `write` and `delete` need `databaseIds`.

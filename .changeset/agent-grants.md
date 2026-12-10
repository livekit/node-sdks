---
'livekit-server-sdk': minor
---

Add the agents 2.0 grants, `agentEndpoint`, `agentThread` and `agentDatabase`, with `AccessToken.setAgentEndpointGrant`, `setAgentThreadGrant` and `setAgentDatabaseGrant`. The thread and database grants are typed as discriminated unions, so a thread grant names exactly one subject (`scope`, `threadIds` or `all`), only a `scope` can `create`, and a database grant's `read`, `write` and `delete` need `databaseIds`.

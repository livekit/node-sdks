---
"livekit-server-sdk": minor
---

Add the `agentSplit` option to `createSipDispatchRule`. It divides inbound calls between agents by weight. The method throws `SipAgentSplitNotStoredError` when the server creates the rule but ignores the split.

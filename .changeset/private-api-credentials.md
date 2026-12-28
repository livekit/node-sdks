---
'livekit-server-sdk': patch
---

Keep the API secret and pre-signed token out of `JSON.stringify` and `util.inspect` output of the service clients, `AccessToken`, `TokenVerifier` and `WebhookReceiver`

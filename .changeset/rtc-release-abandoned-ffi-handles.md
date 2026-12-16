---
'@livekit/rtc-node': patch
---

Release the native writer or publication handle returned by `streamText()`, `streamBytes()` and `publishTrack()` when the room disconnected while the request was in flight. The late FFI callback used to be dropped without ever wrapping its handle, leaking it for the life of the process.

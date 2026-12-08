---
'@livekit/rtc-node': minor
---

Add FlexFEC support: `RemoteTrackPublication.setFecProtection` requests repair packets for a subscribed video track, and `TrackPublishOptions.fec` sets the protection a published video track sends. `FecProtection`, `FecProtectionMode` and `FecProtectionLevel` are exported.

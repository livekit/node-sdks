---
'@livekit/rtc-node': minor
---

Add FlexFEC support: `RoomOptions.flexFec`, on by default, negotiates FlexFEC so published video tracks without simulcast send adaptive protection and subscribed video tracks request adaptive repairs, `LocalTrackPublication.setFecProtection` and `RemoteTrackPublication.setFecProtection` change a track's protection without renegotiation, and `TrackPublishOptions.fec` sets the protection a published video track starts with. `FecProtection`, `FecProtectionMode` and `FecProtectionLevel` are exported.

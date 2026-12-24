---
'livekit-server-sdk': patch
---

Cancel unread failed API response bodies before a regional failover attempt. Keep the final response body available for error parsing and preserve fallback behavior if cancellation fails.

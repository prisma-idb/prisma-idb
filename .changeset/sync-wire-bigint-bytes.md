---
"@prisma-idb/sync-extension-idb": minor
---

HTTP sync encodes `BigInt`, `DateTime` and `Bytes` values with the client contract, and an event that fails to encode no longer blocks the rest of the batch.

- **Keys and bounds.** Binary delete keys and range bounds use the same base64 encoding as record fields.
- **Encoding failures.** An event that fails to encode or serialize is reported as a permanent failure. The worker sends the rest of the batch.
- **Queued events.** After you upgrade, a queued event fails permanently if a `Json` field holds a Date, a BigInt, bytes, an undefined object member or another non-JSON value. The worker records the failure on the event and continues.
- **Breaking: `SyncRequestContext`.** It requires `contract`. The worker supplies it. If you build a context yourself, pass the client contract.
- **Custom JSON transports.** Call `toWireEvent(context.contract, event)` for each event before you serialize it, and handle encoding and serialization failures per event.

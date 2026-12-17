# Review of f76f0b7

From `9cc8361e1e16d449896ba945f087ec872e6825d6` to `f76f0b7eb8eba469ad165c7fd37c890b72ebe042`.

## `src/client.js`

### New lines 19–20

```
function canRetry(status, i) {
  if (i >= MAX_TRIES) return false;
```

Can we test that the client stops after the fourth failure without waiting again?

## `test/snapshots/retries.png`

### File comment

Four attempts allow only three waits. Can we remove the 2,000 ms bar?

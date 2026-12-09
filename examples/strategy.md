---
title: Market entry memo
---

# Market entry memo

The European market for review tooling is saturated. Incumbents such as Acme hold 60% of seats, e.g. in legal and finance. We believe a calm, keyboard-first tool can still win.

## Why now

- Agents now write most first drafts. Reviewing them is the new bottleneck.
- Teams want per-statement control, not session-level "accept all".
- The `mrgn` CLI returns exit codes, so CI can gate on review. See [the spec](https://example.com/spec. v2) for details.

> Every statement in the final document should be one the author chose to keep. Nothing else matters.

## Risks

1. Segmentation may split sentences badly on abbreviations like Dr. Smith or U.S. policy.
2. The market is saturated, so growth will be slow.

```js
// code is never reviewed. This sentence stays out.
console.log("hi");
```

| Claim | Share | Source |
|-------|------:|--------|
| Acme leads the market | 60% | Gartner 2021 |
| Two challengers follow | 25% | Our estimate |
| The rest is fragmented | 15% | n/a |

Final thought: **ship the MVP** this week. Then iterate.

# Launch plan: Atlas 2.0

Atlas 2.0 ships on March 3. The release focuses on offline sync, which customers have requested more than any other feature. Every paying team gets the update automatically.

## Why now

Competitors have not shipped offline support yet. Our churn interviews point to sync failures as the main reason teams leave. Fixing sync will cut churn in half within one quarter.

- Offline edits merge without conflicts in 98% of cases.
- The new engine uses 40% less memory on mobile.
- No customer data leaves the device until the user is back online.

## Rollout

| Phase | Audience | Date |
|-------|----------|-----:|
| Beta | 50 design partners | Feb 3 |
| Early access | Teams on annual plans | Feb 17 |
| General availability | Everyone | Mar 3 |

```sh
atlas deploy --channel beta --percent 5
```

## Risks

Migration of very large workspaces may take several hours. We will run it overnight and notify admins in advance. Support is fully staffed for launch week.

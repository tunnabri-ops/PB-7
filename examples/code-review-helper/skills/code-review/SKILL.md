---
name: code-review
description: Review a diff for correctness, security and test coverage before approving it.
---

# Code Review

1. Read the full diff, not just the changed hunks.
2. Check error handling, input validation and secret handling.
3. Confirm tests cover the new behaviour and fail without the change.
4. Report findings by severity with file and line references.

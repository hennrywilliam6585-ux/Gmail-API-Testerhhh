---
name: Orval looseObject patch
description: orval v8 generates zod.looseObject() (zod v4 API) for open-object schemas — how we fix it
---

## Problem
orval v8 generates `zod.looseObject({ ... })` for OpenAPI schemas that are `type: object` with no explicit properties (open objects). This is a zod v4 method; the workspace uses zod v3, so TypeScript compilation fails.

## Fix
In `lib/api-spec/package.json`, the codegen script runs a `sed` post-process step after orval:

```
find ../../lib/api-zod/src/generated -name '*.ts' -exec sed -i 's/zod\.looseObject({/zod.object({/g' {} +
```

This replaces `zod.looseObject({` with `zod.object({` in all generated files.
`zod.object({}).passthrough()` would be the full v3 equivalent, but since the generated schemas are empty objects `{}`, plain `zod.object({})` is sufficient.

**Why:** The workspace cannot upgrade to zod v4 without broader changes; the sed patch is minimal and regeneration-safe (the script always re-applies it).

**How to apply:** Any time you run `pnpm --filter @workspace/api-spec run codegen`, the patch is applied automatically. If new open-object schemas appear in openapi.yaml, they will be patched the same way.

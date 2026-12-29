# Nuxt Cloudflare

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![License][license-src]][license-href]
[![Nuxt][nuxt-src]][nuxt-href]

> Cloudflare defaults, a generated Wrangler config, and Wrangler diagnostics for Nuxt 4 apps.

## Why Nuxt Cloudflare?

Every Nuxt app on Cloudflare Workers needs the same Wrangler setup. Small mistakes in it surface only at deploy time or in production.

- 💥 **Deploys fail late**: Cloudflare rejects a broken Wrangler config at deploy, after your build already passed.
- 💰 **Surprise bills**: Unsampled Workers Logs and Worker-first asset routing turn free requests into billed ones.
- 🗄️ **Stale cached pages**: A cached document can name build chunks that a later deploy deleted.
- 🔑 **Binding drift**: A wrong binding name or a stale binding type fails only in production.

Nuxt Cloudflare applies defaults from production patterns already running in Nuxt SEO and gscdump, and fails a bad deploy in your build. The module owns platform policy; your application topology stays yours.

## Features

- ⚙️ **Generated Wrangler config**: You skip the Cloudflare boilerplate, and every key you wrote stays yours.
- 🩺 **Deploy doctor**: A broken Wrangler config fails in CI, before a deploy reaches Cloudflare.
- 💰 **Cost controls**: Surprise bills from unsampled logs or newly billable asset requests get flagged before you deploy.
- 🗄️ **Workers Caching**: One deploy never serves another deploy's cache, and rendered pages stay out of the shared cache by default.
- 📦 **Partial bundling**: Large Workers start faster; the Nuxt SEO Pro Worker dropped from 118ms to 81ms startup CPU.
- 🔑 **Exact binding types**: A wrong binding name or stale binding type fails before it reaches production.
- 🧰 **D1 primitives**: Session resets, lock contention, sticky primary routing, stall watchdogs, scheduled-task leases, and the 100-bind limit stop breaking your queries.
- 🛡️ **Public egress**: A URL from a customer never reaches your private network, and a fault in your own deployment never reads as their outage.
- 🛰️ **Tail Worker & Container guards**: Zero-dependency factories for OOM/job attribution (`./tail`) and per-tenant Container daily budgets (`./containers`).

## Installation

```bash
npx nuxi@latest module add @harlan-zw/nuxt-cloudflare
```

> [!TIP]
> Generate an Agent Skill for this package using [skilld](https://github.com/harlan-zw/skilld):
> ```bash
> npx skilld add @harlan-zw/nuxt-cloudflare
> ```

```ts
export default defineNuxtConfig({
  modules: ['@harlan-zw/nuxt-cloudflare'],

  nuxtCloudflare: {
    requiredSecrets: ['NUXT_SESSION_PASSWORD'],
  },

  nitro: {
    storage: {
      cache: { driver: 'cloudflare-kv-binding', binding: 'CACHE' },
      kv: { driver: 'cloudflare-kv-binding', binding: 'KV' },
    },
  },
})
```

## Defaults

Every default below yields to a value you wrote. The root `wrangler.jsonc`, `wrangler.json`, or `wrangler.toml` is authored config, and so is `nitro.cloudflare.wrangler`. A module default applies only where neither names the key. Workers Caching is the one exception: the module owns that policy because it also registers the caching plugin.

- Cloudflare module preset, generated Wrangler config, and Node compatibility
- Static assets remain asset first by default. Blanket `assets.run_worker_first: true` warns because valid authentication and transform use cases exist
- Workers Logs sampled at 1%, traces at 1%, both overridable
- Preview URLs disabled unless you enable them
- `workers_dev` disabled when a route keeps the Worker reachable; a Worker without routes must set it
- Version metadata binding at `CF_VERSION_METADATA`
- Smart Placement enabled unless the project chooses a placement
- Partial bundling: `find_additional_modules` plus a fallthrough `ESModule` rule for `**/*.mjs`, unless a rule already covers mjs or `no_bundle` is set
- Workers Caching enabled with version isolation
- Rendered HTML forced to `private, no-store`; explicit non-HTML cache policies remain intact
- Source-map upload when the Nitro build emits maps; an authored value is preserved
- `nodejs_compat` added unless the config chooses `nodejs_compat_v2`, which Cloudflare rejects alongside it
- Module-wide `secrets.required` names copied to each environment; source root secrets remain scoped to the root
- Version metadata is skipped when `CF_VERSION_METADATA` already names another binding
- Raw `cloudflare-kv-binding` on Nitro's `cache` mount upgraded to a 30-day physical expiry
- Final generated Wrangler config validated through Wrangler, then audited after production Nitro compiles
- Production builds fail when server runtime config contains a value copied from a secret build environment variable. The error lists config paths only
- Complete defaults and diagnostics applied to every named Wrangler environment
- Exact Cloudflare binding and runtime types generated during `nuxt prepare`

Persistent KV mounts are never wrapped. The expiry policy applies only to cache data.

## Configuration

Everything below is optional. The defaults cover a plain deploy.

### Local development with Node

If Miniflare cannot load your Nitro 3 app, set `nuxtCloudflare.dev: true` in `nuxt.config.ts`.
`nuxt dev` runs the app in Node with local bindings from its Wrangler config.
Wrangler stores local binding data in `.wrangler/state/v3` and disables remote bindings.
Set `dev.configPath` or `dev.persistDir` to use paths relative to the Nuxt root.
Set `dev.persistDir: false` to keep binding data in memory.

### KV cache

If you have no cache mount, configure one:

```ts
export default defineNuxtConfig({
  nuxtCloudflare: {
    kvCache: {
      binding: 'CACHE',
      defaultTtl: 30 * 24 * 60 * 60,
    },
  },
})
```

Cloudflare KV requires TTLs of at least 60 seconds. The cache wrapper raises shorter positive TTLs to 60 seconds.

Keep server runtime secret defaults empty. At runtime, Nuxt reads matching `NUXT_*` values from Worker secret bindings. The production build guard rejects a secret build environment value before Nitro can put it in the bundle. Nuxt Scripts proxy signing still works, because that module registers its security plugin during the build.

Workers Caching is separate from Nitro's KV-backed cache. The module turns on version-isolated caching by default. To opt out, set `workersCache: { _tag: 'disabled' }`. Choose cross-version caching only if you have a purge path.

Partial bundling is on by default. Wrangler's default bundling inlines every lazy chunk into one module, and the isolate parses all of it at startup. On the Nuxt SEO Pro Worker that module was 26.3MB. Deploying chunks as separate modules cut `wrangler check startup` active CPU from 118ms to 81ms.

The generated config gains `find_additional_modules: true` and a fallthrough `ESModule` rule for `**/*.mjs`. The module keeps rules you wrote, and a rule of yours that covers mjs wins. With `no_bundle`, the module adds neither key: Wrangler already defaults `find_additional_modules` to true there and applies your rules as written. To keep single-bundle deploys, set `partialBundles: false`.

The module writes a fail-closed `private, no-store` before routing, so a response nobody described is never cached. It never rewrites a policy you set on a response that is not a rendered document, so asset and API route rules are yours.

For a rendered document it applies `workersCache.html`:

| Value | Behaviour |
| --- | --- |
| `auto` (default) | Honour your `cache-control`, clamped to a retention window another module publishes. Falls back to `no-store` when nothing publishes one. |
| `app` | Always honour your `cache-control`. You own the version-skew risk. |
| `no-store` | Always overwrite it. |

A cached document can name build chunks a later deploy deleted, which is why `auto` needs a guarantee. [`nuxt-skew-protection`](https://github.com/harlan-zw/nuxt-skew-protection) publishes one when you set `skewProtection: { htmlCache: true }`.

Four things are refused whatever you configure, because a shared cache keys on the URL: a request carrying credentials, a response setting a cookie, a status other than 200, and a response varying on `Cookie` or `Authorization`.

### Writing cache rules

`edgeCache` builds the headers for a route rule:

```ts
import { edgeCache, NO_STORE } from '@harlan-zw/nuxt-cloudflare/cache'

export default defineNuxtConfig({
  routeRules: {
    '/api/feed': edgeCache({ maxAge: 60 }),
    '/api/reports': edgeCache({ maxAge: 3600, staleWhileRevalidate: 86400, browser: 'revalidate' }),
    '/api/private': NO_STORE,
  },
})
```

It emits `max-age`, never `s-maxage`. Cloudflare reads `s-maxage` as `proxy-revalidate`, which turns off `stale-while-revalidate` and `stale-if-error`. A policy that looks like it serves stale then blocks on revalidation. If a route rule you wrote by hand hits this, the module warns at build.

### Fast 404 and prerendered 404 fallback

Both options are disabled by default. Enable them in `nuxt.config.ts` to skip Vue SSR on scanner requests and runtime HTML 404 pages:

```ts
export default defineNuxtConfig({
  nuxtCloudflare: {
    fast404: {
      allowPrefixes: ['/feed.xml'],
      edgeCacheTtlSeconds: 300,
    },
    static404Fallback: true,
  },
})
```

- `fast404` answers dotfile, CMS, server-script, and missing static-asset requests with plain-text `404`, `cache-control: no-store`, `cloudflare-cdn-cache-control: public, max-age=300`, and `x-robots-tag: noindex`. Built-in Nuxt, SEO, and Cloudflare dynamic prefixes pass through untouched.
- `static404Fallback` intercepts internal `/__nuxt_error` renders for HTML `GET` and `HEAD` 404s and serves the prerendered `/404.html` directly from Cloudflare Workers `ASSETS`. JSON and API requests, non-`GET`/`HEAD` requests, non-404 errors, and sites without `/404.html` fall back to Nuxt's error renderer.

On Nuxt 4.7+ with `future.compatibilityVersion: 5`, `experimental.inlineErrorRendering` defaults to `true`, which bypasses `/__nuxt_error` so `static404Fallback` never runs. Without `experimental.prerenderErrorPages: true`, `/404.html` prerenders as an empty SPA shell. Set both flags and prerender `/404.html` when enabling `static404Fallback`:

```ts
export default defineNuxtConfig({
  experimental: {
    inlineErrorRendering: false,
    prerenderErrorPages: true,
  },
  nitro: {
    prerender: {
      routes: ['/404.html'],
    },
  },
})
```

The module warns during `nitro:config` when `static404Fallback` conflicts with either setting.

### D1 reliability plugins

Three opt-in Nitro plugins are disabled by default:

```ts
export default defineNuxtConfig({
  nuxtCloudflare: {
    d1StallWatchdog: true,
    d1HopTelemetry: { maxExpectedWaves: 8 },
    infraTransient503: { retryAfterSeconds: 5 },
  },
})
```

- `d1StallWatchdog`: arms two per-request timers (`earlyMs`: 20s, `preCapMs`: 85s) against consumers registered on the `d1:stall-probe` Nitro hook. Emits `d1.session_stalled` before Cloudflare's ~100s edge cap and calls registered `pins` when the request is blocked on an unsettled D1 wave.
- `d1HopTelemetry`: reads per-request `D1HopStats` from readers registered on `d1:hop-stats` at response time. Logs `d1.query_slow` for slow queries and `d1.request_hops` when sequential waves exceed `maxExpectedWaves` or any session reset occurred.
- `infraTransient503`: reclassifies unhandled transient D1 and KV infrastructure 500 errors as retryable `503` responses with `Retry-After` and fires the `cloudflare:infra-transient` Nitro hook.

The module knows six reasons: `d1-overloaded`, `d1-reset`, `d1-connection`, `d1-unavailable`, `d1-storage-fault`, and `kv-unavailable`. A KV failure counts only with status 429 or 5xx. D1 CPU and memory errors, and the subrequest limit (`Too many API requests by single worker invocation`), stay ordinary 500 errors. The same request meets those limits again, so a retry only hides the fault.

If your app has other failures that clear on retry, add their text once and pass the same object to all three readers. Then one failure never gets a 503 in one place and an error report in another:

```ts
// shared/infra-transient.ts
export const EXTRA_SIGNALS = {
  'r2-commit-ceiling': ['per-table R2 commit ceiling'],
}
```

```ts
import { infraTransientSentryPatterns } from '@harlan-zw/nuxt-cloudflare/d1'
import { EXTRA_SIGNALS } from './shared/infra-transient'

export default defineNuxtConfig({
  nuxtCloudflare: {
    infraTransient503: { extraSignals: EXTRA_SIGNALS },
  },
  nuxtSentry: {
    policy: {
      ignoreErrors: infraTransientSentryPatterns(EXTRA_SIGNALS)
    },
  },
})
```

In a queue retry policy, call `classifyInfraFailure(error, EXTRA_SIGNALS)` from the same entry. Its `reason` type includes your own keys. Signals are case-insensitive substrings.

## Cost controls

Cloudflare pricing changes. Before you set a budget, check the linked pricing pages.

- Workers Logs use a 1% routine sample. Paid plans include 20 million monthly events. Extra events cost $0.60 per million. See [Workers Logs pricing](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#pricing).
- Invocation logs stay on. If a high-volume Worker already has full error telemetry, set `observability.logs.invocation_logs: false`. This removes one event per sampled invocation.
- Traces use a separate 1% sample. Each span is metered. [Trace pricing](https://developers.cloudflare.com/workers/observability/traces/#limits--pricing) lists 10 million included monthly events. It also says the quota is shared with logs. The Workers Logs page lists 20 million. Budget against 10 million until the pages agree.
- Workers Caching uses version isolation by default. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/#workers) bills cache hits as Worker requests. This includes static assets and Worker-to-Worker requests. Disable caching when CPU savings do not exceed the added request cost.
- Static assets stay asset first. Their requests are free and unlimited. The module warns when blanket Worker-first routing makes assets billable.
- Cloudflare's 30-second CPU limit remains unchanged. The doctor warns when `limits.cpu_ms` exceeds 30,000. A higher ceiling increases runaway-cost exposure.
- Queue retries add billed read operations. Each 64 KB message chunk costs a write, a read, and a delete. Keep payloads small and retries few.
- The KV-backed Nitro cache expires entries after 30 days. This bounds stored cache data. It does not reduce billed operations.

[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) charges for rows read, rows written, and stored data. Indexes reduce billed scans but add writes and storage. Read replicas cost nothing extra. The module does not change D1 routing or session behavior.

The doctor warns on log or trace sampling above 1%, Workers Caching with static assets, CPU limits above 30 seconds, and queue retries above three.

## Doctor

Audit the config Wrangler will actually deploy, including generated config redirects and named environments:

```sh
pnpm nuxt-cloudflare doctor
pnpm nuxt-cloudflare doctor --env production --json
pnpm nuxt-cloudflare doctor --strict --allow-warning source-maps-disabled
```

The CLI reads Wrangler config through Wrangler itself. JSON, JSONC, TOML, environments, upward lookup, and Nitro generated-config redirects resolve the same way a deploy resolves them. The CLI also checks the format of the root config. TOML still works; the doctor suggests JSONC without failing, because Cloudflare recommends JSONC for new projects. A shadowed root config warns, because it can drift without anyone noticing.

Errors cover `_headers` and `_redirects` files past Cloudflare's rule limits, malformed asset patterns, invalid Durable Object lifecycles, invalid Container storage, queue limits, unsafe example bindings, and unflattened generated environments.

Warnings cover blanket Worker-first assets, missing environment bindings, unrestricted email, local service fidelity, deprecated fields, telemetry gaps, and public endpoints. The output never includes secret values.

`nodejs_compat` is required by default because this is a Nuxt module. Use `--node-compat ignore` only to audit a non-Nuxt companion Worker, such as a redirect-only Worker.

Normal mode fails on errors. `--strict` also fails on warnings. An intentional exception stays visible; list it with `--allow-warning`. Module builds use the same policy:

```ts
export default defineNuxtConfig({
  nuxtCloudflare: {
    doctor: {
      _tag: 'strict',
      allowedWarnings: ['source-maps-disabled'],
    },
  },
})
```

Recommended CI sequence:

```sh
pnpm nuxt build
pnpm nuxt-cloudflare doctor --strict
pnpm wrangler types --check --config .output/server/wrangler.json
pnpm wrangler deploy --strict --dry-run --config .output/server/wrangler.json --outdir .wrangler-dist
pnpm wrangler check startup --config .output/server/wrangler.json
```

Pass the final generated config to `types` and `check startup` yourself. Nitro's `.wrangler/deploy/config.json` redirect does not apply to those commands.

### Product guidance

- Named environments do not inherit bindings. The doctor reports each omitted root binding.
- AI, Browser, Images, mTLS, Vectorize, and Flagship warn when local development omits `remote: true`.
- Every Container must match a local SQLite Durable Object. Legacy `dev` and `standard` instance types warn.
- An email binding without a sender or destination restriction warns.
- Legacy module bindings and the old Pipeline `pipeline` field warn with their current replacements.

## Runtime primitives

### D1 sessions and safe retries

```ts
import {
  getRecoveringRequestD1Session,
  retryIdempotentD1Write,
} from '@harlan-zw/nuxt-cloudflare/d1'

const session = getRecoveringRequestD1Session(
  event.context,
  'DB',
  event.context.cloudflare.env.DB,
)

await retryIdempotentD1Write({
  safety: { _tag: 'replay-safe' },
  run: () => session.prepare('INSERT OR IGNORE INTO jobs (id) VALUES (?)').bind(id).run(),
})
```

`getRecoveringRequestD1Session` caches one `first-primary` session per request and binding. If no request context exists, use `withD1ResetRecovery`. D1 already retries read-only queries. Recovery handles the failures that outlast those retries. It opens a replacement session after `D1_RESET_DO`, carries the last bookmark, and rebuilds the prepared statement with its bound values. Replica disconnects and connection loss retry on the current session.

Recovery replays only `SELECT`, read-only CTE, and `EXPLAIN` statements. It never replays writes, PRAGMA statements, mixed batches, or unknown statements. After a reset, the next statement still gets a healthy session. `onRecovery` receives tagged `retrying` or `stopped` events for request telemetry.

Every write retry needs a safety tag. `lock-only` retries SQLite lock contention; `replay-safe` also permits classified network and storage reset failures. Resource pressure, queue delay, CPU, and memory errors are never retried.

### D1 lists

```ts
import { inD1List } from '@harlan-zw/nuxt-cloudflare/drizzle'

const rows = await db.select().from(sites).where(inD1List(sites.id, siteIds))
await db.delete(sites).where(and(eq(sites.userId, userId), inD1List(sites.id, siteIds)))
```

D1 allows 100 bound parameters per statement. Drizzle's `inArray` binds one per item, so a list of 101 items fails in production. `inD1List` accepts a list of any length and binds 10 parameters at most. A long delete or update stays one statement, so it cannot stop halfway.

- A list of 10 items or fewer runs as `inArray`, with the same query plan.
- A longer list runs as `column in (select value from json_each(?))`. SQLite still searches the index of the column. If another indexed condition looks cheaper, SQLite can use that index, as it does for `inArray`. D1 counts one extra row read per item, and an update reads about three times the rows.
- An empty list matches no row. For the opposite, write `not(inD1List(sites.id, siteIds))`.
- Values are encoded the way that the column stores them, for example a `Date` for a `timestamp` column. A blob column does not compile.

D1 refuses a parameter above 2 MB. That is about 50,000 UUIDs.

This entry needs `drizzle-orm`. It is an optional peer dependency, and no other entry loads it.

### D1 parameter plans

For rows that a statement inserts, split the list by its parameter budget:

```ts
import {
  assertD1BoundParameters,
  chunkD1Items,
  defineD1ParameterPlan,
} from '@harlan-zw/nuxt-cloudflare/d1'

const sitePlan = defineD1ParameterPlan({
  parametersPerItem: 4,
  reservedParameters: 0,
})

for (const rows of chunkD1Items(newSites, sitePlan)) {
  const query = db.insert(sites).values(rows)
  assertD1BoundParameters(query.toSQL().params)
  await query
}
```

D1 allows 100 bound parameters per statement, including each statement inside `db.batch()`. `defineD1ParameterPlan` rejects fractions, non-finite values, negative reservations, forged runtime plans, and budgets that cannot fit one item. `parametersPerItem` supports multi-row inserts; `reservedParameters` accounts for fixed binds and deliberate headroom. `assertD1BoundParameters` checks the final ORM output in regression tests. You still write chunk execution, ordering, transaction boundaries, and result merging at the call site.

### D1 sticky primary routing and scheduled-task leases

```ts
import {
  acquireScheduledTaskLease,
  adoptD1RequestSession,
  getPrimaryD1Session,
  getStickyD1RequestRoute,
  pinD1RequestToPrimary,
  releaseScheduledTaskLease,
} from '@harlan-zw/nuxt-cloudflare/d1'

// Share one sticky route per request (and across adopted SSR sub-requests).
adoptD1RequestSession(childEvent.context, parentEvent.context, 'DB')
const route = getStickyD1RequestRoute(event.context, 'DB', env.DB, { readGuard: true })
// Pin every holder of the request's session to the primary when needed.
pinD1RequestToPrimary(event.context, 'DB')
const primary = getPrimaryD1Session(event.context, 'DB', env.DB)

// Prevent overlapping cron runs with an atomic SQLite/D1 CAS lease.
const lease = await acquireScheduledTaskLease(env.DB, {
  task: 'daily-sync',
  nowMs: Date.now()
})
if (lease._tag === 'Acquired') {
  try {
    // run scheduled work
  }
  finally {
    await releaseScheduledTaskLease(env.DB, { task: 'daily-sync', token: lease.token })
  }
}
```

`createD1RequestRoute` and `getStickyD1RequestRoute` work directly with any `D1Database` without an ORM. They track per-request sequential waves (`readStats()`), live in-flight state (`readProbe()`), monotonic bookmarks (`bookmark()`), child-request adoption (`adoptD1RequestSession`), and optional read-stall racing (`readGuard: true`). `scheduledTaskLeasesSchemaSql()` returns the matching SQLite table DDL.

### Tail Worker factory

`@harlan-zw/nuxt-cloudflare/tail` is a zero-dependency factory for Cloudflare Tail Workers that attribute OOM (`exceededMemory`), CPU limit, exception, and cancelled invocations to Workers Analytics Engine:

```ts
import { createTailWorker } from '@harlan-zw/nuxt-cloudflare/tail'

export default createTailWorker({
  workerName: 'my-app-tail',
  recordOkJobs: { 'app:crawl-slice': 'ok-crawl-slice' },
})
```

It extracts `cfjob:` queue job markers and `cfslice:` identifiers from logs, normalizes dynamic URL path segments to `:id`, redacts secrets, bearer tokens, emails, and query strings from untrusted error/log text, and exposes a `scheduled` canary handler that verifies the `WORKER_INVOCATIONS` binding.

### Cloudflare Container budget guard

`@harlan-zw/nuxt-cloudflare/containers` is a zero-dependency per-tenant daily budget and concurrent slot guard for Cloudflare Containers Durable Objects:

```ts
import { classifyContainerStartFailure, createContainerBudgetGuard } from '@harlan-zw/nuxt-cloudflare/containers'

const guard = createContainerBudgetGuard({
  storage: this.ctx.storage,
  dailyAwakeMs: 2 * 60 * 60_000,
  dailyFailedMs: 15 * 60_000,
  maxSlots: 2,
})

const slot = await guard.acquireSlot(existingSlotId)
if (slot._tag === 'Rejected')
  return Response.json(slot, { status: 429 })
```

It tracks non-overlapping awake and failure UTC daily windows (keeping platform faults out of the tenant's productive budget), prunes stale concurrent slots, and classifies non-billable Cloudflare capacity/rate refusals via `classifyContainerStartFailure`.

### Public egress

`@harlan-zw/nuxt-cloudflare/egress` fetches a URL that a customer gave you. It checks the host, every DNS answer, and every redirect.

```ts
import { parsePublicUrl, publicFetch, readCappedText } from '@harlan-zw/nuxt-cloudflare/egress'

const parsed = parsePublicUrl(body.siteUrl)
if (parsed._tag === 'Err')
  return badRequest(parsed.failure.reason)

const result = await publicFetch(parsed.url, {
  signal: AbortSignal.timeout(10_000),
  contentTypes: ['text/html'],
})
if (result._tag === 'Err')
  return toVerdict(result.failure)

const html = await readCappedText(result.response, 2_000_000)
```

`publicFetch` takes a `PublicUrl`, and only `parsePublicUrl` and `parseWebhookUrl` return one. A plain string does not compile. Every failure is a value:

| `failure._tag` | Whose fault |
| --- | --- |
| `RefusedUrl`, `HostNotFound`, `TooManyRedirects`, `ContentType`, `BodyTooLarge`, `Timeout`, `Transport` | The target, or the network to it |
| `OwnDeployment` | **Yours.** This Worker version cannot make public requests |

Write the verdict as an exhaustive `switch` or a `Record<PublicFetchFailure['_tag'], …>`. TypeScript then stops you from reporting your own fault as an outage of a customer's site.

- The result arrives with the headers, so you keep the status of a body that is too large. Read the body with `readCappedText` or `readCappedBytes`, or release it with `cancelResponseBody`.
- `redirects: 'manual'` returns the redirect itself. A `POST` requires it, so a body never goes to a host you did not name.
- Static `authorization`, `proxy-authorization`, and `cookie` headers stop at the first redirect to another origin. For any other secret, pass `headers` as a function of the URL.
- `transport` sends a hop your way, for example through a service binding to your own zone. The policy still runs first.
- A caller that cancels its own `signal` gets its own reason thrown. A timeout is a `Timeout` value.

For outbound webhooks, parse the URL when you save it and again when you send:

```ts
import { parseWebhookUrl, publicFetch } from '@harlan-zw/nuxt-cloudflare/egress'

const webhook = parseWebhookUrl(row.url, 'slack')
if (webhook._tag === 'Ok')
  await publicFetch(webhook.url, { method: 'POST', body, redirects: 'manual' })
```

The two parsers also ship in `@harlan-zw/nuxt-cloudflare/public-url`. That entry has no Node or Workers import, so a form and a shared contract can use it.

#### Deployment

On Node, the connection goes to the address that passed the check. Workers cannot do that: `fetch` resolves the name again. So on Workers `publicFetch` refuses to run unless both of these are true:

1. The `global_fetch_strictly_public` flag is on. Set `nuxtCloudflare: { publicEgress: true }`. The flag also sends a request to your own zone through the public Internet.
2. The running version has the tag `public-egress-v1-<40 character commit SHA>` in the `CF_VERSION_METADATA` binding. Deploy with `wrangler deploy --tag`. Miniflare and preview versions have no such tag, and a direct secret change removes it.

Without them, the result is `OwnDeployment` with the reason `private-network-allowed` or `untagged-version`.

#### What changes for each source site

These rules replace three hand-written guards. Each row takes the strictest rule that was correct.

| Rule | Behaviour changes for |
| --- | --- |
| A host without a dot, such as `https://intranet/`, is refused | Nuxt SEO fetches, gscdump webhooks |
| `.lan` and `.intranet` are refused | gscdump webhooks, the Request Indexing Sitemap tool |
| `.home.arpa` is refused | gscdump webhooks |
| `.corp`, `.home`, and `.localdomain` are refused | All three, except the gscdump Sitemap authority |
| 6to4 (`2002::/16`) and Teredo addresses are refused | The Request Indexing Sitemap tool |
| Every IPv4-mapped IPv6 address is refused, also a public one | Fetches in all three |
| Every DNS answer must be public | The Request Indexing Sitemap tool, webhooks in all three |
| Only 301, 302, 303, 307, and 308 are redirects | Nuxt SEO |
| Credentials stop at a redirect to another origin | All three |
| A body stops at 8 MiB unless you set `maxBytes` | gscdump, Request Indexing |
| A request without a `signal` ends after 30 seconds | All three |
| Workers negotiate compression. The guard no longer asks for `identity` | Nuxt SEO |
| A webhook URL has 2,048 characters or less, and loses its fragment | Nuxt SEO, Request Indexing |
| A missing release tag is `OwnDeployment` and no longer a thrown error | All three |

Two rules stay looser than one source, on purpose. Names under `nip.io` and `sslip.io` pass, because real sites use them and the DNS check covers the address behind them. Any port passes unless you set `ports: 'default'`, which is the rule of the Request Indexing Sitemap tool.

### Bindings

```ts
import type { H3Event } from 'h3'
import { createCloudflareBindings, useCloudflareRuntimeConfig } from '@harlan-zw/nuxt-cloudflare/bindings'

const cloudflare = createCloudflareBindings()

function requireDatabase(source?: unknown) {
  return cloudflare.require('DB', source)
}

// `event` on the request path, nothing in a queue, scheduled, email, or task handler.
function apiToken(event?: H3Event) {
  return useCloudflareRuntimeConfig(event).apiToken
}
```

`nuxt prepare` runs Wrangler and writes exact, compatibility-aware types to `.nuxt/types/cloudflare-bindings.d.ts`. It merges root JSON, JSONC, or TOML bindings with `nitro.cloudflare.wrangler`. Nuxt and Nitro typechecks both use the declaration. Bindings are still server runtime values only. Production builds compare it with the final generated Wrangler config and fail on drift. If another tool owns the declaration, set `bindingTypes: false`.

Binding types use a shared cache under `$XDG_CACHE_HOME/nuxt-cloudflare` or `~/.cache/nuxt-cloudflare`. The cache key includes the Wrangler config and version. Each worktree still gets its own `.nuxt` files. To move the cache, set `cacheDir` to a shared absolute path. To skip the cache, set it to `false`.

```ts
export default defineNuxtConfig({
  nuxtCloudflare: {
    bindingTypes: {
      cacheDir: '/shared/nuxt-cloudflare',
    },
  },
})
```

The source may be an H3 event, Nitro task input, or task context. Eventless access uses Nitro's `globalThis.__env__` Cloudflare entry shim. An explicit environment always wins and never mixes with the global environment. Binding names come from the generated `CloudflareBindings` interface. A missing required binding throws. Pass a generic only to override generated types in a focused test.

`useCloudflareRuntimeConfig` reads runtime config from both contexts. On Cloudflare, `NUXT_*` Worker vars and secrets bind onto runtime config only through an event, so a bare `useRuntimeConfig()` off the request path returns build-time defaults. Without an event, it reads the Cloudflare entry environment and wraps it as the source Nitro needs. The module's Nitro plugin supplies the reader; use `runtimeConfigSource` directly only when you own the `useRuntimeConfig` call.

### Scoped secrets file

```ts
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolveWorkerSecrets, withWorkerSecretsFile } from '@harlan-zw/nuxt-cloudflare/deploy'

const exec = promisify(execFile)

const resolved = resolveWorkerSecrets(['API_TOKEN'], process.env)
if (resolved._tag === 'missing')
  throw new Error(`Missing Worker secrets: ${resolved.names.join(', ')}`)

await withWorkerSecretsFile({
  secrets: resolved.secrets,
  use: path => exec('pnpm', [
    'wrangler',
    'deploy',
    '--secrets-file',
    path
  ]),
})
```

The helper creates a private temporary directory and writes the JSON file with mode 0600. It removes the directory whether the deploy succeeds or fails. Secret values may be strings or `null`; Wrangler treats `null` as a deletion marker.

## Deliberate boundaries

The module does not choose Worker names, routes, domains, resource IDs, placement, CPU limits, queue jobs, R2 deletion policy, or deployment promotion. `@harlan-zw/nuxt-cf-jobs` owns queues, job durability, recovery, and outbox behavior.

## Sponsors

<p align="center">
  <a href="https://raw.githubusercontent.com/harlan-zw/static/main/sponsors.svg">
    <img src='https://raw.githubusercontent.com/harlan-zw/static/main/sponsors.svg' alt='sponsors'/>
  </a>
</p>

## License

Licensed under the [MIT license](https://github.com/harlan-zw/harlan-nuxt/blob/main/packages/nuxt-cloudflare/LICENSE.md).

<!-- Badges -->
[npm-version-src]: https://img.shields.io/npm/v/%40harlan-zw%2Fnuxt-cloudflare/latest.svg?style=flat&colorA=18181B&colorB=28CF8D
[npm-version-href]: https://npmjs.com/package/@harlan-zw/nuxt-cloudflare

[npm-downloads-src]: https://img.shields.io/npm/dm/%40harlan-zw%2Fnuxt-cloudflare.svg?style=flat&colorA=18181B&colorB=28CF8D
[npm-downloads-href]: https://npmjs.com/package/@harlan-zw/nuxt-cloudflare

[license-src]: https://img.shields.io/github/license/harlan-zw/harlan-nuxt.svg?style=flat&colorA=18181B&colorB=28CF8D
[license-href]: https://github.com/harlan-zw/harlan-nuxt/blob/main/packages/nuxt-cloudflare/LICENSE.md

[nuxt-src]: https://img.shields.io/badge/Nuxt-18181B?logo=nuxt
[nuxt-href]: https://nuxt.com

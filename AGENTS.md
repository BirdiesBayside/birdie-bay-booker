# Architecture rules

- Gift checkout shares email normalization and delivery fallback rules in `_shared/gift-email.ts` with the public form; validate before creating checkout and use the sender only for blank print-only recipient emails.

- Franchise enquiries are validated and stored server-side before notifying the fixed franchise inbox through the existing Resend service; retain failed deliveries for owner review rather than losing leads.

- Voluntary membership cancellation is planned from verified paid Stripe invoices by `cancel-membership`; preserve the profile tier until Stripe's subscription-deleted webhook, which owns final downgrade and notification. Preview and execution share the same server-side plan; never clear payment-failure flags during cancellation.

- Public marketing metadata uses the shared Seo component with route-owned canonical URLs; keep static social fallbacks and business JSON-LD in index.html, without a second static canonical, to avoid duplicate page identities.
- Generate public/sitemap.xml from scripts/generate-sitemap.ts before dev and builds; list only public discovery routes and omit lastmod unless an authoritative page-specific content timestamp exists.

- Complimentary admin session extensions use `admin_extend_session` for atomic availability checks and end-time updates; retain purchased duration and payment fields to avoid altering billing/credits, and refresh door access after saving. Bay automation and timetable occupancy must derive their end from `end_time`, not purchased duration, so complimentary time is respected without changing billing.

- Local competition teams created from existing players use `teamFromCurrentPlayers` and read player handicaps again before saving; the shared player roster remains the source of truth and must not be reset by team creation.
- First Session Free eligibility lives in `supabase/functions/_shared/first-session-eligibility.ts` and is used by both the daily promo and the resend tool; booking lookups must paginate and fail closed, and any bulk-email function must verify an admin or service caller, because an open or truncated lookup emails customers who already booked.
- Every edge function that is not public by design checks its caller in code: `requireTrustedCaller` in `_shared/require-admin.ts` for scheduled, backend-only and staff tools (managed cron secret, service key or admin), and an ownership check where a customer calls for their own record. Function names are public, so an unchecked function can be triggered by anyone. One-off broadcast functions are deleted after use.
- Scheduled jobs that call edge functions are created with the managed HTTP schedule tools, never hand-written `net.http_post` cron SQL, so they carry the cron secret the functions require.

Deploy from this directory with `npx wrangler deploy`. Keep workers.dev and preview URLs disabled.
Bind the Worker as TRACKING on paktrack-xyz Pages and redeploy Pages.
The Pages Worker sets X-Client-IP for the rate limiters and strips /api from requests.
This implementation uses courier HTTP endpoints and HTMLRewriter. It omits the local
Chromium fallback, internal metrics and shared cache. Shipment summaries include fewer fields.
Verify courier responses individually. A 200 response may contain success=false.

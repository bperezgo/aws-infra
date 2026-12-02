# Debugging a missing payment QR

Use this when a customer, or a test, got the payment link but no QR image. It
lists the telemetry that shows each step, how to query it in Grafana, and the
steps Grafana *cannot* show.

Code references were checked on 2026-12-02 against marketing-app `0021d86` and
laguna-escondida-backend `b446ab7`.

---

## 1. Where the signals live

| Service | Signal | Where it goes | How to query it in Grafana |
|---|---|---|---|
| `whatsapp-agent` (marketing-app) | traces | Alloy sidecar → Grafana Cloud **Tempo** (+ Langfuse) | Explore → Tempo, `resource.service.name="whatsapp-agent"` |
| `whatsapp-agent` | logs (slog) | stdout → CloudWatch `/ecs/whatsapp-agent`, **and** OTLP → Grafana Cloud **Loki** | Explore → Loki, `{service_name="whatsapp-agent"}` |
| `laguna` (backend) | traces (otelgin, one span per HTTP request) | Alloy sidecar → **Tempo** | `resource.service.name="laguna"` |
| `laguna` | logs (slog JSON, `otelslog` bridge) | stdout → CloudWatch `/ecs/laguna`, **and** OTLP → **Loki** | `{service_name="laguna"}` |
| `laguna` QR image handler | `log.Printf` (std `log`, **not** slog) | stdout **only** → CloudWatch `/ecs/laguna` | CloudWatch data source (Logs Insights) |

Pipelines: `observability/alloy/whatsapp-agent.alloy` and `observability/alloy/ecs-cloud.alloy`.
CloudWatch log groups are created by `EcsService` as `/ecs/<serviceName>`. Grafana can
read them through the `-monitoring` stack's read-only role, which is opt-in.

> ⚠ **Production strips tool arguments and results from traces.** `TELEMETRY_CONTENT=none`
> (`lib/stacks/marketing-stack.ts`) makes the span redactor drop
> `gcp.vertex.agent.tool_call_args` and `gcp.vertex.agent.tool_response`
> (`marketing-app/platform/telemetry/redact.go`). In Grafana you can see **that**
> `create_delivery_order` ran, but not whether `payment_terms_accepted` was `true` or
> whether the result held `payment_qr_url`. Those two facts are only in the agent DB
> (section 4).

---

## 2. The path, and the signal for each step

```
create_delivery_order ──► backend PaymentQRService ──► payment_qr_url in tool result
        (agent → backend)        gates B1–B4              │
                                                          ▼
                                     agent qrImages() → sendQRImages() → send_image span
                                                          │
                                  ┌───────────────────────┴───────────────────────┐
                                  ▼                                               ▼
                    WhatsApp: Meta GETs the URL later               test channel: agent GETs the URL
                    → GET /api/payments/qr/:token on laguna         → same GET on laguna
                    → status webhook (sent/delivered/failed)        → Failure text on the console message
```

| Step | Healthy looks like | Signal | Logged on failure? |
|---|---|---|---|
| B1 terms accepted | `payment_terms_accepted: true` in the tool args | agent DB only (args are redacted) | **No.** `CreateForOrder` returns nil silently |
| B2 org QR-enabled | Wompi integration has PublicKey + IntegritySecret | — | **No** when simply not configured; **yes** if reading the integration errors: `payment QR skipped: read the Wompi integration` |
| B3 Wompi create | QR transaction created | laguna Loki | **Yes:** `payment QR not created: …` (Wompi refused it, terms not read, org read failed, no token) / `payment QR created at Wompi but not stored` |
| B4 image ready in time | SVG back within QRWait | laguna Loki | **Yes (warn):** `payment QR not ready in time: the order's next read gets it`, preceded by `payment QR image not read yet` |
| A1/A2 agent sees the URL | tool result `{"output":{…payment_qr_url…}}` | agent DB only | No |
| A3/A4 agent sends it | a `send_image` span under `answer_message` | **Tempo** | Error log: `could not send the order's QR image`, `could not read the QR images already sent: none is sent` |
| Image fetched | `GET /api/payments/qr/:token` → 200 on laguna | **Tempo** (laguna) + CloudWatch | Handler logs `Error reading a payment QR` / `Payment QR not drawn` to **stdout only**; 404 = token unknown or expired |
| Meta delivered it | status webhook `delivered`/`read` | **Nowhere for images** (see gaps) | No |
| Test channel | image message with no Failure | console / agent DB | Failure text stored on the message, plus the agent's `could not send…` log |

---

## 3. Queries, in the order to run them

Set the time range to the minutes around the test first. Everything below is scoped to it.

### 3.1 Find the conversation's trace (Tempo)

```traceql
{ resource.service.name = "whatsapp-agent" && name = "answer_message" }
```

Narrow it with the redacted contact (`app.contact` looks like `57*******67`, first two and
last two digits of the number):

```traceql
{ resource.service.name = "whatsapp-agent" && name = "answer_message" && span.app.contact = "57*******67" }
```

Open the trace. Under the root you should see `produce_answer` (the model and its tool
calls, including ADK's `execute_tool create_delivery_order` span), then `send_text`,
then **`send_image`** if a QR was sent.

### 3.2 Did the agent try to send a QR? (Tempo)

```traceql
{ resource.service.name = "whatsapp-agent" && name = "send_image" }
```

- **No `send_image` in the trace:** the agent never had a `payment_qr_url` (backend side,
  B1–B4, or A1/A2), the QR was already sent in this session (A4), or the channel isn't
  WhatsApp/test (A3). Go to 3.3, then section 4.
- **`send_image` present:** the agent tried. Go to 3.4 and 3.5.
  The span does **not** carry an error status even when the send fails (`qr.go` ends it
  without `RecordError`), so check the log in 3.4 instead of trusting the span colour.

### 3.3 Did the backend fail to create the QR? (Loki)

```logql
{service_name="laguna"} |= "payment QR"
```

```logql
{service_name="laguna"} |= "payment terms not read from Wompi"
```

The relevant lines carry `order_id` (and `wompi_transaction_id` once Wompi created one).
If this returns **nothing** for the window, the backend didn't error. It either skipped
silently (B1 terms not accepted, or B2 org not QR-enabled) or it succeeded. The agent DB
(section 4) tells you which.

You can also check the backend's side of the tool call in Tempo:

```traceql
{ resource.service.name = "laguna" && span:status = error }
```

### 3.4 Did the agent's send fail? (Loki)

```logql
{service_name="whatsapp-agent"} |~ "QR image|QR images"
```

Matches `could not send the order's QR image` (the error has the address replaced by
`[qr address]`), `could not read the QR images already sent`, and
`the QR image was sent but the conversation will not remember it`.

### 3.5 Was the image actually fetched? (Tempo + CloudWatch)

Meta (WhatsApp) or the agent (test channel) must GET the image from laguna. The quickest check
is laguna's access log, one `"HTTP Request"` line per request with path and status:

```logql
{service_name="laguna"} |= "HTTP Request" |= "/api/payments/qr/"
```

```
# or CloudWatch Logs Insights, /ecs/laguna (7-day retention)
fields @timestamp, @message | filter @message like "/api/payments/qr/" | sort @timestamp asc
```

A 200 within a second of the agent's send is Meta's fetch. A 200 there plus a QR the customer
never saw means Meta rejected the image *after* downloading it (2026-12-02 incident: the PNG was
grayscale, which WhatsApp drops, and had no quiet zone, so phones couldn't scan it either).

The same check in Tempo:

```traceql
{ resource.service.name = "laguna" && span.http.route = "/api/payments/qr/:token" }
```

Look at the status code attribute (`http.response.status_code`, or `http.status_code` on
older instrumentation):

- **200:** the image was served. On WhatsApp, a 200 shortly after `send_image` means Meta
  fetched it, so a missing image is now a Meta-side delivery problem.
- **404:** token unknown or expired, or the SVG couldn't be drawn.
- **500:** read error. Details are in CloudWatch only:

  ```
  # CloudWatch Logs Insights, log group /ecs/laguna
  fields @timestamp, @message
  | filter @message like /payment QR|Payment QR/
  | sort @timestamp desc
  ```

- **No request at all after a `send_image`:** Meta never fetched it (on WhatsApp the URL
  must be public HTTPS; prod uses `https://api.laguna-escondida.com`), or the test-channel
  fetch failed before reaching laguna (DNS or timeout). The Failure text on the console
  message says which.

### 3.6 Broad sweeps when you don't know where to start

```logql
{service_name=~"whatsapp-agent|laguna"} | detected_level=~"error|warn"
```

```traceql
{ resource.service.name = "whatsapp-agent" && span:status = error }
```

---

## 4. What Grafana can't show: the agent DB

Two questions decide most cases, and production telemetry deliberately can't answer them:

1. **Did the model pass `payment_terms_accepted: true`?** (B1, the prime suspect when
   the bot sent only the link.)
2. **Did the tool result contain `payment_qr_url`?**

Both are in the ADK **session events** for that conversation in the marketing DB
(`create_delivery_order` function call and its function response). Read them through
the console's conversation view, or with psql through the `-dbadmin` bastion (read-only).
Look for:

- the function call's args: `payment_terms_accepted`
- the function response: `{"output": {... "payment_qr_url": ...}}` vs `{"error": ...}`
- an event with text `[Se envió al cliente la imagen del QR de pago de su pedido]` and session
  state `payment_qr_sent`: the agent believes it sent the image

Also check, in the backend, that the org's Wompi integration has **both** PublicKey and
IntegritySecret (B2). Nothing logs when they're missing.

---

## 5. Quick decision tree

```
What did the bot say about paying?
├─ only a payment link, no QR mention
│    → backend returned no payment_qr_url
│    → 3.3 (Loki "payment QR") ── lines found? → that's the cause (B3/B4)
│                              └─ nothing?     → section 4: B1 (terms) or B2 (Wompi keys)
└─ mentions the QR ("te llega el QR…")
     → backend DID return it; agent side or fetch
     → 3.2 send_image present?
         ├─ no  → section 4: payment_qr_sent already set (A4)? channel type (A3)?
         └─ yes → 3.4 error log? → that's the cause
                  └─ no error → 3.5 GET /api/payments/qr/:token
                       ├─ 200 → (WhatsApp) Meta-side delivery: see gap #2
                       ├─ 404/500 → backend image serving (CloudWatch /ecs/laguna)
                       └─ none → URL not reachable by Meta / the agent
```

---

## 6. Closing the blind spots (branch `fix/payment-qr-observability`)

Status on 2026-12-02: implemented and tested in both repos, **not yet committed or deployed**.
Once deployed, the new signals are:

| Gap | New signal | Query |
|---|---|---|
| 1 (B1, terms) | laguna info: `payment QR skipped: payment_terms_accepted was false` (`order_id`) | `{service_name="laguna"} \|= "payment QR skipped"` |
| 1 (B2, keys) | laguna info: `payment QR skipped: the Wompi integration has no QR keys (PublicKey and IntegritySecret)` (`organization_id`) | same |
| 1 (no org) | laguna error: `payment QR skipped: no organization in the request` | same |
| 2 (Meta async failure) | agent warn: `the provider could not deliver a sent message` (`sent_message_id`, `error_code`, `error_title`, `error_details` with links replaced by `[link]`). Logged for **every** failed message, not only QR images | `{service_name="whatsapp-agent"} \|= "could not deliver a sent message"` |
| 2 (correlate) | agent info: `sent the order's QR image` (`sent_message_id`) | match its `sent_message_id` against the line above |
| 3 | `send_image` span now has error status + the redacted error | `{ resource.service.name="whatsapp-agent" && name="send_image" && status=error }` |
| 4 | QR image handler logs via the app logger: `payment QR image not served: read failed` / `no active QR for the token` (warn, a 404) / `SVG not drawn` | `{service_name="laguna"} \|= "payment QR image not served"` |
| 5 (A1/A2) | root span attribute `app.payment_qr.images` = number of QR URLs the orders tools returned. Present only when an orders tool answered the turn | `{ resource.service.name="whatsapp-agent" && span.app.payment_qr.images = 0 }` → the backend returned no QR |

With these, a "link only" test resolves in Grafana alone: `app.payment_qr.images = 0` on the
trace, then the laguna `payment QR skipped: …` line for that order says which gate failed.

Still open: Meta's failed status for the QR image is logged but not stored. `RecordDelivery`
still has no row for images, so the console can't show it.

### Original list (as found)

1. **Silent backend gates.** `CreateForOrder` returns nil with no log when
   `termsAccepted` is false (B1) or the org isn't QR-enabled (B2)
   (`payment_qr_service.go:121`, `:110`). An info/debug line with `order_id` and the
   reason would make 3.3 conclusive.
2. **Meta's image status is dropped.** `sendQRImages` discards the message ID that
   `SendImage` returns (`qr.go`: `_, err := s.sender.SendImage(...)`), and
   `RecordDelivery` only matches `message_turn.provider_sent_id` or
   `outbound_message.provider_message_id`. A `failed` status callback for the QR image
   updates nothing and is not logged. Today **you cannot see an async WhatsApp image
   failure anywhere.**
3. **`send_image` never goes red.** The span ends without `RecordError` / error status, so
   TraceQL `span:status = error` won't find failed sends.
4. **The QR image handler logs with `log.Printf`**, so its errors skip Loki and land only in
   CloudWatch `/ecs/laguna`.
5. **Tool args and results are redacted** (by design, for customer privacy). Debugging B1
   always needs the DB. A non-content span attribute such as
   `app.order.qr_offered=true|false` on the tool span would avoid that.

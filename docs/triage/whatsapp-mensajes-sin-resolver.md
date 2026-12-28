# Triage: un mensaje de WhatsApp llegó al webhook y el sistema no lo resolvió

**Síntoma típico:** un cliente dice que escribió por WhatsApp (para una reserva, un pedido…), el
agente no respondió y la conversación no aparece en la consola.

**Antecedente (2026-12-02 → 2026-12-05):** 14 mensajes de 6 clientes quedaron en `queued` para
siempre. Eran usuarios de WhatsApp con *nombre de usuario* que no comparten su teléfono: Meta
**omite** `messages[].from` y manda el BSUID (`CO.1708865504238704`) en `from_user_id`. El agente
solo leía `from` → `conversation_id` vacío → sin fila en `contact` → el drain (`TakeDue`, un
`INNER JOIN contact`) nunca los tomó. **Cero logs de error.** Fix planeado en marketing-app
(`openspec/changes/whatsapp-bsuid-contacts`).

---

## 1. Qué es "resuelto"

Cada mensaje entrante deja `message received` en el log y una fila en `message_turn`
(base `marketing`). Debe terminar, en segundos (más el *reply delay* del asistente), en uno de:

| Estado `message_turn` | Log de la app | Significado |
|---|---|---|
| `answered` | `answered` | el agente respondió |
| `held` | `message held for staff: the conversation is handed off` | la conversación la tiene staff |
| `merged` | — (va en el `burst_size` del log del primero) | se unió a una ráfaga |
| `superseded` | `reply not sent: staff took the conversation while it was produced` | staff tomó la conversación |
| `failed` | `could not answer message` / `could not send reply` | **falla**: leer `failure_stage`/`failure_detail` |
| `queued` / `claimed` > 10 min | *(nada)* | **varado**: nadie lo va a procesar |

Otros finales legítimos sin turno respondido: `message for an unconfigured WhatsApp number`
(número sin canal), `ignoring redelivered message` (duplicado), mensajes solo con clic de anuncio.

---

## 2. Fuente de verdad: la base (definitivo)

```bash
scripts/db/run-sql.sh scripts/db/triage-stranded-messages.sql
```

Solo lectura, no imprime texto de mensajes ni IDs de contacto completos (~1–2 min: lanza una
tarea Fargate en `-dbadmin`). Devuelve:

1. Conteo de `queued`/`claimed`/`failed` de 14 días. **`queued`/`claimed` con
   `older_than_10m > 0` = hay mensajes varados.**
2. Una fila por mensaje varado con `empty_conversation` (remitente sin teléfono → caso BSUID) y
   `no_contact_row` (el drain nunca lo tomará).
3. Fallos de los últimos 7 días con etapa y error.

> Ojo: si `conversation_id` está vacío, **la fila no dice quién escribió**. El texto está en
> `inbound_text`, pero el remitente solo se puede inferir del `provider_message_id` (ver §5).

---

## 3. Logs (CloudWatch `/ecs/whatsapp-agent`, retención 7 días)

Streams: `ecs/app/<task>` (agente), `cloudflared/...` (túnel), `alloy/...` (telemetría).
Los logs de la app son JSON (`msg`, `level`, `message_id`, `trace_id`, …).

### 3.1 Brecha recibidos vs. resueltos (Logs Insights)

Consola → CloudWatch → Logs Insights → grupo `/ecs/whatsapp-agent`:

```
filter msg in ["message received", "answered",
               "message held for staff: the conversation is handed off",
               "could not answer message", "could not send reply",
               "reply not sent: staff took the conversation while it was produced"]
| fields strcontains(msg, "message received") as rcv,
         if(ispresent(burst_size), burst_size, 0) as resolved_n
| stats sum(rcv) as received, sum(resolved_n) as resolved by bin(1d)
```

`received - resolved > 0` en un día cerrado = mensajes sin final. (Validada 2026-12-05: brecha
total 14 = los 14 varados.) En bins cortos (1h) puede haber ±1 en el borde de una ráfaga;
úsala por día o como pista, y confirma con §2.

### 3.2 Línea de tiempo de un periodo

```
filter @logStream like /^ecs\/app/
| filter msg not in ["knowledge entry skipped", "assistant ready", "telemetry export failed"]
| fields @timestamp, level, msg, message_id, contact, burst_size, error
| sort @timestamp asc
```

Un `message received` seguido de **nada** con su `message_id` (y sin `burst_size` posterior que
lo cubra) es el patrón del incidente.

### 3.3 Remitentes sin teléfono (BSUID)

El `wamid` codifica al remitente. Para teléfonos colombianos empieza `wamid.HBgMNTc` (`57…`);
para BSUID colombianos `wamid.HBgTQ08u` (`CO.`):

```
filter msg = "message received" and message_id like /^wamid\.HBg.Q08u/
| fields @timestamp, message_id, type
```

Decodificar uno: `echo 'HBgTQ08uMTcwODg2NTUwNDIzODcwNBUU' | base64 -d | strings` → `CO.1708865504238704`
(formato **no documentado** por Meta: sirve para triage, no para lógica).

### 3.4 Errores y avisos del agente (excluye ruido de arranque)

```
filter level in ["ERROR", "WARN"]
| filter msg not in ["knowledge entry skipped", "telemetry export failed"]
| stats count(*) by msg
```

Relevantes para este triage: `could not record the claim`, `could not answer message`,
`could not send reply`, `message for an unconfigured WhatsApp number`,
`the provider could not deliver a sent message` (ver §4).

### 3.5 Desde la terminal

```bash
aws logs filter-log-events --log-group-name /ecs/whatsapp-agent \
  --log-stream-name-prefix ecs/app \
  --start-time $(( ($(date +%s) - 86400) * 1000 )) \
  --filter-pattern '"message received"' \
  --query 'events[].message' --output text
```

Las trazas (`trace_id` en cada línea) están en Grafana Cloud Tempo y Langfuse, pero **solo para
mensajes que se respondieron**: un mensaje varado no deja traza útil.

---

## 4. Fallos de entrega a Meta (otro síntoma parecido)

`the provider could not deliver a sent message` con `error_code`:

| Código | Qué pasó | Acción |
|---|---|---|
| `131047` | pasaron >24 h desde el último mensaje del cliente; Meta rechaza texto libre | solo plantilla aprobada; la consola no lo muestra como error |
| `131053` | media inválida (p. ej. QR servido como `application/json`) | corregido en laguna v1.2.19 |
| `131062` | (BSUID) el tipo de mensaje no admite destinatario BSUID | plantillas de autenticación requieren teléfono |

---

## 5. Recuperar mensajes varados

1. Correr §2 y listar los varados.
2. Si tienen `conversation_id` (teléfono): normalmente es un bug del drain/lease; revisar
   `contact.lease_until` y logs `lease`.
3. Si `empty_conversation = t` (BSUID): **no se reprocesa solo.** Meta no reenvía un webhook que
   ya recibió 2xx. El remitente se infiere decodificando el `wamid` (§3.3). Pasados 24 h solo se
   puede escribir con plantilla, y a un BSUID solo vía `recipient` (sin teléfono). El backfill
   está en el plan de marketing-app.
4. Avisar a staff para contactar al cliente por otro canal si se identificó (Instagram, etc.).

---

## 6. Qué monitorear (hoy no hay alertas de esto)

Las alertas viven en Grafana (`observability/grafana/alert-rules.json` + `scripts/grafana-alerts.sh`),
no en CloudWatch.

| # | Señal | Fuente | Severidad | Estado |
|---|---|---|---|---|
| 1 | **Mensajes varados**: `message_turn` en `queued`/`claimed` > 10 min | métrica de la app (gauge del drain, plan marketing-app) | `page` | pendiente del fix |
| 2 | **Mensaje no enrutable**: log ERROR explícito cuando un mensaje no tiene identidad de contacto | `cloudwatch-logs` sobre el nuevo `msg` | `page` | pendiente del fix |
| 3 | Brecha recibidos − resueltos (§3.1) por día | `cloudwatch-logs` | `warning` | provisional, usable hoy (revisión diaria) |
| 4 | `message.claims{result="failed"}` > 0 | Mimir (`message.claims`) | `warning` | existe la métrica |
| 5 | `message.send_failures` sube / `message.replies` con fallo | Mimir | `warning` | existe la métrica |
| 6 | `the provider could not deliver a sent message` con `131047`/`131062` | `cloudwatch-logs` | `warning` | usable hoy |
| 7 | WhatsApp agent down (synthetic) | Prometheus `probe_success` | `page` | **ya existe** (`ops-whatsapp-agent-down`) |

Por qué #1 y #2 son las importantes: el incidente no tuvo **ninguna** señal (ni error, ni traza,
ni métrica de fallo). Un *healthcheck* verde no prueba que los mensajes se resuelvan; solo la
edad del mensaje más viejo sin resolver lo prueba.

Revisión manual mientras no exista #1: correr §2 una vez al día (o §3.1 sobre el día anterior).

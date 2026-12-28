# Triage: hay anuncios corriendo y llegan pocos mensajes de WhatsApp

**Pregunta típica:** "tengo anuncios activos y casi no entran mensajes: ¿se están perdiendo eventos?"

**Antecedente (2026-12-11):** chequeo completo de la cadena Meta → Cloudflare tunnel →
whatsapp-agent. Resultado: **la infraestructura recibía y resolvía todo**. El único problema
real encontrado fue otro: respuestas fuera de la ventana de 24 h (error Meta **131047**) que no
se entregan. Para mensajes que llegan y *no se resuelven*, ver
[whatsapp-mensajes-sin-resolver.md](whatsapp-mensajes-sin-resolver.md).

---

## 1. Checklist (en orden, ~5 min)

| # | Qué | Cómo | Sano si |
|---|---|---|---|
| 1 | Servicio arriba | `describe-services` (abajo) | `running == desired == 1`, último evento "steady state" |
| 2 | Alcanzable desde internet | `curl https://wa.laguna-escondida.com/healthz` y `/readyz` | ambos `200` (`readyz` ≠ 200 ⇒ ningún asistente publicado/listo) |
| 3 | Llegan mensajes | conteo diario de `message received` | volumen coherente con días anteriores |
| 4 | Todos terminan | histograma de mensajes del log | `message received` == `answered` + `message held for staff…` (+ merged) |
| 5 | Nada varado | log `messages are waiting with no outcome` | `count` no crece (14 = los BSUID viejos de 2026-12-02→05) |
| 6 | Webhook no rechaza | filtro `webhook` / `signature` / `ERROR` | sin rechazos de firma ni 4xx |
| 7 | Túnel estable | logs `cloudflared/*` | `ERR Connection terminated` solo en reinicios de tarea (deploys) |
| 8 | Entregas salientes | `the provider could not deliver a sent message` | sin 131047 (ver §3) |
| 9 | **Lado Meta** | App Dashboard + Ads Manager (§4) | conversaciones iniciadas ≈ `message received` |

> El cluster es `bryan-dev-cluster` (no `bryan-dev`). El servicio ECS tiene nombre generado por
> CFN (`bryan-dev-marketing-WhatsappAgentService…`). Logs en `/ecs/whatsapp-agent`,
> **retención 7 días**: para mirar más atrás hay que ir a Grafana.

---

## 2. Comandos

```bash
C=bryan-dev-cluster
SVC=$(aws ecs list-services --cluster $C --query "serviceArns[?contains(@,'WhatsappAgent')]" --output text)
aws ecs describe-services --cluster $C --services $SVC \
  --query 'services[0].{run:runningCount,desired:desiredCount,td:taskDefinition,events:events[0:6].[createdAt,message]}'

curl -s -o /dev/null -w "%{http_code}\n" https://wa.laguna-escondida.com/healthz
curl -s -o /dev/null -w "%{http_code}\n" https://wa.laguna-escondida.com/readyz
```

Mensajes recibidos por día (últimos 7 días):

```bash
aws logs filter-log-events --log-group-name /ecs/whatsapp-agent \
  --start-time $(( ($(date +%s)-7*86400)*1000 )) --filter-pattern '"message received"' \
  --query 'events[].message' --output text | tr '\t' '\n' | python3 -c "
import sys,json,collections
c=collections.Counter()
for l in sys.stdin:
  try: c[json.loads(l)['time'][:10]]+=1
  except: pass
for k in sorted(c): print(k,c[k])"
```

Histograma de todo lo que loguea la app (¿cada recibido tiene un final?):

```bash
aws logs filter-log-events --log-group-name /ecs/whatsapp-agent \
  --start-time $(( ($(date +%s)-3*86400)*1000 )) \
  --filter-pattern '-"waiting with no outcome" -"knowledge entry" -"telemetry"' \
  --query 'events[].message' --output text | tr '\t' '\n' | python3 -c "
import sys,json,collections
c=collections.Counter()
for l in sys.stdin:
  try: d=json.loads(l); c[(d.get('level'),d.get('msg'))]+=1
  except: pass
for k,v in c.most_common(40): print(v,k)"
```

Errores de webhook / entrega (app) y del túnel:

```bash
aws logs filter-log-events --log-group-name /ecs/whatsapp-agent --log-stream-name-prefix ecs/app \
  --start-time $(( ($(date +%s)-7*86400)*1000 )) \
  --filter-pattern '?webhook ?signature ?ERROR ?"could not deliver" ?"no sender"' \
  --query 'events[].message' --output text | tr '\t' '\n' | cut -c1-300 | sort | uniq -c | sort -rn

aws logs filter-log-events --log-group-name /ecs/whatsapp-agent --log-stream-name-prefix cloudflared \
  --start-time $(( ($(date +%s)-7*86400)*1000 )) --filter-pattern '?ERR ?WRN ?error' \
  --query 'events[].message' --output text | tr '\t' '\n' | sed -E 's/^[0-9TZ:.-]+ //' \
  | cut -c1-160 | sort | uniq -c | sort -rn
```

---

## 3. El problema real: error 131047 "Re-engagement message"

WhatsApp solo permite mensajes libres **dentro de las 24 h desde el último mensaje del
cliente**. Pasado eso, Meta acepta el envío pero **no lo entrega** y avisa por el webhook de
estado; la app lo loguea:

```
WARN the provider could not deliver a sent message  error_code=131047  error_title="Re-engagement message"
```

- 2026-12-05 → 12-11: **5 fallos**, todos al mismo destinatario (número colombiano terminado en
  …3781, decodificable del `wamid`), el último 2026-12-11 21:19 UTC.
- Con anuncios esto importa: un lead que staff contesta al día siguiente **se pierde en
  silencio** (el staff ve su mensaje enviado en la consola).
- **Arreglo:** responder dentro de 24 h, o reabrir la conversación con una **plantilla
  aprobada** (template). Pendiente evaluar: que la consola avise/bloquee al responder fuera de
  ventana, y una regla Grafana sobre `error_code=131047`.

---

## 4. Lo que no se ve desde AWS (lado Meta)

1. **Meta App Dashboard → WhatsApp → Configuration:** webhook
   `https://wa.laguna-escondida.com/webhook` verificado, campo **`messages` suscrito**, sin
   errores de entrega recientes.
2. **Ads Manager:** que el anuncio Click-to-WhatsApp apunte **al mismo número** del canal
   (`whatsapp-canal`) y comparar "conversaciones de mensajería iniciadas" con el conteo diario
   de `message received`.
   - Mucho mayor en Meta ⇒ Meta no nos está entregando eventos → revisar 1.
   - Similar ⇒ la infra está bien; el anuncio genera poco (creativo/segmentación/presupuesto).
3. **Prueba end-to-end:** escribir al número del negocio desde un teléfono, idealmente tocando el
   anuncio, y verificar en el log `message received` → `answered` en < 1 min.

---

## 5. Foto del 2026-12-11 (referencia)

| Ítem | Valor |
|---|---|
| Servicio | 1/1, task def rev 29 (v0.0.30), redeploy ~16:00 local ese día |
| `/healthz` `/readyz` | 200 / 200 |
| Recibidos por día | 12-05: 16 · 12-06: 14 · 12-07: 11 · 12-08: 14 · **12-09: 2** · 12-10: 6 · 12-11: 16 |
| Tipos (7 d) | 73 text · 3 location · 2 audio · 1 image, todos `whatsapp-canal` |
| Últimos 3 días | 24 recibidos = 20 `answered` + 4 `held for staff` |
| Varados | 14 (los BSUID viejos; no creció tras el fix v0.0.30) |
| Webhook | sin rechazos de firma ni errores |
| Túnel | desconexiones solo en los 3 reinicios de tarea; Meta reintenta webhooks |

Ruido conocido en los logs (no es el problema): `telemetry export failed … 127.0.0.1:4318
connection refused` al arrancar/apagar (la app arranca antes que Alloy), `knowledge entry
skipped` (contenido del asistente con placeholders), `reservas … delivery-server … tool_missing`
(`record_my_feedback` quitado en laguna v1.2.15 → reservas escalan a staff), `cloudflared
2026.10.3 is outdated`.

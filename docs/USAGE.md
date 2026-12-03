# Step-by-step guide: from deployment to the first message

This guide takes you from an empty server to an AI agent (n8n, Claude, Codex…) that reads your Kommo account and **sends WhatsApp/Instagram messages** to your leads. Follow the steps in order. Each one ends with a check, so you know it worked before going on.

Throughout the guide:
- `https://YOUR-SERVER` is your deployment's address, for example `https://kommo-mcp.example.com`.
- `yourcompany` is your Kommo subdomain (the part before `.kommo.com`).
- The commands are for **PowerShell** (Windows). On macOS or Linux the URLs and headers are the same.

## Contents

1. [What you need](#1-what-you-need)
2. [Deploy the server and set the admin token](#2-deploy-the-server-and-set-the-admin-token)
3. [Create a server access key](#3-create-a-server-access-key)
4. [Get the Kommo token and subdomain](#4-get-the-kommo-token-and-subdomain)
5. [Check the connection](#5-check-the-connection)
6. [Enable messaging (template + salesbot)](#6-enable-messaging-template--salesbot)
7. [Connect n8n](#7-connect-n8n)
8. [Send a message](#8-send-a-message)
9. [Endpoint reference](#9-endpoint-reference)
10. [Troubleshooting](#10-troubleshooting)

---

## 1. What you need

There are three different secrets. Do not mix them up:

| Secret | What it is | Who creates it | Where it goes |
|---|---|---|---|
| **`ADMIN_TOKEN`** | Password of the server's admin page `/admin` | You (random string, 24+ characters) | Environment variable of the server. **Never** in agents |
| **Access key** (`kmcp_…`) | Says *which agent may use your server* | The server (admin page or console) | Header `x-api-key` of each agent |
| **Kommo token** | Says *which Kommo account* the agent works on | Kommo (private integration, long-lived token) | Header `Authorization: Bearer …` of each agent |

You also need, for messaging, two IDs from the Kommo account: the **template ID** and the **salesbot ID** ([step 6](#6-enable-messaging-template--salesbot)).

## 2. Deploy the server and set the admin token

Deploy the Docker image as described in [DEPLOYMENT.md](DEPLOYMENT.md) (Easypanel, Coolify, plain Docker…). The essentials:

1. **Generate the admin token** on any computer with Node.js:

   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```

   Save the result in your password manager.
2. **Set it as an environment variable** of the app. In Easypanel: open the service, go to *Environment*, add `ADMIN_TOKEN=<the value>` and click *Save*:

   ```env
   ADMIN_TOKEN=paste-the-generated-value-here
   ```

3. **Mount a volume at `/app/data`.** In Easypanel this is under *Mounts* → *Add Volume*, mount path `/app/data`. Without it, the access keys are deleted on every redeploy.
4. **Deploy** (or *Redeploy* if the app already existed: environment changes only apply after a redeploy).

**Check:** open `https://YOUR-SERVER/health`. It must answer `{"ok":true,…}`. Then open `https://YOUR-SERVER/admin`. It must show a login page; if it answers 404, `ADMIN_TOKEN` is not set (or the app was not redeployed).

> `ADMIN_TOKEN` is not an access key and is never sent by agents. If it leaks, change it in the environment and redeploy: existing access keys keep working.

## 3. Create a server access key

Create **one key per agent or workflow** (for example "n8n production", "n8n tests", "Claude laptop"). Then you can revoke one without touching the others.

**Option A: admin page (easiest)**
1. Open `https://YOUR-SERVER/admin` and log in with `ADMIN_TOKEN`.
2. Write a name in *Name (who or what will use it)* and click *Create*.
3. Copy the key (`kmcp_…`). **It is shown only once**: the server keeps only its hash.

**Option B: server console** (Easypanel: the service's *Console* tab; Coolify: *Terminal*; Docker: `docker exec -it kommo-mcp sh`):

```sh
node dist/cli.js keys create "n8n production"
node dist/cli.js keys list
node dist/cli.js keys revoke <id>
```

**Option C: admin API** (for automation):

```powershell
$admin = @{ Authorization = "Bearer <ADMIN_TOKEN>" }
Invoke-RestMethod -Method Post -Uri "https://YOUR-SERVER/admin/api/keys" -Headers $admin -ContentType "application/json" -Body '{"label":"n8n production"}'
```

List keys with `Invoke-RestMethod -Uri "https://YOUR-SERVER/admin/api/keys" -Headers $admin`, and revoke one with `Invoke-RestMethod -Method Delete -Uri "https://YOUR-SERVER/admin/api/keys/<id>" -Headers $admin`.

**What changes:** until the first key exists, *anyone with a valid Kommo token* can use your server (the logs warn about it). As soon as one key exists, every request must send a valid key in the `x-api-key` header. Revoking a key takes effect within seconds, including OAuth connections made with it.

## 4. Get the Kommo token and subdomain

**Subdomain:** if you open Kommo at `https://yourcompany.kommo.com`, the subdomain is `yourcompany`.

**Long-lived token** (one per Kommo account):
1. In Kommo, go to **Settings → Integrations** and click **Create integration** (a private integration).
2. Give it a name (for example "MCP"), grant access to the account data, and save.
3. Open the integration, go to the **Keys and scopes** tab and click **Generate long-lived token**. Choose the expiry date.
4. Copy the token. Kommo shows it only once.

Important:
- **Use the same token everywhere for that account:** in the agent *and* to create the message template (step 6). Kommo only lets a token edit templates created with that same token.
- The token gives full access to the account. Keep it in the n8n credential (or your password manager), never in a prompt, a URL or a chat.
- If the token leaks, revoke it in the integration and generate a new one.

## 5. Check the connection

Before setting up any agent, check that the three values work. This lists the tools available to your connection:

```powershell
$h = @{ "Authorization" = "Bearer <KOMMO_TOKEN>"; "x-api-key" = "<ACCESS_KEY>" }
Invoke-RestMethod -Uri "https://YOUR-SERVER/api/v1/tools?subdomain=yourcompany" -Headers $h
```

And this reads the account (pipelines, stages, fields, users and salesbots):

```powershell
Invoke-RestMethod -Method Post -Uri "https://YOUR-SERVER/api/v1/tools/get_account_schema?subdomain=yourcompany" -Headers $h -ContentType "application/json" -Body '{"section":"pipelines"}' | ConvertTo-Json -Depth 10
```

**Check:** both answer `ok: true`. If not, see [Troubleshooting](#10-troubleshooting). `send_message` does not appear in the list yet: that is expected until step 6.

## 6. Enable messaging (template + salesbot)

The server sends messages the way Kommo allows it: it **writes the text into a chat template** and **launches a salesbot** that sends that template to the lead. That is why it needs one template and one salesbot. You set this up once per Kommo account.

### 6.1 Create the template (with the same Kommo token)

Templates made by hand in Kommo **cannot** be used: the API can only edit templates created with the same token. Create it with this call:

```powershell
$k = @{ Authorization = "Bearer <KOMMO_TOKEN>" }
$body = '[{"name":"MCP Message 1","content":"Template managed by the MCP (do not edit by hand)","is_editable":true,"type":"amocrm"}]'
(Invoke-RestMethod -Method Post -Uri "https://yourcompany.kommo.com/api/v4/chats/templates" -Headers $k -ContentType "application/json" -Body $body)._embedded.chat_templates | Select-Object id, name
```

Note the `id`: that is your **template ID**. If you have a copy of this repository, `npm run setup:templates` does the same (`$env:KOMMO_SUBDOMAIN="yourcompany"; $env:KOMMO_TOKEN="…"; npm run setup:templates`).

Do not edit this template in Kommo: the server rewrites it on every send.

### 6.2 Create the salesbot

1. In Kommo, open **Salesbot** (Settings → Communication tools → Salesbot, or from a pipeline's automations) and create a new bot. Name it, for example, "MCP sender".
2. Give it **one step only**: **Send message** → choose the template **MCP Message 1**. Nothing else: no conditions, no waits.
3. Save it.
4. Find the **salesbot ID**. The easiest way is to ask the server (it lists the account's salesbots):

   ```powershell
   Invoke-RestMethod -Method Post -Uri "https://YOUR-SERVER/api/v1/tools/get_account_schema?subdomain=yourcompany" -Headers $h -ContentType "application/json" -Body '{"section":"bots","refresh":true}' | ConvertTo-Json -Depth 10
   ```

   It is also in the bot list in Kommo (the `data-id` of the bot's row) or in `https://yourcompany.kommo.com/api/v4/bots`.

### 6.3 Add both IDs to the connection

Add `template_id` and `bot_id` to the agent's URL:

```text
https://YOUR-SERVER/mcp?subdomain=yourcompany&template_id=<TEMPLATE_ID>&bot_id=<BOT_ID>
```

(or send the headers `X-Kommo-Template-Id` and `X-Kommo-Bot-Id`). **The `send_message` tool only appears when both are set.** Without them the agent does not see it and will say it "cannot send messages".

**Check:** run the tool list from step 5 again, with `&template_id=…&bot_id=…` added to the URL. `send_message` must now be in the list.

> Several templates + salesbots (comma-separated: `template_id=1,2&bot_id=10,20`, one bot per template) let the server send to several leads in parallel. One pair is enough to start.

## 7. Connect n8n

### 7.1 The credential (once per Kommo account)

Create a credential of type **Multiple Headers Auth** (in n8n: *Credentials → Add credential → Multiple Headers Auth*) with two headers:

| Name | Value |
|---|---|
| `Authorization` | `Bearer <KOMMO_TOKEN>` (with the word `Bearer` and a space) |
| `x-api-key` | `<ACCESS_KEY>` (the `kmcp_…` key from step 3) |

If your server has no access keys yet, a **Bearer Auth** credential with the Kommo token is enough.

### 7.2 The MCP Client Tool node

Attach an **MCP Client Tool** node to the **AI Agent** node (*Tool* connector) and set:

| Field | Value |
|---|---|
| Endpoint | `https://YOUR-SERVER/mcp?subdomain=yourcompany&template_id=<TEMPLATE_ID>&bot_id=<BOT_ID>` |
| Server Transport | `HTTP Streamable` |
| Authentication | `Multiple Headers Auth` → the credential from 7.1 |
| Tools to Include | `All` |

Which URL depends on the kind of agent:

| Kind of agent | Endpoint |
|---|---|
| **Internal assistant** (your team asks: "send hello to Acme Store", "how many leads are in Negotiation?") | `…/mcp?subdomain=yourcompany&template_id=…&bot_id=…` |
| **Customer-facing agent** (answers the customer of one conversation, e.g. a WhatsApp webhook) | `…/mcp?subdomain=yourcompany&template_id=…&bot_id=…&lead_id={{ $json.LeadID }}` |

With `lead_id` the session is bound to **that lead**: the agent cannot read or write any other lead, so a customer cannot trick it into revealing another customer's data. Always use it for customer-facing agents.

### 7.3 The AI Agent node: System Message and Prompt

They are two different fields. **Do not put the same text in both.**

- **System Message** (*Options → System Message*): who the agent is and the rules. It does not change between runs.
- **Prompt (User Message):** the request of *this* run, usually from the trigger, e.g. `{{ $json.chatInput }}` with a Chat Trigger, or the customer's message from your webhook.

Example System Message for an internal assistant:

```text
You are the CRM assistant of <your company>. You work on the company's Kommo account through the Kommo tools.

- To find a lead or contact by name, phone or email, use search_leads or find_contact.
- To write to a customer, use send_message with the lead's ID. Write the message exactly as the user asked.
- Before sending, if several leads match the name, ask which one.
- After sending, confirm to the user who received the message and the result (sent / unconfirmed).
- If the result is "unconfirmed", do not send it again: tell the user.
- Notes (add_lead_note) are internal; the customer never sees them.
```

For a customer-facing agent, the System Message holds your business rules instead (see [AGENT_GUIDE.md](AGENT_GUIDE.md#example-client-prompt)). It never needs tool names or IDs.

**Check:** run the workflow with the prompt "list the pipelines". The agent should call `get_account_schema` and answer with your pipelines and stages.

## 8. Send a message

### 8.1 From the agent

With the setup above, a prompt like:

```text
Send "Hi, I'm Ana 👋" to the lead Acme Store
```

makes the agent:
1. call `search_leads { "query": "Acme Store" }` to get the lead's ID, then
2. call `send_message { "lead_id": 12345, "messages": [{ "text": "Hi, I'm Ana 👋" }] }`.

The answer tells you, for each message, whether it was `sent` (Kommo confirmed it) or `unconfirmed`.

### 8.2 Without AI (REST)

Every tool is also a plain HTTP endpoint (n8n *HTTP Request*, Make, Zapier, your backend). Send the same headers as the agent:

```powershell
$h = @{ "Authorization" = "Bearer <KOMMO_TOKEN>"; "x-api-key" = "<ACCESS_KEY>" }
$url = "https://YOUR-SERVER/api/v1/tools/send_message?subdomain=yourcompany&template_id=<TEMPLATE_ID>&bot_id=<BOT_ID>"
$body = @{
  lead_id  = 12345
  messages = @(
    @{ text = "Hi, I'm Ana 👋" },
    @{ text = "Shall we book a call?"; buttons = @(@{ type = "inline"; text = "Yes" }, @{ type = "inline"; text = "Later" }) },
    @{ text = "Here is our brochure 📄"; attachment = "https://example.com/brochure.pdf" }
  )
} | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Post -Uri $url -Headers $h -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($body))
```

In an n8n *HTTP Request* node: method `POST`, the same URL, the Multiple Headers credential from 7.1, *Body Content Type* `JSON`, and the body:

```json
{ "lead_id": 12345, "messages": [{ "text": "Hi, I'm Ana 👋" }] }
```

Message rules:
- 1 to 5 messages per call, sent in that order.
- Text up to 4096 characters, with emojis and line breaks.
- Up to 3 buttons, 20 characters each. `type: "inline"` (a reply button) or `type: "url"` with `url`. On channels without buttons (WhatsApp Lite) they become a numbered list in the text.
- One file per message (`attachment`): an https URL, base64, or a multipart upload. See [Attachments](../README.md#attachments-url-base64-or-binary).
- Add `"dry_run": true` to validate everything without sending.

### 8.3 Reading the result

```json
{ "ok": true, "result": { "lead_id": 12345, "all_confirmed": true,
  "results": [ { "status": "sent", "delivery_status": "…", "message_id": "…" } ] } }
```

| `status` | Meaning | What to do |
|---|---|---|
| `sent` | Kommo confirmed the outgoing message in the conversation | Nothing |
| `unconfirmed` | Kommo accepted the salesbot, but the message was not seen in time | **Do not resend** (it could arrive twice). Check the lead's chat in Kommo |

Things that block a send, even with everything configured:
- **The lead has no chat conversation** (it never wrote through WhatsApp/Instagram): the answer is a `VALIDATION` error and nothing is sent.
- **WhatsApp's 24-hour window:** if the customer has not written in the last 24 hours, WhatsApp only accepts approved WhatsApp templates. A free-text send ends as `unconfirmed`.
- **The channel is disconnected** in Kommo, or the salesbot has more steps than the single *Send message*.

## 9. Endpoint reference

| Route | Auth | What for |
|---|---|---|
| `POST /mcp` | Kommo token + access key | MCP endpoint for agents (n8n, Claude, Codex…). Settings go in the query string |
| `GET /api/v1/tools` | same | Tools enabled for this connection |
| `POST /api/v1/tools/<tool>` | same | Runs one tool over REST (JSON body = the tool's arguments) |
| `GET /api/v1/status` | same | Queues, limiters and send counters |
| `GET /health` | public | Health check |
| `GET /admin` | `ADMIN_TOKEN` (login page) | Create, view and revoke access keys |
| `GET`/`POST /admin/api/keys`, `DELETE /admin/api/keys/<id>` | `Authorization: Bearer <ADMIN_TOKEN>` | The same, as a JSON API |

Connection settings (query string or header) for `/mcp` and `/api/v1/…`:

| Query | Header | Required | What for |
|---|---|---|---|
| `subdomain` | `X-Kommo-Subdomain` | **yes** | The Kommo account |
| — | `Authorization: Bearer` or `X-Kommo-Token` | **yes** | Kommo long-lived token. Never in the URL |
| — | `x-api-key` | yes, once a key exists | Server access key |
| `template_id` + `bot_id` | `X-Kommo-Template-Id` + `X-Kommo-Bot-Id` | for messaging | Enables `send_message` |
| `lead_id` | `X-Kommo-Lead-Id` | customer-facing agents | Binds the session to one lead |
| `toolsets` | `X-Kommo-Toolsets` | no | e.g. `read` for a read-only assistant |
| `policy` | `X-Kommo-Policy` | no | What the agent may change (JSON) |
| `timezone` | `X-Kommo-Timezone` | no | e.g. `America/Bogota` |

Full details: [Connection settings](../README.md#connection-settings), [Tool reference](../README.md#tool-reference), [HTTP endpoints](../README.md#http-endpoints).

## 10. Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| `Invalid or missing credentials` (n8n) | The Endpoint has no `?subdomain=` or the credential has no token | Add `?subdomain=yourcompany`; check the `Authorization: Bearer …` header |
| `Invalid or missing server access key` | The server has access keys and the agent sent none, a wrong one or a revoked one | Add `x-api-key` to the credential; check the key at `/admin` |
| `Kommo rejected the token` | Token wrong, expired, revoked or from another account | Generate a new long-lived token (step 4) |
| `/admin` answers 404 | `ADMIN_TOKEN` not set, or the app was not redeployed | Set it (24+ characters) and redeploy |
| The agent says it cannot send messages, or `send_message` is missing | No `template_id` + `bot_id` in the Endpoint | Step 6.3 |
| `Template with id X not found` | The template was made by hand or with another token | Create it with the API call in 6.1 using the agent's token |
| `send_message` answers `unconfirmed` | WhatsApp 24 h window closed, channel disconnected, or the salesbot failed | Check the lead's chat in Kommo; do not resend |
| `VALIDATION` … no chat conversation | The lead never wrote through a chat channel | Messages can only go to leads with a conversation |
| `MCP error -32602` / `expected string, received object` | Older server version: the AI sent `{}` for an unused parameter | Update the server to the latest version (empty arguments are now ignored) |
| The agent answers about the prompt instead of doing it ("what does *text* mean?") | The Prompt field holds a field name or the System Message holds the request | Prompt = the request (`{{ $json.chatInput }}`); System Message = role and rules (7.3) |
| `NOT_FOUND` with suggestions | A stage, field or user name does not exist | Use the names the error suggests, or fix the prompt |
| Access keys gone after a redeploy | No volume at `/app/data` | Mount the volume and create the keys again |

More cases in the README's [Troubleshooting](../README.md#troubleshooting) and in [DEPLOYMENT.md](DEPLOYMENT.md#troubleshooting).

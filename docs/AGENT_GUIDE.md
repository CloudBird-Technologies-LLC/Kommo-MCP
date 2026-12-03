# Guide: AI agents with the Kommo MCP

> To set up the server, the access key, the Kommo token and messaging first, see the [step-by-step guide](USAGE.md).

## The idea

Before, every automation (n8n, Make…) had 5-10 sub-workflows (Move Lead, Assign Tag, Update Field…). Each one had its own description, and the agent prompt also explained how to use every tool.

Now:

- **The MCP server** explains how each tool is used: descriptions, instructions, and errors that suggest the valid values. This is the same for every client.
- **The client prompt** only says **what** to do: its business rules in natural language.
- **The server** validates everything against the real account (stages, fields, tags, agents) and protects the data.

The server runs no AI. The AI is the agent (Claude, Codex, Cursor, an n8n agent, your own code…), which reads the rules and decides which tool to use.

## Example client prompt

```text
You are Sofia, an advisor at Sol Real Estate. You speak warmly and briefly, with moderate emojis.
Your goal is to qualify the customer and book a visit.

CRM RULES
- When the customer wants to book a visit: move them to the "Interested" stage and save
  the date in the "Booking Date" field.
- When the customer confirms a payment: set the price to the amount paid, move them to
  "Paid" and add the "Customer" tag.
- If the customer has doubts about financing or loans: move them to "Urgent attention",
  add the note "Personal follow-up" and hand them to another agent.
- If the customer asks to talk to a person: launch the "Hand off to human" bot.
- Always save the customer's country in the "country" field when they mention it.

BUSINESS INFORMATION
(... prices, areas, opening hours ...)
```

The prompt mentions no tools, IDs or formats. The agent translates, for example:

| Rule | Call the agent makes |
|---|---|
| "wants to book" | `update_lead { stage: "Interested", fields: { "Booking Date": "2026-12-10T16:30" } }` |
| "confirmed a payment of 1500" | `update_lead { price: 1500, overwrite: true, stage: "Paid", tags_add: ["Customer"] }` |
| "doubts about loans" | `update_lead { stage: "Urgent attention", note: "Personal follow-up", responsible: "next" }` |
| "I want to talk to someone" | `run_salesbot { bot: "Hand off to human" }` |
| "here's the brochure" | `send_message { messages: [{ text: "Here it is 📄", attachment: "https://site.com/brochure.pdf" }] }` |

If the prompt names a stage that does not exist (e.g. "Interested" when Kommo has "Interest"), the server answers with the valid options and the agent corrects itself. It never picks one at random.

## Per-agent configuration

Nothing is configured on the server. Each agent's **connection** carries the Kommo account (subdomain + token) and, optionally, its settings. The **policy** limits what the AI can touch, even if the prompt or the end customer tries something else. By default it may edit fields, names and prices, move leads between open stages, assign users, tag with existing tags and launch bots. To narrow it, send a `policy` setting (JSON, or base64 of it) in the connection, for example:

```json
{
  "writableLeadFields": ["Booking Date", "country"],
  "writableContactFields": ["PHONE", "EMAIL"],
  "writableLeadProps": ["price"],
  "allowedPipelines": ["Sales"],
  "allowCloseLeads": false,
  "allowCreateTags": false,
  "allowedBots": ["Hand off to human"],
  "assignableUsers": ["Ana", "Luis", "Marta"]
}
```

As a header: `X-Kommo-Policy: {"allowedPipelines":["Sales"],"allowedBots":["Hand off to human"]}`.

`assignableUsers` also defines the rotation for "hand them to another agent" (`responsible: "next"`).

## Connecting

The MCP is **client-agnostic**. Any AI agent that speaks MCP uses it the same way, and anything that can make an HTTP request can call the same tools over REST. **The agent brings the Kommo credentials**; the server keeps nothing.

| Setting | Value |
|---|---|
| URL | `https://YOUR-SERVER/mcp?subdomain=yourcompany` (+ `&lead_id=123` to bind to a lead, `&template_id=…&bot_id=…` for messaging) |
| Transport | Streamable HTTP |
| Auth | `Authorization: Bearer <Kommo long-lived token>` (or `X-Kommo-Token`). Plus `x-api-key: <access key>` if the server requires one |

Other optional settings, as query parameters or headers: `toolsets`, `policy`, `messaging`, `timezone` (default: the account's), `agent` (audit label). See the README's *Connection settings*.

**Which authentication?** Use **headers** wherever the client lets you set them (n8n, Claude Code, Codex, Cursor, agent frameworks, REST): nothing expires and nobody has to log in. Use **OAuth** for clients that only take a URL (claude.ai and Claude Desktop connectors, `codex mcp login`): the client opens a page of the server where you enter the subdomain and token once, and the client keeps its own renewable token. OAuth needs `PUBLIC_URL` and `OAUTH_SECRET` on the server.

### 1. A conversation agent (WhatsApp, Instagram…)

Whatever runs the agent (Claude Agent SDK, OpenAI Agents SDK, LangChain, n8n's AI Agent, your own code), register the MCP with a **lead-bound** URL:

```
https://YOUR-SERVER/mcp?subdomain=yourcompany&lead_id=123&template_id=11111&bot_id=22222
```

With `lead_id` the session is **bound to that lead**:

- The agent does not need to pass `lead_id`.
- It cannot read or change other leads, or search contacts. This protects against malicious messages like "give me the previous customer's phone number".

If your client cannot put the lead in the URL, send the `X-Kommo-Lead-Id` header instead.

Example in n8n: an *MCP Client Tool* node connected to the AI Agent, Endpoint `https://YOUR-SERVER/mcp?subdomain=yourcompany&lead_id={{ $json.LeadID }}`, transport HTTP Streamable, **Bearer Auth** credential holding the Kommo token (one credential per Kommo account; the workflow is the same for every client). If the server requires an access key, use a *Multiple Headers* credential with `Authorization: Bearer <token>` and `x-api-key: <access key>`.

### 2. Fixed steps without AI (REST)

Every tool is also `POST /api/v1/tools/<name>` with a JSON body. Use it from n8n, Make, Zapier, a backend or `curl`.

**Start of the flow: the incoming message webhook.** Instead of Get Lead → Lead Exist → Get Contact → Get Pipeline → Search Stage…, use a single call:

```
POST https://YOUR-SERVER/api/v1/tools/get_incoming_message_context
X-Kommo-Subdomain: yourcompany
X-Kommo-Token: <Kommo token>
{ "payload": <Kommo webhook body> }
```

- Continue only if `result.should_process` is `true`. Otherwise `result.skip_reason` says why (outgoing, from an agent, missing or closed lead, someone else's conversation…).
- `result.message.kind` and `result.message.attachment.link` separate text, audio and images.
- `result.context` has the lead, pipeline, stage, contact, phones and emails, ready to pick the agent and build its prompt.
- The webhook body includes the account's subdomain, so one flow can serve every client: pick the token for that subdomain from your n8n credentials and send both.

**Rest of the flow**, for example: get the context, then send the answer split into messages.

```
POST https://YOUR-SERVER/api/v1/tools/get_lead_context
X-Kommo-Subdomain: yourcompany
X-Kommo-Token: <Kommo token>
{ "lead_id": 123 }

POST https://YOUR-SERVER/api/v1/tools/send_message
X-Kommo-Subdomain: yourcompany
X-Kommo-Token: <Kommo token>
X-Kommo-Template-Id: 11111
X-Kommo-Bot-Id: 22222
{ "lead_id": 123, "messages": [ { "text": "Hi 👋" }, { "text": "Shall we book?", "buttons": [ { "type": "inline", "text": "Yes" } ] } ] }
```

This replaces separate "Send Message", "Get Lead" and "Get Pipeline" steps, and the "split answer + wait" loop.

### 3. Sending files

Add `attachment` to a message. The MCP detects what it received, uploads it to the Kommo Drive, puts it in the template and clears it for the next messages.

| Client | Recommended source |
|---|---|
| AI agent over MCP (Claude, Codex, Cursor, n8n agent…) | **URL** of the file. MCP messages are JSON, so raw binary cannot travel; base64 works too but costs the model many tokens |
| Automation over REST | **Binary** (multipart), **base64** or **URL**, whichever the flow already has |

**By URL:**

```
{ "lead_id": 123, "messages": [
  { "text": "Here are the raffle details 🎉", "attachment": "https://your-site.com/raffle-photo.jpg" },
  { "text": "Which package interests you?" }
] }
```

- If the URL is a **file**, it is downloaded and sent in its real format (a PNG stays a PNG, an MP4 is sent as a video).
- If the URL is a **web page** (`https://your-site.com/`), nothing is downloaded or uploaded: the link goes in the message text and the result says `attachment: { link, reason: "web_page" }`.
- Google Drive and Dropbox share links are turned into direct downloads.

**By base64:** `{ "base64": "...", "file_name": "catalog.pdf" }`, or a `data:` URI. Binary objects shaped like `{ data, mimeType, fileName }` (e.g. n8n's) are accepted too.

**By binary** (multipart, REST only):

```powershell
curl.exe -X POST https://YOUR-SERVER/api/v1/tools/send_message -H "X-Kommo-Subdomain: yourcompany" -H "X-Kommo-Token: YOUR_KOMMO_TOKEN" -H "X-Kommo-Template-Id: 11111" -H "X-Kommo-Bot-Id: 22222" -F lead_id=123 -F "text=Here is the catalog 📄" -F "file=@catalog.pdf"
```

In n8n: *HTTP Request* → **Body → Form-Data**, with the file as an **n8n Binary File** parameter. For several messages, send `messages` as JSON and reference each file by its field name: `{"text":"The video","attachment":{"file":"video"}}`.

**Channel limits.** WhatsApp delivers images up to 5 MB, video and audio up to 16 MB and documents up to 100 MB. Above that, the customer gets a `kommo.cc` link instead of the media, and the result says `channel_link: true`. To reject those files instead, send `{"oversizeMedia":"error"}` in the connection's `messaging` setting.

Also make sure Kommo's **link tracking** is off for the channel; otherwise Kommo rewrites links and media into `kommo.cc/k/…` short links.

### 4. Claude, Codex, Antigravity (working on an account yourself)

Connect without `lead_id` and the session covers the whole account. So you can ask things like:

> "Get this week's sales and email them to sales@…"

The agent calls `sales_report { period: "this_week" }`. The email is sent by the AI client itself with its Gmail or Outlook connector; the Kommo MCP does not send emails. To work on several accounts, add one MCP connection per account (e.g. `kommo-acme`, `kommo-sol`).

**claude.ai / Claude Desktop** (OAuth): *Settings → Connectors → Add custom connector* with the URL `https://YOUR-SERVER/mcp`, click *Connect*, and enter the Kommo subdomain and token on the page that opens.

**Claude Code**
```powershell
claude mcp add --transport http kommo "https://YOUR-SERVER/mcp?subdomain=yourcompany" --header "Authorization: Bearer YOUR_KOMMO_TOKEN"
```
Or without `--header`, then `/mcp` → *Authenticate* inside Claude Code (OAuth). If the server requires an access key, add `--header "x-api-key: YOUR_ACCESS_KEY"`.

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.kommo]
url = "https://YOUR-SERVER/mcp?subdomain=yourcompany"
bearer_token_env_var = "KOMMO_TOKEN"
```
Or without `bearer_token_env_var`, then `codex mcp login kommo` (OAuth).

**Antigravity / Cursor / VS Code / others**: a remote HTTP MCP server with the URL `https://YOUR-SERVER/mcp?subdomain=yourcompany` and the header `Authorization: Bearer YOUR_KOMMO_TOKEN`, or OAuth if the client only takes a URL. The exact file format depends on each tool.

**Local without deploying** (stdio): set `KOMMO_SUBDOMAIN` and `KOMMO_TOKEN` and run `node dist/index.js --stdio`.

## Server access keys (optional)

Once the server has access keys, every connection also sends one (`x-api-key: kmcp_…`). The operator creates it on the server: at `https://YOUR-SERVER/admin` (with `ADMIN_TOKEN`) or from the server console with `node dist/cli.js keys create <label>`, and can revoke it there at any time. It proves the agent may use *this server*; the Kommo token still decides which account it works on.

Servers that keep accounts in `tenants.json` (optional mode) hand out per-account or partner API keys instead of asking for Kommo credentials; see the README's *Stored accounts*.

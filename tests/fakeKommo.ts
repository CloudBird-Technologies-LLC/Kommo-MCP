import type { KChatTemplate, KContact, KLead } from "../src/kommo/types.js";

/** In-memory Kommo API simulator for tests. */
export function createFakeKommo() {
  const calls: Array<{ method: string; path: string; body?: unknown; at: number }> = [];
  let eventSeq = 0;
  const events: Array<{ id: string; type: string; entity_id: number; entity_type: string; created_at: number }> = [];
  const templates = new Map<number, KChatTemplate>([
    [501, { id: 501, name: "IA 1", content: "", buttons: [] }],
    [502, { id: 502, name: "IA 2", content: "", buttons: [] }],
    // Made by hand in Kommo: this token cannot edit it
    [600, { id: 600, name: "Hecha a mano", content: "Hola", buttons: [] }],
  ]);
  /** Templates the token cannot edit (Kommo answers "not found" to a PATCH). */
  const foreign = new Set<number>([600]);
  let templateSeq = 700;
  const delivered: Array<{ leadId: number; text: string; templateId: number; attachment?: string | null }> = [];
  /** Template each bot sends. */
  const botTemplate = new Map<number, number>([
    [901, 501],
    [902, 502],
  ]);

  const leads = new Map<number, KLead>([
    [
      100,
      {
        id: 100, name: "Lead Ana", price: 0, responsible_user_id: 1, status_id: 11, pipeline_id: 1,
        created_at: 1_700_000_000, updated_at: 1_700_000_000,
        custom_fields_values: [
          { field_id: 2001, field_name: "Interés", field_type: "select", values: [{ value: "Alto", enum_id: 31 }] },
        ],
        _embedded: { tags: [{ id: 71, name: "VIP" }], contacts: [{ id: 300, is_main: true }] },
      },
    ],
    [
      102,
      {
        id: 102, name: "Lead sin contacto válido", price: 0, responsible_user_id: 1, status_id: 142, pipeline_id: 1,
        created_at: 1_700_000_000, updated_at: 1_700_000_000, custom_fields_values: null,
        _embedded: { tags: [], contacts: [{ id: 399, is_main: true }] },
      },
    ],
    [
      101,
      {
        id: 101, name: "Lead Beto", price: 0, responsible_user_id: 1, status_id: 12, pipeline_id: 1,
        created_at: 1_700_000_000, updated_at: 1_700_000_000, custom_fields_values: null,
        _embedded: { tags: [], contacts: [{ id: 301, is_main: true }] },
      },
    ],
  ]);
  const contacts = new Map<number, KContact>([
    [
      300,
      {
        id: 300, name: "Ana", responsible_user_id: 1,
        custom_fields_values: [
          { field_id: 3001, field_code: "PHONE", field_name: "Teléfono", values: [{ value: "+5215511112222", enum_code: "WORK" }] },
        ],
      },
    ],
    [301, { id: 301, name: "Beto", responsible_user_id: 1, custom_fields_values: null }],
  ]);

  const pipelines = [
    {
      id: 1, name: "Ventas", sort: 1, is_main: true, is_archive: false,
      _embedded: {
        statuses: [
          { id: 10, name: "Incoming leads", sort: 0, is_editable: false, pipeline_id: 1, type: 1 },
          { id: 11, name: "Nuevo", sort: 10, is_editable: true, pipeline_id: 1, type: 0 },
          { id: 12, name: "Calificado", sort: 20, is_editable: true, pipeline_id: 1, type: 0 },
          { id: 142, name: "Ganado", sort: 1000, is_editable: false, pipeline_id: 1, type: 0 },
          { id: 143, name: "Perdido", sort: 1001, is_editable: false, pipeline_id: 1, type: 0 },
        ],
      },
    },
  ];
  const leadFields = [
    { id: 2001, name: "Interés", code: null, type: "select", enums: [{ id: 31, value: "Alto" }, { id: 32, value: "Bajo" }] },
    { id: 2002, name: "Presupuesto", code: null, type: "numeric", enums: null },
    { id: 2003, name: "Fecha de cita", code: null, type: "date_time", enums: null },
    { id: 2004, name: "Notas internas", code: null, type: "textarea", enums: null },
  ];
  const contactFields = [
    { id: 3001, name: "Teléfono", code: "PHONE", type: "multitext", enums: [{ id: 1, value: "WORK" }] },
    { id: 3002, name: "Email", code: "EMAIL", type: "multitext", enums: [{ id: 2, value: "WORK" }] },
  ];

  /** Conversations (talks): 7001 belongs to lead 100, 7003 to 101; 7002 is another lead's. */
  const talk = (id: number, lead: number, contact: number) =>
    ({ talk_id: id, entity_id: lead, entity_type: "lead", contact_id: contact, origin: "waba", status: "in_work", is_in_work: true, is_read: false, updated_at: 1_700_000_000 });
  const talks = new Map<number, Record<string, unknown>>([[7001, talk(7001, 100, 300)], [7002, talk(7002, 555, 999)], [7003, talk(7003, 101, 301)]]);
  /** Messages per conversation (what the bot "sends" shows up here as outgoing). */
  const talkMessages = new Map<number, Array<{ id: string; type: string; text: string; created_at: number; delivery_status: string }>>();
  /** Simulates a token without the list_external_messages scope. */
  const flags = { messagesForbidden: false };
  /** Leads in "Incoming leads" (Kommo does not return them from /api/v4/leads). */
  const unsorted = [{ pipeline_id: 1, created_at: 1_700_000_500, lead: { id: 150, name: "Lead #150", status_id: 10, price: 0 }, contact: 350 }];

  /** Simulated Kommo Drive: multi-part upload sessions (upload URLs are signed, no token). */
  const drive = { sessions: new Map<string, { name: string; size: number; received: number; mime: string }>(), files: [] as Array<{ uuid: string; name: string; size: number }>, partAuth: [] as boolean[], maxPart: 4 };
  let driveSeq = 0;

  const json = (status: number, body: unknown) =>
    new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname;
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body, at: Date.now() });

    // Tokens starting with "revoked" are rejected like an expired/revoked Kommo token
    if (/^Bearer revoked/.test(new Headers(init?.headers).get("authorization") ?? "")) {
      return json(401, { title: "Unauthorized", status: 401 });
    }
    if (method === "GET" && path === "/api/v4/account" && url.searchParams.get("with") === "datetime_settings") {
      return json(200, { id: 1, subdomain: url.hostname.split(".")[0], _embedded: { datetime_settings: { timezone: "America/Bogota" } } });
    }
    if (method === "GET" && path === "/api/v4/account" && url.searchParams.get("with") === "drive_url") {
      return json(200, { id: 1, drive_url: "https://drive-c.kommo.com" });
    }
    if (url.hostname === "drive-c.kommo.com") {
      if (method === "POST" && path === "/v1.0/sessions") {
        const tokenId = `s${++driveSeq}`;
        drive.sessions.set(tokenId, { name: body.file_name, size: body.file_size, received: 0, mime: body.content_type });
        return json(200, { session_id: driveSeq, upload_url: `https://drive-c.kommo.com/v1.0/sessions/upload/${tokenId}-0`, max_part_size: drive.maxPart, max_file_size: 314572800 });
      }
      const up = /^\/v1\.0\/sessions\/upload\/(s\d+)-(\d+)$/.exec(path);
      if (method === "POST" && up) {
        drive.partAuth.push(new Headers(init?.headers).has("authorization"));
        const sess = drive.sessions.get(up[1]!)!;
        sess.received += (init!.body as Uint8Array).length;
        if (sess.received < sess.size) return json(202, { next_url: `https://drive-c.kommo.com/v1.0/sessions/upload/${up[1]}-${Number(up[2]) + 1}`, session_id: 1 });
        const file = { uuid: `uuid-${drive.files.length + 1}`, name: sess.name.replace(/\.[^.]+$/, ""), size: sess.size };
        drive.files.push(file);
        return json(200, { ...file, type: "image", metadata: { mime_type: sess.mime } });
      }
    }
    if (method === "GET" && path === "/api/v4/leads/pipelines") return json(200, { _embedded: { pipelines } });
    if (method === "GET" && path === "/api/v4/leads/custom_fields") return json(200, { _embedded: { custom_fields: leadFields } });
    if (method === "GET" && path === "/api/v4/contacts/custom_fields") return json(200, { _embedded: { custom_fields: contactFields } });
    if (method === "GET" && path === "/api/v4/users") return json(200, { _embedded: { users: [{ id: 1, name: "Laura", email: "laura@x.com", rights: { is_active: true } }, { id: 2, name: "Pedro", email: "pedro@x.com", rights: { is_active: true } }, { id: 3, name: "Inactivo", email: "i@x.com", rights: { is_active: false } }] } });
    if (method === "GET" && path === "/api/v4/bots") return json(200, { _embedded: { items: [{ id: 901, name: "Bot IA 1" }, { id: 902, name: "Bot IA 2" }, { id: 950, name: "Bot Bienvenida" }] } });
    if (method === "GET" && path === "/api/v4/leads/tags") return json(200, { _embedded: { tags: [{ id: 71, name: "VIP" }, { id: 72, name: "Interesado" }] } });

    let m = /^\/api\/v4\/leads\/(\d+)$/.exec(path);
    if (m) {
      const lead = leads.get(Number(m[1]));
      if (method === "GET") return lead ? json(200, lead) : new Response(null, { status: 204 });
      if (method === "PATCH" && lead) {
        if (body.status_id) lead.status_id = body.status_id;
        if (body.price !== undefined) lead.price = body.price;
        if (body.name !== undefined) lead.name = body.name;
        if (body.pipeline_id) lead.pipeline_id = body.pipeline_id;
        if (body.responsible_user_id) lead.responsible_user_id = body.responsible_user_id;
        if (body._embedded?.tags) {
          lead._embedded!.tags = body._embedded.tags.map((t: { id?: number; name?: string }) => ({ id: t.id ?? 999, name: t.name ?? `#${t.id}` }));
        }
        if (body.custom_fields_values) {
          for (const cf of body.custom_fields_values) {
            const list = (lead.custom_fields_values ??= []);
            const i = list.findIndex((x) => x.field_id === cf.field_id);
            if (i >= 0) list[i] = cf;
            else list.push(cf);
          }
        }
        return json(200, { id: lead.id });
      }
    }
    m = /^\/api\/v4\/contacts\/(\d+)$/.exec(path);
    if (m) {
      const c = contacts.get(Number(m[1]));
      if (method === "GET") return c ? json(200, c) : new Response(null, { status: 204 });
      if (method === "PATCH" && c) {
        for (const cf of body.custom_fields_values ?? []) {
          const list = (c.custom_fields_values ??= []);
          const i = list.findIndex((x) => x.field_id === cf.field_id);
          if (i >= 0) list[i] = { ...list[i]!, values: cf.values };
          else list.push(cf);
        }
        return json(200, { id: c.id });
      }
    }

    if (method === "POST" && path === "/api/v4/chats/templates") {
      const created = (body as Array<{ name: string; content: string }>).map((t) => {
        const tpl: KChatTemplate = { id: ++templateSeq, name: t.name, content: t.content, buttons: [], is_editable: true, type: "amocrm" };
        templates.set(tpl.id, tpl);
        return { id: tpl.id, name: tpl.name };
      });
      return json(200, { _embedded: { chat_templates: created } });
    }
    if (method === "GET" && path === "/api/v4/chats/templates") {
      return json(200, { _embedded: { chat_templates: [...templates.values()] } });
    }
    if (method === "PATCH" && path === "/api/v4/chats/templates") {
      for (const t of body) {
        const tpl = foreign.has(t.id) ? undefined : templates.get(t.id);
        if (!tpl) return json(400, { errors: [{ code: "EntityNotFound", path: "id", detail: `Template with id ${t.id} not found` }], title: "Bad Request", status: 400, detail: "Invalid request items" });
        // Real Kommo behavior: [] is rejected; omitting/null keeps the previous buttons
        if (Array.isArray(t.buttons) && t.buttons.length === 0) {
          return json(400, { "validation-errors": [{ request_id: "0", errors: [{ code: "TooFew", path: "buttons", detail: "This collection should contain 1 element or more." }] }] });
        }
        if (typeof t.content === "string") tpl.content = t.content;
        if (typeof t.name === "string") tpl.name = t.name;
        if (Array.isArray(t.buttons)) tpl.buttons = t.buttons; // [null] = no valid buttons (real behavior)
        if ("attachment" in t) tpl.attachment = t.attachment; // omit = keep; null = remove (real behavior)
      }
      return json(200, { _embedded: { chat_templates: body } });
    }
    m = /^\/api\/v4\/chats\/templates\/(\d+)$/.exec(path);
    if (m && method === "GET") return json(200, templates.get(Number(m[1])));

    m = /^\/api\/v4\/bots\/(\d+)\/run$/.exec(path);
    if (m && method === "POST") {
      const botId = Number(m[1]);
      const tplId = botTemplate.get(botId);
      const leadId = body.entity_id;
      // the bot reads the template a bit later (asynchronously), as in Kommo
      setTimeout(() => {
        if (tplId) {
          const att = templates.get(tplId)!.attachment?.name;
          delivered.push({ leadId, text: templates.get(tplId)!.content, templateId: tplId, ...(att ? { attachment: att } : {}) });
          events.push({ id: `e${++eventSeq}`, type: "outgoing_chat_message", entity_id: leadId, entity_type: "lead", created_at: Math.floor(Date.now() / 1000) });
          const t = [...talks.values()].find((x) => x.entity_id === leadId);
          if (t) {
            const list = talkMessages.get(t.talk_id as number) ?? [];
            list.push({ id: `m${++eventSeq}`, type: "outgoing", text: templates.get(tplId)!.content, created_at: Math.floor(Date.now() / 1000), delivery_status: "sent" });
            talkMessages.set(t.talk_id as number, list);
          }
        }
      }, 30);
      return new Response("", { status: 202 });
    }

    if (method === "GET" && path === "/api/v4/events") {
      const leadId = Number(url.searchParams.get("filter[entity_id]"));
      const from = Number(url.searchParams.get("filter[created_at][from]") ?? 0);
      const list = events.filter((e) => e.entity_id === leadId && e.created_at >= from);
      return list.length ? json(200, { _embedded: { events: list } }) : new Response(null, { status: 204 });
    }

    m = /^\/api\/v4\/talks\/(\d+)$/.exec(path);
    if (m && method === "GET") {
      const t = talks.get(Number(m[1]));
      return t ? json(200, t) : new Response(null, { status: 204 });
    }
    m = /^\/api\/v4\/talks\/(\d+)\/messages$/.exec(path);
    if (m && method === "GET") {
      // Without list_external_messages Kommo answers 403 with a JSON body (not an IP block)
      if (flags.messagesForbidden) return json(403, { title: "Forbidden", type: "https://httpstatus.es/403", status: 403, detail: "Invalid scope" });
      return json(200, { _embedded: { messages: talkMessages.get(Number(m[1])) ?? [] } });
    }
    if (method === "GET" && path === "/api/v4/talks") {
      const lead = Number(url.searchParams.get("filter[entity_id]"));
      const list = [...talks.values()].filter((t) => t.entity_id === lead);
      return list.length ? json(200, { _embedded: { talks: list } }) : new Response(null, { status: 204 });
    }
    if (method === "GET" && path === "/api/v4/leads/unsorted") {
      return json(200, { _embedded: { unsorted: unsorted.map((u) => ({ pipeline_id: u.pipeline_id, created_at: u.created_at, _embedded: { leads: [u.lead], contacts: [{ id: u.contact }] } })) } });
    }
    if (method === "GET" && path === "/api/v4/leads") {
      const q = (url.searchParams.get("query") ?? "").toLowerCase();
      const list = [...leads.values()].filter((l) => !q || l.name.toLowerCase().includes(q));
      return list.length ? json(200, { _embedded: { leads: list } }) : new Response(null, { status: 204 });
    }
    if (method === "GET" && path === "/api/v4/contacts") {
      const q = (url.searchParams.get("query") ?? "").toLowerCase();
      const all = [...contacts.values(), { id: 350, name: "Florama", responsible_user_id: 1, custom_fields_values: null }];
      const list = all.filter((c) => c.name.toLowerCase().includes(q));
      return list.length ? json(200, { _embedded: { contacts: list } }) : new Response(null, { status: 204 });
    }

    if (method === "POST" && path === "/api/v4/leads/notes") return json(200, { _embedded: { notes: [{ id: 7001 }] } });
    if (method === "POST" && path === "/api/v4/tasks") return json(200, { _embedded: { tasks: [{ id: 8001 }] } });

    return json(404, { title: "Not found" });
  };

  return { fetchImpl, calls, leads, contacts, templates, botTemplate, foreign, delivered, pipelines, talks, talkMessages, flags, drive };
}

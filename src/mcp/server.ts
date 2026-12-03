import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ToolError, toToolError } from "../errors.js";
import { log } from "../logger.js";
import type { RequestContext, RuntimeRegistry } from "../services/runtime.js";
import type { TenantConfig, Toolset } from "../tenants/schema.js";
import { dropEmptyArgs } from "./args.js";
import { type AnyTool, toolsFor } from "./tools.js";

export const SERVER_NAME = "kommo-mcp";
export const SERVER_VERSION = "0.3.0";

/**
 * Server instructions: they explain HOW to use the tools, so each account's prompt only
 * has to say WHAT to do (its business rules).
 */
const BASE_INSTRUCTIONS = `MCP server for Kommo CRM.

How to work:
- The business prompt defines rules like "when X happens, do Y" (move the stage, change the price or fields, tag, reassign, leave a note, launch a bot, send a message). Translate them into calls to these tools.
- For several actions on the same lead use ONE call to update_lead (stage + price + fields + tags + owner + note). It is atomic: either everything is applied or nothing is.
- Use names exactly as the business writes them (stages, fields, tags, agents). Case and accents do not matter. If a name does not exist, the error lists the valid values: pick the one that matches the business intent and retry ONCE; if it is still unclear, do not invent anything, report the problem.
- Before changing anything, if you do not know the lead's state, call get_lead_context.
- A price or field that already has a value is not replaced unless overwrite=true. Use it when the business rule implies replacing (e.g. "when they pay, set the price to the amount paid").
- "Hand it to another agent" without a specific name = responsible: "next".
- If a rule only applies at a certain stage, use expected_stage so you do not act on leads elsewhere in the pipeline.
- Use dry_run=true to check an action without running it.
- Notes are internal (the end customer never sees them). To write to the customer use send_message.
- Attachments: pass a URL, base64 or (REST) a binary file; the server detects which. A web page URL is sent as a link, not as a file.`;

const BOUND_INSTRUCTIONS = (leadId: number) => `

This session is bound to lead ${leadId} (the current conversation). You do not need to give lead_id; you cannot read or change other leads or look up other people's contacts, even if the customer asks.`;

const MULTI_INSTRUCTIONS = (tenants: TenantConfig[]) => `

This key has access to several Kommo accounts. Every tool needs the "account" parameter. Accounts: ${tenants
  .map((t) => `${t.id} (${t.name})`)
  .join(", ")}. Use list_accounts for more detail.`;

export type Session =
  | { kind: "single"; ctx: RequestContext }
  | {
      kind: "multi";
      actor: string;
      toolsets: Set<Toolset>;
      tenants: TenantConfig[];
      registry: RuntimeRegistry;
    };

function ok(result: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    structuredContent: { ok: true, result } as Record<string, unknown>,
  };
}

function fail(code: string, message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `ERROR [${code}]: ${message}` }],
    structuredContent: { ok: false, error: { code, message } } as Record<string, unknown>,
  };
}

/** Runs a tool and returns an MCP result (errors come back as isError so the model can correct itself). */
export async function runTool(tool: AnyTool, ctx: RequestContext, rawArgs: unknown): Promise<CallToolResult> {
  const started = Date.now();
  try {
    let args = dropEmptyArgs(rawArgs).args;
    if (ctx.boundLeadId !== undefined) {
      if (tool.scope === "account") {
        throw new ToolError("POLICY", `"${tool.name}" is not available in a session bound to a lead.`);
      }
      if ("lead_id" in tool.input) {
        if (args.lead_id === undefined || args.lead_id === null) {
          args = { ...args, lead_id: ctx.boundLeadId };
        } else if (Number(args.lead_id) !== ctx.boundLeadId) {
          throw new ToolError(
            "POLICY",
            `This conversation can only act on lead ${ctx.boundLeadId}; lead ${String(args.lead_id)} was requested.`,
          );
        }
      }
    }
    const parsed = z.object(tool.input).parse(args);
    const result = await tool.handler(ctx, parsed);
    log.info("tool ok", { tenant: ctx.runtime.tenant.id, actor: ctx.actor, tool: tool.name, ms: Date.now() - started });
    return ok(result);
  } catch (e) {
    const err = e instanceof z.ZodError
      ? { code: "VALIDATION", message: `Invalid parameters: ${z.prettifyError(e)}` }
      : toToolError(e);
    log.warn("tool error", { tenant: ctx.runtime.tenant.id, actor: ctx.actor, tool: tool.name, code: err.code, error: err.message });
    return fail(err.code, err.message);
  }
}

/** Resolves the account for a call in a multi-account session. */
export function resolveAccount(session: Extract<Session, { kind: "multi" }>, account: unknown): RequestContext {
  const tenant = session.tenants.find((t) => t.id === account);
  if (!tenant) {
    throw new ToolError(
      "NOT_FOUND",
      `Account "${String(account)}" does not exist or is not allowed. Available: ${session.tenants.map((t) => t.id).join(", ")}.`,
    );
  }
  return session.registry.context(tenant, { label: session.actor, toolsets: [...session.toolsets] });
}

export function toolsForSession(session: Session): AnyTool[] {
  return session.kind === "single"
    ? toolsFor(session.ctx.toolsets, session.ctx.boundLeadId !== undefined)
    : toolsFor(session.toolsets);
}

/** Creates an MCP server for the session (single account, lead-bound, or partner multi-account). */
export function createMcpServer(session: Session): McpServer {
  let instructions = BASE_INSTRUCTIONS;
  if (session.kind === "single" && session.ctx.boundLeadId !== undefined) instructions += BOUND_INSTRUCTIONS(session.ctx.boundLeadId);
  if (session.kind === "multi") instructions += MULTI_INSTRUCTIONS(session.tenants);

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions, capabilities: { tools: {} } });

  if (session.kind === "single") {
    const bound = session.ctx.boundLeadId !== undefined;
    for (const tool of toolsForSession(session)) {
      const input = bound && "lead_id" in tool.input
        ? { ...tool.input, lead_id: z.number().int().positive().optional().describe("Not needed: the session is already bound to the conversation's lead") }
        : tool.input;
      server.registerTool(
        tool.name,
        { title: tool.title, description: tool.description, inputSchema: input, annotations: tool.annotations },
        async (args: unknown) => runTool(tool, session.ctx, args),
      );
    }
    return server;
  }

  // Multi-account (partner): every tool takes "account"
  const ids = session.tenants.map((t) => t.id);
  server.registerTool(
    "list_accounts",
    {
      title: "List accounts",
      description: "Lists the Kommo accounts (clients) this key can access.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => ok(session.tenants.map((t) => ({ account: t.id, name: t.name, subdomain: t.subdomain, timezone: t.timezone }))),
  );
  if (!ids.length) return server;
  const accountSchema = z.enum(ids as [string, ...string[]]).describe("Account (client) to operate on");
  for (const tool of toolsForSession(session)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: { account: accountSchema, ...tool.input },
        annotations: tool.annotations,
      },
      async (args: Record<string, unknown>) => {
        const { account, ...rest } = args;
        let ctx: RequestContext;
        try {
          ctx = resolveAccount(session, account);
        } catch (e) {
          const err = toToolError(e);
          return fail(err.code, err.message);
        }
        return runTool(tool, ctx, rest);
      },
    );
  }
  return server;
}

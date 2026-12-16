import {
  createMcpHandler,
  McpServer,
  type AuthInfo,
  type CallToolResult,
  type ServerContext,
  type StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';
import type { z } from 'zod';

import {
  MCP_INSTRUCTIONS,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
} from '@/lib/ai-connector/constants';
import { hasScope } from '@/lib/ai-connector/scopes';

import { registerFollioAppPages, toolUiMeta } from './apps/pages';
import { MCP_TOOLS, toolInputSchemas, type JsonSchema, type McpToolName } from './tools';

/** Who is calling, from their Follio connector token (checked in the route). */
export interface McpAuthContext {
  userId: string;
  clerkId: string;
  scopes: string[];
  clientLabel: string | null;
}

/**
 * Everything a tool needs beyond its arguments and the caller's identity.
 *
 * Only the two tools that spend money take it, and both take it optionally, so
 * the other twenty handler signatures are untouched and a fake that ignores it
 * still satisfies the interface.
 */
export interface McpExecutionContext {
  /**
   * Fires when the caller gives up — the SDK surfaces this on every tool
   * invocation, from `notifications/cancelled` or from the transport dropping
   * the request. Passed straight to the agent runtime, which already
   * propagates it to delegated children.
   */
  signal?: AbortSignal;
}

/** The work behind each tool. The app passes `aiConnectorHandlers`; tests pass fakes. */
export interface McpToolHandlers {
  listResumes: (ctx: McpAuthContext) => Promise<unknown>;
  getResume: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  createResume: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  cloneResume: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  importResume: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  updateResumeHeader: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  saveResumeItem: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  deleteResumeItem: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  setResumeSkills: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  downloadResume: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  openInBuilder: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  renameResume: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  deleteResumes: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  listDrafts: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  getGithubRepos: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  getGithubReadme: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  proposeSummary: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  proposeExperience: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  proposeProject: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  applyDraft: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  discardDraft: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  getResumeLines: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  suggestResumeEdits: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  applyResumeEdits: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  undoResumeEdits: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  listResumeEdits: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
  analyzeResume: (
    ctx: McpAuthContext,
    input: unknown,
    exec?: McpExecutionContext
  ) => Promise<unknown>;
  proposeResumeRewrite: (
    ctx: McpAuthContext,
    input: unknown,
    exec?: McpExecutionContext
  ) => Promise<unknown>;
  listRewriteProposals: (ctx: McpAuthContext, input: unknown) => Promise<unknown>;
}

//CONNECTING TO THE SDK. this file became necessary when we imlpemented MCP SDK

const TOOL_CALLS: Record<
  McpToolName,
  (
    handlers: McpToolHandlers,
    ctx: McpAuthContext,
    args: unknown,
    exec: McpExecutionContext
  ) => Promise<unknown>
> = {
  list_resumes: (handlers, ctx) => handlers.listResumes(ctx),
  get_resume: (handlers, ctx, args) => handlers.getResume(ctx, args),
  create_resume: (handlers, ctx, args) => handlers.createResume(ctx, args),
  clone_resume: (handlers, ctx, args) => handlers.cloneResume(ctx, args),
  import_resume: (handlers, ctx, args) => handlers.importResume(ctx, args),
  update_resume_header: (handlers, ctx, args) => handlers.updateResumeHeader(ctx, args),
  save_resume_item: (handlers, ctx, args) => handlers.saveResumeItem(ctx, args),
  delete_resume_item: (handlers, ctx, args) => handlers.deleteResumeItem(ctx, args),
  set_resume_skills: (handlers, ctx, args) => handlers.setResumeSkills(ctx, args),
  download_resume: (handlers, ctx, args) => handlers.downloadResume(ctx, args),
  open_in_builder: (handlers, ctx, args) => handlers.openInBuilder(ctx, args),
  rename_resume: (handlers, ctx, args) => handlers.renameResume(ctx, args),
  delete_resumes: (handlers, ctx, args) => handlers.deleteResumes(ctx, args),
  list_drafts: (handlers, ctx, args) => handlers.listDrafts(ctx, args),
  get_github_repos: (handlers, ctx, args) => handlers.getGithubRepos(ctx, args),
  get_github_readme: (handlers, ctx, args) => handlers.getGithubReadme(ctx, args),
  propose_summary: (handlers, ctx, args) => handlers.proposeSummary(ctx, args),
  propose_experience: (handlers, ctx, args) => handlers.proposeExperience(ctx, args),
  propose_project: (handlers, ctx, args) => handlers.proposeProject(ctx, args),
  apply_draft: (handlers, ctx, args) => handlers.applyDraft(ctx, args),
  discard_draft: (handlers, ctx, args) => handlers.discardDraft(ctx, args),
  get_resume_lines: (handlers, ctx, args) => handlers.getResumeLines(ctx, args),
  suggest_resume_edits: (handlers, ctx, args) => handlers.suggestResumeEdits(ctx, args),
  apply_resume_edits: (handlers, ctx, args) => handlers.applyResumeEdits(ctx, args),
  undo_resume_edits: (handlers, ctx, args) => handlers.undoResumeEdits(ctx, args),
  list_resume_edits: (handlers, ctx, args) => handlers.listResumeEdits(ctx, args),
  // The two that run agents, and so the two worth stopping when the caller
  // has gone away. The rest are database reads and writes that finish in
  // milliseconds; threading a signal through them would buy nothing.
  analyze_resume: (handlers, ctx, args, exec) => handlers.analyzeResume(ctx, args, exec),
  propose_resume_rewrite: (handlers, ctx, args, exec) =>
    handlers.proposeResumeRewrite(ctx, args, exec),
  list_rewrite_proposals: (handlers, ctx, args) => handlers.listRewriteProposals(ctx, args),
};

function toolResult(payload: unknown, isError = false): CallToolResult {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * The SDK takes schemas that can both validate input and describe themselves as JSON Schema.
 * The app's Zod 3 schemas can validate (Standard Schema) but not convert, so this pairs each
 * with the JSON Schema `tools.ts` already writes by hand. Clients see that schema unchanged.
 */
function toolInput<T extends z.ZodTypeAny>(
  schema: T,
  jsonSchema: JsonSchema
): StandardSchemaWithJSON<z.input<T>, z.output<T>> {
  return {
    '~standard': {
      ...schema['~standard'],
      jsonSchema: { input: () => jsonSchema, output: () => jsonSchema },
    },
  };
}

/** One MCP server for one request, with every Follio tool bound to the caller. */
export function createFollioMcpServer(ctx: McpAuthContext, handlers: McpToolHandlers): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { instructions: MCP_INSTRUCTIONS }
  );

  // where server.register tool happens to expose the tool to AI
  for (const tool of MCP_TOOLS) {
    const name = tool.name as McpToolName;
    server.registerTool(
      name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: toolInput(toolInputSchemas[name], tool.inputSchema),
        annotations: tool.annotations,
        // NOTE: Tools with a page (an MCP App) point to it here; see lib/mcp/apps/pages.ts.
        // App-only tools (appOnly in tools.ts) are hidden from the model; only the app's buttons call them.
        ...(tool.ui || tool.appOnly ? { _meta: toolUiMeta(tool.ui, tool.appOnly) } : {}), // toolUIMeta is located in lib/mcp/apps/pages.ts:19
      },
      // The SDK has already checked the input against the schema, and passes
      // the per-request context as the second argument — that is where the
      // cancellation signal lives.
      async (args: unknown, mcpCtx: ServerContext) => {
        if (!hasScope(ctx.scopes, tool.requiredScope)) {
          return toolResult(
            `This connection does not include the “${tool.requiredScope}” permission.`,
            true
          );
        }
        try {
          return toolResult(
            await TOOL_CALLS[name](handlers, ctx, args, { signal: mcpCtx.mcpReq.signal })
          );
        } catch (error) {
          return toolResult(error instanceof Error ? error.message : 'Internal error', true);
        }
      }
    );
  }

  // The ui:// pages those tools point to, for hosts that show MCP Apps.
  registerFollioAppPages(server);

  return server;
}

/** Carries the caller's Follio context through the SDK, which passes AuthInfo to the factory. */
export function toAuthInfo(token: string, ctx: McpAuthContext): AuthInfo {
  return {
    token,
    clientId: ctx.clientLabel ?? 'follio-connector',
    scopes: ctx.scopes,
    extra: { follio: ctx },
  };
}

function contextFromAuthInfo(authInfo: AuthInfo | undefined): McpAuthContext {
  const ctx = authInfo?.extra?.follio as McpAuthContext | undefined;
  // The route always passes AuthInfo after checking the token; never serve tools without it.
  if (!ctx) throw new Error('MCP request reached the server without a Follio connection');
  return ctx;
}

/**
 * The web-standard MCP handler (Request in, Response out). It speaks both the 2026-07-28
 * revision and the earlier handshake revisions, statelessly: a fresh server per request.
 */
export function createFollioMcpHandler(
  handlers: McpToolHandlers,
  onerror?: (error: Error) => void
) {
  return createMcpHandler(
    ({ authInfo }) => createFollioMcpServer(contextFromAuthInfo(authInfo), handlers),
    { onerror }
  );
}

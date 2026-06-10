#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { zodToJsonSchema as zodToJsonSchemaLib } from 'zod-to-json-schema';

const API_BASE = process.env.MENTIONSAPI_URL ?? 'https://api.mentionsapi.com';
const API_KEY = process.env.MENTIONSAPI_KEY;

// Don't exit on missing key — the MCP server must start so the AI agent can
// surface a helpful onboarding error to the user. The user might be
// discovering @mentionsapi/mcp via npm/Claude Code marketplace and never have
// visited the website. Each tool call below checks API_KEY and returns a
// structured `auth_required` error with the signup URL + setup steps.
if (!API_KEY) {
  console.error(
    '[mentionsapi-mcp] MENTIONSAPI_KEY not set. Server will start but tool ' +
      'calls will return auth_required errors guiding the user to sign up at ' +
      'https://mentionsapi.com/signup',
  );
}

const server = new Server(
  { name: 'mentionsapi-mcp', version: '0.3.0' },
  { capabilities: { tools: {} } },
);

// Tool schemas (mirror the REST API request shapes).
// §24: 8 shippable modes. `realistic` is a deprecated alias for
// `perplexity_live`. `deep` + `change_track` return 501 (Q3 2026 roadmap).
const SHIPPABLE_MODE_VALUES = [
  'quick',
  'perplexity_live',
  'realistic',
  'chatgpt_live',
  'gemini_live',
  'ai_overview',
  'ai_mode',
  'bing_copilot',
  'all_live',
] as const;

const CheckArgsSchema = z.object({
  query: z.string().describe('The natural-language question or prompt to test'),
  brand: z.string().describe('The brand name to look for in answers'),
  mode: z.enum([...SHIPPABLE_MODE_VALUES, 'deep', 'change_track']).default('quick'),
  providers: z.array(z.enum(['chatgpt', 'claude', 'gemini', 'perplexity'])).optional(),
  runs: z.number().int().min(1).max(7).optional(),
  region: z.string().optional(),
});

const WatchArgsSchema = z.object({
  query: z.string(),
  brand: z.string(),
  mode: z.enum([...SHIPPABLE_MODE_VALUES, 'deep', 'change_track']).default('quick'),
  interval: z.enum(['hourly', 'daily', 'weekly']).default('daily'),
  webhook_url: z.string().url(),
  webhook_secret: z.string().min(16),
  trigger_on: z
    .array(z.enum(['mention_added', 'mention_removed', 'rank_changed', 'citation_changed']))
    .optional(),
});

const DiscoverArgsSchema = z.object({
  brand: z.string(),
  industry: z.string().optional(),
  count: z.number().int().min(1).max(100).default(50),
});

const CompareArgsSchema = z.object({
  query_a: z.string(),
  query_b: z.string().optional(),
  brand_a: z.string(),
  brand_b: z.string().optional(),
  mode: z.enum(['quick', 'perplexity_live']).default('quick'),
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'mentions_check',
      annotations: {
        title: 'Check brand mentions in AI answers',
        readOnlyHint: true,
        openWorldHint: true,
      },
      description:
        'Check whether a brand is mentioned across AI search surfaces. 8 shippable modes: mode:quick ($0.39 fresh, $0.02 on cache hits) queries 4 LLM engines in parallel; mode:perplexity_live ($0.25), mode:chatgpt_live ($0.10), mode:gemini_live ($0.10), mode:ai_overview ($0.05), mode:ai_mode ($0.10), mode:bing_copilot ($0.05) each hit one live UI surface for ground-truth citations + fan-out queries; mode:all_live ($0.50) bundles all 6 live surfaces in one call. Returns mentions, ranks, citations, fan-out queries, and brand entities per surface.',
      inputSchema: zodToJsonSchema(CheckArgsSchema),
    },
    {
      name: 'mentions_watch',
      annotations: {
        title: 'Create a brand mention monitor',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      description:
        'Set up a persistent monitor that webhooks you when brand mentions, ranks, or citations change.',
      inputSchema: zodToJsonSchema(WatchArgsSchema),
    },
    {
      name: 'mentions_discover',
      annotations: {
        title: 'Discover queries to track for a brand',
        readOnlyHint: true,
        openWorldHint: true,
      },
      description:
        'Suggest queries to track for a given brand. Returns ~50 candidate queries spanning informational, commercial, and comparison intents.',
      inputSchema: zodToJsonSchema(DiscoverArgsSchema),
    },
    {
      name: 'mentions_compare',
      annotations: {
        title: 'Compare two brands or queries',
        readOnlyHint: true,
        openWorldHint: true,
      },
      description:
        'Compute the delta between two queries OR two brands. Useful for competitor analysis.',
      inputSchema: zodToJsonSchema(CompareArgsSchema),
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  switch (name) {
    case 'mentions_check':
      return runTool('/v1/check', CheckArgsSchema, args);
    case 'mentions_watch':
      return runTool('/v1/watch', WatchArgsSchema, args);
    case 'mentions_discover':
      return runTool('/v1/discover', DiscoverArgsSchema, args);
    case 'mentions_compare':
      return runTool('/v1/compare', CompareArgsSchema, args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
});

async function runTool<T>(path: string, schema: z.ZodSchema<T>, args: unknown) {
  // Self-onboarding: if the user discovered this MCP without ever visiting
  // mentionsapi.com (npm install / marketplace / Claude Code config copy),
  // surface a friendly setup guide here. The AI agent will read this back
  // to the user and can offer to walk them through.
  if (!API_KEY) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              error: 'auth_required',
              message:
                'MentionsAPI key not configured. Sign up at https://mentionsapi.com/signup — free, no card required, $1 free credit on signup. Then mint an API key at https://mentionsapi.com/app/keys and add it to your MCP config under env.MENTIONSAPI_KEY.',
              signup_url: 'https://mentionsapi.com/signup',
              setup_url: 'https://mentionsapi.com/app/keys',
              docs_url: 'https://mentionsapi.com/docs/quickstart',
              next_steps: [
                '1. Sign up at https://mentionsapi.com/signup (free, no card, $1 credit)',
                '2. Mint an API key at https://mentionsapi.com/app/keys',
                '3. Add MENTIONSAPI_KEY to your MCP config:',
                '   { "env": { "MENTIONSAPI_KEY": "lvk_live_..." } }',
                '4. Restart your MCP client and try again',
              ],
            },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }

  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    return {
      content: [{ type: 'text', text: `Invalid arguments: ${parsed.error.message}` }],
      isError: true,
    };
  }
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${API_KEY}`,
      'User-Agent': '@mentionsapi/mcp/0.3.0',
    },
    body: JSON.stringify(parsed.data),
  });
  const text = await res.text();

  // Map common API error states to structured, agent-readable errors so the
  // chat client can guide the user to recovery without a human handoff.
  if (!res.ok) {
    if (res.status === 401) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                error: 'auth_invalid',
                message:
                  'MentionsAPI key was rejected. It may have been revoked, mistyped, or expired. Mint a new one at https://mentionsapi.com/app/keys and update your MCP config.',
                rotate_url: 'https://mentionsapi.com/app/keys',
                http_status: 401,
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }
    if (res.status === 402) {
      // Pass through the API's structured 402 body if possible — it includes
      // balance_cents, required_cents, top_up_url. Otherwise synthesize one.
      let parsedBody: Record<string, unknown> | null = null;
      try {
        parsedBody = JSON.parse(text);
      } catch {
        parsedBody = null;
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                error: 'insufficient_balance',
                message:
                  'MentionsAPI wallet is empty. Top up at https://mentionsapi.com/app/billing — $5 minimum, no subscription, card is saved for optional auto-recharge.',
                top_up_url: 'https://mentionsapi.com/app/billing',
                http_status: 402,
                ...(parsedBody ?? {}),
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }
    if (res.status === 429) {
      const retryAfter = res.headers.get('retry-after') ?? '30';
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                error: 'rate_limit_exceeded',
                message: `Hit the per-mode rate limit. Wait ${retryAfter} seconds and retry. Per-mode limits: quick=60/min, perplexity_live=10/min, deep=2/min.`,
                retry_after_seconds: Number(retryAfter),
                http_status: 429,
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }
    if (res.status === 501) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                error: 'mode_roadmap',
                message:
                  'This mode is on the Q3 2026 roadmap. Available today: quick, perplexity_live, chatgpt_live, gemini_live, ai_overview, ai_mode, bing_copilot, all_live.',
                docs_url: 'https://mentionsapi.com/docs/api/check',
                http_status: 501,
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }
    return {
      content: [{ type: 'text', text: `HTTP ${res.status}: ${text}` }],
      isError: true,
    };
  }
  return { content: [{ type: 'text', text }] };
}

/**
 * Convert a Zod schema to JSON Schema for the MCP `tools.list` response.
 *
 * The MCP protocol publishes each tool's input shape as JSON Schema so
 * clients (Claude Code, Cursor, Windsurf, ChatGPT custom GPTs) can do
 * client-side validation, render proper UIs, and surface helpful errors
 * before round-tripping to the server.
 *
 * Why this matters: MCP's `inputSchema` is the contract clients see —
 * the description text alone isn't enough for a model to pick the right
 * argument shape. With this pass-through, the model gets full property
 * descriptions, enums, and constraints. Server-side Zod validation in
 * `runTool(...)` is the second line of defense.
 *
 * `target: 'jsonSchema7'` matches the MCP SDK's expected dialect.
 */
function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  // The lib emits a `$schema` URL by default; strip it because the MCP
  // SDK ships its own.
  const out = zodToJsonSchemaLib(schema, { target: 'jsonSchema7' }) as Record<string, unknown>;
  delete out.$schema;
  return out;
}

// Boot
const transport = new StdioServerTransport();
await server.connect(transport);
console.error('mentionsapi-mcp ready (stdio)');

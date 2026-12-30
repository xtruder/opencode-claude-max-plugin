import type { LanguageModelV3 } from "@ai-sdk/provider"
import Anthropic from "@anthropic-ai/sdk"
import CLAUDE_FABLE5_SYSTEM_PROMPT from "./claudecode-system-fable5.txt"
import CLAUDE_FABLE51_SYSTEM_PROMPT from "./claudecode-system-fable51.txt"
import CLAUDE_FABLE52_SYSTEM_PROMPT from "./claudecode-system-fable52.txt"
import CLAUDE_HAIKU55_SYSTEM_PROMPT from "./claudecode-system-haiku55.txt"
import CLAUDE_NEW_SYSTEM_PROMPT from "./claudecode-system-new.txt"
import CLAUDE_OPUS5_SYSTEM_PROMPT from "./claudecode-system-opus5.txt"
import CLAUDE_OPUS55_SYSTEM_PROMPT from "./claudecode-system-opus55.txt"
import CLAUDE_OPUS56_SYSTEM_PROMPT from "./claudecode-system-opus56.txt"
import CLAUDE_SONNET5_SYSTEM_PROMPT from "./claudecode-system-sonnet5.txt"
import CLAUDE_SONNET55_SYSTEM_PROMPT from "./claudecode-system-sonnet55.txt"
import CLAUDE_SONNET56_SYSTEM_PROMPT from "./claudecode-system-sonnet56.txt"
import { getCachedCredentials, readClaudeCredentials } from "./credentials.ts"
import { AnthropicSDKModel, FALLBACK_BETAS_HEADER } from "./model.ts"
import { cachedUsage, persistCachedUsage } from "./usage.ts"

export const CLAUDE_CODE_NEW_SYSTEM_PROMPT = CLAUDE_NEW_SYSTEM_PROMPT
export const CLAUDE_CODE_OPUS5_SYSTEM_PROMPT = CLAUDE_OPUS5_SYSTEM_PROMPT
export const CLAUDE_CODE_SONNET5_SYSTEM_PROMPT = CLAUDE_SONNET5_SYSTEM_PROMPT
export const CLAUDE_CODE_SONNET55_SYSTEM_PROMPT = CLAUDE_SONNET55_SYSTEM_PROMPT
export const CLAUDE_CODE_HAIKU55_SYSTEM_PROMPT = CLAUDE_HAIKU55_SYSTEM_PROMPT
export const CLAUDE_CODE_FABLE5_SYSTEM_PROMPT = CLAUDE_FABLE5_SYSTEM_PROMPT
export const CLAUDE_CODE_FABLE51_SYSTEM_PROMPT = CLAUDE_FABLE51_SYSTEM_PROMPT

/**
 * Select the Claude Code system prompt that matches the given model.
 *
 * Claude Code 2.1.358 sends distinct prompts even for minor releases.
 * Check these before the broader family matches below.
 */
export function selectClaudePromptForModel(modelId: string): string {
  if (modelId.includes("fable-5-2")) return CLAUDE_FABLE52_SYSTEM_PROMPT
  if (modelId.includes("opus-5-5")) return CLAUDE_OPUS55_SYSTEM_PROMPT
  if (modelId.includes("opus-5-6")) return CLAUDE_OPUS56_SYSTEM_PROMPT
  if (modelId.includes("sonnet-5-6")) return CLAUDE_SONNET56_SYSTEM_PROMPT
  if (modelId.includes("haiku-5-5")) {
    return CLAUDE_HAIKU55_SYSTEM_PROMPT
  }
  if (modelId.includes("sonnet-5-5")) {
    return CLAUDE_SONNET55_SYSTEM_PROMPT
  }
  if (modelId.includes("sonnet-5")) {
    return CLAUDE_SONNET5_SYSTEM_PROMPT
  }
  if (modelId.includes("opus-5")) {
    return CLAUDE_OPUS5_SYSTEM_PROMPT
  }
  if (modelId.includes("fable-5-1")) {
    return CLAUDE_FABLE51_SYSTEM_PROMPT
  }
  if (modelId.includes("fable-5")) {
    return CLAUDE_FABLE5_SYSTEM_PROMPT
  }
  if (modelId.includes("opus-4-8")) {
    return CLAUDE_NEW_SYSTEM_PROMPT
  }
  return CLAUDE_SONNET55_SYSTEM_PROMPT
}

/**
 * Claude Code CLI version to impersonate in the user-agent. The billing
 * block in model.ts must report the same version.
 */
const CLAUDE_CODE_VERSION = "2.1.358"

/**
 * @anthropic-ai/sdk version reported by Claude Code 2.1.358, sent as
 * x-stainless-package-version. Keep the package.json pin in sync.
 */
const CLAUDE_CODE_SDK_VERSION = "0.128.0"

/**
 * Beta flags that Claude Code sends on every OAuth request.
 * Order and exact values must match what Claude Code sends.
 *
 * Captured from Claude Code 2.1.358. Model-conditional flags are appended in
 * wrappedFetch so their order matches the CLI.
 *   - thinking-token-count-2026-05-13: estimated_tokens in thinking_delta
 *     stream events (progress hint when display="omitted")
 */
const OAUTH_BETAS = [
  "claude-code-20250219",
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "context-management-2025-06-27",
]

/** Claude Code moves its own gate after context-management for Haiku. */
const HAIKU_OAUTH_BETAS = OAUTH_BETAS.slice(1)

/**
 * Model-conditional OAuth flags in the order Claude Code 2.1.358 appends
 * them after the base flags.
 */
function modelOAuthBetas(model: string): string[] {
  const isClaude5 = ["opus-4-8", "opus-5", "sonnet-5", "fable-5", "haiku-5"].some((m) =>
    model.includes(m),
  )
  const isLatest = [
    "opus-5-6",
    "sonnet-5-6",
    "fable-5-2",
    "opus-5-5",
    "sonnet-5-5",
    "haiku-5-5",
    "fable-5-1",
  ].some((m) => model.includes(m))
  return [
    ...(model.includes("haiku") ? ["claude-code-20250219"] : []),
    ...(isLatest ? ["per-turn-control-2026-07-01"] : []),
    ...(isLatest || (isClaude5 && !model.includes("sonnet"))
      ? ["mid-conversation-tool-changes-2026-07-01", "inline-tools-2026-09-15"]
      : []),
    "advisor-tool-2026-03-01",
    "thinking-token-count-2026-05-13",
    "advanced-tool-use-2025-11-20",
    "effort-2025-11-24",
    ...((isLatest && !model.includes("haiku")) ||
    model.includes("opus-5") ||
    model.includes("fable-5")
      ? ["fallback-credit-2026-06-01"]
      : []),
    "extended-cache-ttl-2025-04-11",
  ]
}

/**
 * Beta flags for regular API key auth (no OAuth).
 */
const API_KEY_BETAS = ["interleaved-thinking-2025-05-14", "fine-grained-tool-streaming-2025-05-14"]

export const PROVIDER_ID = "anthropic-sdk"

/**
 * Per-token pricing in USD per million tokens.
 * Used when authenticating with an API key. OAuth/subscription users
 * pay a flat monthly fee — their cost fields are zeroed out at
 * registration time.
 */
const API_KEY_COSTS = {
  haiku55: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  sonnet5: { input: 2.0, output: 10.0, cache_read: 0.2, cache_write: 2.5 },
  opus: { input: 5.0, output: 25.0, cache_read: 0.5, cache_write: 6.25 },
  opus55: { input: 4.0, output: 20.0, cache_read: 0.2, cache_write: 5.0 },
  fable: { input: 10.0, output: 50.0, cache_read: 1.0, cache_write: 12.5 },
  sonnet55: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  fable52: { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  fable51: { input: 10.0, output: 50.0, cache_read: 0.25, cache_write: 12.5 },
} as const

const ZERO_COST = { input: 0, output: 0, cache_read: 0, cache_write: 0 }

/** Register supported models with subscription or API-key pricing. */
export function buildPluginModels(isOAuth: boolean) {
  const cost = (tier: keyof typeof API_KEY_COSTS) => (isOAuth ? ZERO_COST : API_KEY_COSTS[tier])

  const effortVariants = {
    variants: {
      low: { effort: "low" },
      medium: { effort: "medium" },
      high: { effort: "high" },
      xhigh: { effort: "xhigh" },
      max: { effort: "max" },
    },
  }

  const model = (
    name: string,
    tier: keyof typeof API_KEY_COSTS,
    effort = "medium",
    refusalFallback: string | null = "default",
    temperature = false,
  ) => ({
    name,
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature,
    limit: { context: 1_000_000, output: 128_000 },
    cost: cost(tier),
    modalities: {
      input: ["text", "image", "pdf"] as Array<"text" | "image" | "pdf">,
      output: ["text"] as Array<"text">,
    },
    options: refusalFallback === null ? { effort } : { effort, refusalFallback },
    ...effortVariants,
  })

  return {
    // Haiku's listed base rates apply up to 100K input tokens.
    "claude-haiku-5-5": model("Claude Haiku 5.5", "haiku55"),
    "claude-sonnet-5": model("Claude Sonnet 5", "sonnet5", "high", null),
    "claude-sonnet-5-5": model("Claude Sonnet 5.5", "sonnet55"),
    "claude-sonnet-5-6": model("Claude Sonnet 5.6", "sonnet55"),
    "claude-opus-4-8": model("Claude Opus 4.8", "opus", "medium", null, true),
    "claude-opus-5": model("Claude Opus 5", "opus", "high"),
    "claude-opus-5-5": model("Claude Opus 5.5", "opus55"),
    "claude-opus-5-6": model("Claude Opus 5.6", "opus55"),
    "claude-fable-5": model("Claude Fable 5", "fable", "medium", "claude-opus-4-8"),
    "claude-fable-5-1": model("Claude Fable 5.1", "fable51", "high"),
    "claude-fable-5-2": model("Claude Fable 5.2", "fable52"),
  }
}

export interface AnthropicSDKProviderOptions {
  /**
   * Anthropic API key. Defaults to ANTHROPIC_API_KEY env var.
   */
  apiKey?: string

  /**
   * Custom base URL for the Anthropic API.
   */
  baseURL?: string

  /**
   * Additional default headers to send with requests.
   */
  headers?: Record<string, string>

  /**
   * Custom fetch implementation.
   */
  fetch?: typeof globalThis.fetch

  /**
   * Provider name for logging. Set automatically by OpenCode.
   */
  name?: string

  /**
   * Path to Claude Code credentials file.
   * Defaults to ~/.claude/.credentials.json.
   */
  credentialsPath?: string

  /**
   * Any additional options (passed through by OpenCode).
   */
  [key: string]: unknown
}

export interface AnthropicSDKProvider {
  /**
   * Get a language model by model ID.
   */
  languageModel(modelId: string): LanguageModelV3
}

export function resolveAuth(options: AnthropicSDKProviderOptions): {
  apiKey?: string | null
  authToken?: string | null
  isOAuth: boolean
} {
  // 1. Explicit API key
  if (options.apiKey) {
    return { apiKey: options.apiKey as string, isOAuth: false }
  }

  // 2. Environment variable
  if (process.env.ANTHROPIC_API_KEY) {
    return { apiKey: process.env.ANTHROPIC_API_KEY, isOAuth: false }
  }

  // 3. Claude Code credentials file. Refresh is deferred until the first request.
  const credentialsPath =
    typeof options.credentialsPath === "string" ? options.credentialsPath : undefined
  const creds = readClaudeCredentials(credentialsPath)
  if (creds) {
    return { apiKey: null, authToken: creds.accessToken, isOAuth: true }
  }

  return { isOAuth: false }
}

/**
 * Create an Anthropic SDK provider for use with OpenCode / Vercel AI SDK.
 *
 * When using OAuth credentials from Claude Code, requests are made to
 * look identical to Claude Code CLI requests — same headers, user-agent,
 * beta flags, billing system block, and body structure.
 *
 * OpenCode discovers this function by looking for an export whose name
 * starts with "create" when loading the npm package as a provider.
 */
export function createAnthropicSDK(
  options: AnthropicSDKProviderOptions = {},
): AnthropicSDKProvider {
  const { baseURL, headers, fetch: customFetch, name = "anthropic-sdk" } = options
  const credentialsPath =
    typeof options.credentialsPath === "string" ? options.credentialsPath : undefined

  const auth = resolveAuth(options)

  // Match Claude Code's exact header set for OAuth
  const defaultHeaders: Record<string, string> = {
    ...headers,
    "anthropic-beta": (auth.isOAuth ? OAUTH_BETAS : API_KEY_BETAS).join(","),
  }

  if (auth.isOAuth) {
    // Match Claude Code's exact user-agent and headers
    defaultHeaders["user-agent"] = `claude-cli/${CLAUDE_CODE_VERSION} (external, sdk-cli)`
    defaultHeaders["x-app"] = "cli"
    defaultHeaders["anthropic-dangerous-direct-browser-access"] = "true"
    // Override x-stainless version to match Claude Code's bundled SDK
    defaultHeaders["x-stainless-package-version"] = CLAUDE_CODE_SDK_VERSION
  }

  const baseFetch = customFetch ?? globalThis.fetch
  const wrappedFetch = async (url: string | URL | Request, init?: RequestInit) => {
    // For OAuth requests, re-read credentials on every call so we pick up
    // tokens refreshed by the CLI (matches opencode-claude-auth behavior).
    if (auth.isOAuth && init) {
      const freshCreds = getCachedCredentials(credentialsPath)
      if (freshCreds) {
        const reqHeaders = new Headers(init.headers)
        reqHeaders.set("authorization", `Bearer ${freshCreds.accessToken}`)
        init = { ...init, headers: reqHeaders }
      }
    }

    // Claude Code only opts into long-context routing dynamically for very
    // large requests. Sending this beta unconditionally causes subscription
    // errors on normal requests for tiers/models that do not support it.
    if (auth.isOAuth && init?.body && typeof init.body === "string") {
      const reqHeaders = new Headers(init.headers)
      const betas = (reqHeaders.get("anthropic-beta") ?? "")
        .split(",")
        .map((beta) => beta.trim())
        .filter(Boolean)

      if (init.body.length > 600_000) {
        if (!betas.includes("context-1m-2025-08-07")) betas.push("context-1m-2025-08-07")
      } else {
        const filtered = betas.filter((beta) => beta !== "context-1m-2025-08-07")
        if (filtered.length !== betas.length) betas.splice(0, betas.length, ...filtered)
      }

      // Model-conditional betas. Parsing the model from the body avoids passing
      // model context through the SDK wrapper.
      const modelMatch = init.body.match(/"model"\s*:\s*"([^"]+)"/)
      const model = modelMatch?.[1] ?? ""

      // Match Claude Code's model flags and exact ordering.
      const base = model.includes("haiku") ? HAIKU_OAUTH_BETAS : OAUTH_BETAS
      const modelBetas = modelOAuthBetas(model)
      const ordered = [
        ...base,
        ...betas.filter((beta) => !base.includes(beta) && !modelBetas.includes(beta)),
      ]
      for (const beta of modelBetas) {
        if (!ordered.includes(beta)) ordered.push(beta)
      }

      reqHeaders.set("anthropic-beta", ordered.join(","))
      init = { ...init, headers: reqHeaders }
    }

    // Server-side fallback betas (any auth mode). model.ts sets an internal
    // marker header when the request carries a `fallbacks` chain or echoes a
    // `fallback` block in history — it knows both structurally, so no body
    // sniffing is needed here. The marker is stripped before sending.
    // fallback-credit-2026-06-01 refunds the prompt-cache cost of the
    // declined hop on retries.
    {
      const reqHeaders = new Headers(init?.headers)
      if (reqHeaders.has(FALLBACK_BETAS_HEADER)) {
        reqHeaders.delete(FALLBACK_BETAS_HEADER)
        const betas = (reqHeaders.get("anthropic-beta") ?? "")
          .split(",")
          .map((beta) => beta.trim())
          .filter(Boolean)
        for (const beta of ["server-side-fallback-2026-07-01", "fallback-credit-2026-06-01"]) {
          if (!betas.includes(beta)) betas.push(beta)
        }
        reqHeaders.set("anthropic-beta", betas.join(","))
        init = { ...init, headers: reqHeaders }
      }
    }

    const resp = await baseFetch(url, init)

    // Cache ratelimit usage headers from every response
    const h5 = resp.headers.get("anthropic-ratelimit-unified-5h-utilization")
    if (h5 != null) {
      cachedUsage.fiveHourUtil = parseFloat(h5)
      cachedUsage.sevenDayUtil = parseFloat(
        resp.headers.get("anthropic-ratelimit-unified-7d-utilization") ?? "0",
      )
      cachedUsage.fiveHourReset = parseInt(
        resp.headers.get("anthropic-ratelimit-unified-5h-reset") ?? "0",
      )
      cachedUsage.sevenDayReset = parseInt(
        resp.headers.get("anthropic-ratelimit-unified-7d-reset") ?? "0",
      )
      cachedUsage.overageStatus =
        resp.headers.get("anthropic-ratelimit-unified-overage-status") ?? undefined
      persistCachedUsage()
    }

    if (resp.status === 429) {
      const unifiedStatus = resp.headers.get("anthropic-ratelimit-unified-status") ?? ""
      const retryAfter = parseInt(resp.headers.get("retry-after") ?? "0")

      // Check for long context billing error — don't retry, it won't resolve
      const bodyText = await resp.clone().text()
      const isLongContextLimit = bodyText.includes("Extra usage is required for long context")

      // Model-specific credits are separate from the subscription reset window.
      let creditsRequired = false
      try {
        creditsRequired = JSON.parse(bodyText)?.error?.details?.error_code === "credits_required"
      } catch {
        // A proxy can return a non-JSON 429. Keep the header-based handling.
      }
      const skipRetry =
        creditsRequired || isLongContextLimit || unifiedStatus === "over_limit" || retryAfter > 120

      if (skipRetry) {
        const retryHeaders = new Headers(resp.headers)
        retryHeaders.set("x-should-retry", "false")
        return new Response(bodyText, {
          status: resp.status,
          statusText: resp.statusText,
          headers: retryHeaders,
        })
      }
    }
    return resp
  }

  const client = new Anthropic({
    apiKey: auth.apiKey ?? null,
    authToken: auth.authToken ?? null,
    baseURL,
    defaultHeaders,
    fetch: wrappedFetch as any,
  })

  return {
    languageModel(modelId: string): LanguageModelV3 {
      return new AnthropicSDKModel(modelId, client, name as string, auth.isOAuth)
    },
  }
}

// Default export — used by OpenCode as the AI SDK provider factory.
// OpenCode finds this via: mod[Object.keys(mod).find(k => k.startsWith("create"))]
export default createAnthropicSDK

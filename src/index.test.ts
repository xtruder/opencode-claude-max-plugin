import * as child_process from "node:child_process"
/**
 * Tests for index.ts — createAnthropicSDK factory, auth resolution.
 *
 * Run with: npx vitest run src/index.test.ts
 */
import { describe, expect, vi, test } from "vitest"
vi.mock("node:child_process", { spy: true })
import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { clearCredentialCache } from "./credentials.ts"
import {
  CLAUDE_CODE_SONNET55_SYSTEM_PROMPT,
  CLAUDE_CODE_HAIKU55_SYSTEM_PROMPT,
  buildPluginModels,
  createAnthropicSDK,
  selectClaudePromptForModel,
} from "./index.ts"
import { CREDITS_REQUIRED_MESSAGE } from "./model.ts"

// ─── createAnthropicSDK ─────────────────────────────────────────────────────

describe("createAnthropicSDK", () => {
  test("creates a provider with API key", () => {
    const provider = createAnthropicSDK({ apiKey: "sk-ant-test" })
    const model = provider.languageModel("claude-haiku-5-5")
    expect(model.specificationVersion).toBe("v3")
    expect(model.modelId).toBe("claude-haiku-5-5")
  })

  test("falls back to Claude Code credentials file", async () => {
    const tmpDir = join(tmpdir(), `test-creds-fallback-${Date.now()}`)
    mkdirSync(tmpDir, { recursive: true })
    const credPath = join(tmpDir, "credentials.json")

    const oauthToken = "sk-ant-oat01-test-fallback-token"
    writeFileSync(
      credPath,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: oauthToken,
          refreshToken: "sk-ant-ort01-unused",
          expiresAt: Date.now() + 3600000,
          scopes: ["user:inference"],
          subscriptionType: null,
        },
      }),
    )

    // Temporarily clear ANTHROPIC_API_KEY so createAnthropicSDK falls through
    // to the credentials file. Save and restore immediately to minimize
    // interference with parallel test files.
    const savedKey = process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_API_KEY
    clearCredentialCache()
    try {
      let authorization: string | null = null
      const provider = createAnthropicSDK({
        credentialsPath: credPath,
        fetch: (async (_url, init) => {
          authorization = new Headers(init?.headers).get("authorization")
          return new Response(
            '{"error":{"type":"authentication_error","message":"invalid test token"}}',
            { status: 401, headers: { "content-type": "application/json" } },
          )
        }) as typeof fetch,
      })
      const m = provider.languageModel("claude-haiku-5-5")
      expect(m.specificationVersion).toBe("v3")
      expect(m.modelId).toBe("claude-haiku-5-5")

      // Call with fake OAuth token — should get 401 (NOT "missing auth"),
      // proving the credentials file was read and used.
      try {
        await m.doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          maxOutputTokens: 10,
        } as any)
        expect(false).toBe(true) // should not reach here
      } catch (err: any) {
        const msg = (err?.message ?? String(err)).toLowerCase()
        expect(
          msg.includes("401") ||
            msg.includes("authentication") ||
            msg.includes("api_key") ||
            msg.includes("invalid"),
        ).toBe(true)
      }
      expect(authorization).toBe(`Bearer ${oauthToken}`)
    } finally {
      // Restore env var BEFORE clearing cache
      if (savedKey) {
        process.env.ANTHROPIC_API_KEY = savedKey
      }
      clearCredentialCache()
      rmSync(tmpDir, { recursive: true })
    }
  })

  test("defers OAuth token refresh until the first request", async () => {
    const tmpDir = join(tmpdir(), `test-creds-lazy-refresh-${Date.now()}`)
    mkdirSync(tmpDir, { recursive: true })
    const credPath = join(tmpDir, "credentials.json")
    const refreshedToken = "sk-ant-oat01-refreshed-token"
    writeFileSync(
      credPath,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-expired-token",
          refreshToken: "sk-ant-ort01-test-token",
          expiresAt: Date.now() - 60_000,
          scopes: ["user:inference"],
          subscriptionType: "max",
        },
      }),
    )

    const savedKey = process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_API_KEY
    clearCredentialCache()
    let requestAuthorization: string | null = null
    let requestUserAgent: string | null = null
    let requestBody = ""
    const execSyncSpy = vi.spyOn(child_process, "execSync").mockImplementation((() => {
      writeFileSync(
        credPath,
        JSON.stringify({
          claudeAiOauth: {
            accessToken: refreshedToken,
            refreshToken: "sk-ant-ort01-test-token",
            expiresAt: Date.now() + 3_600_000,
            scopes: ["user:inference"],
            subscriptionType: "max",
          },
        }),
      )
      return Buffer.from("")
    }) as any)

    try {
      const provider = createAnthropicSDK({
        credentialsPath: credPath,
        fetch: (async (_url, init) => {
          const headers = new Headers(init?.headers)
          requestAuthorization = headers.get("authorization")
          requestUserAgent = headers.get("user-agent")
          requestBody = String(init?.body)
          return new Response('{"error":{"type":"authentication_error","message":"test"}}', {
            status: 401,
            headers: { "content-type": "application/json" },
          })
        }) as typeof fetch,
      })
      expect(execSyncSpy).not.toHaveBeenCalled()

      const model = provider.languageModel("claude-haiku-5-5")
      try {
        await model.doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          maxOutputTokens: 10,
        } as any)
      } catch {}

      expect(execSyncSpy).toHaveBeenCalledTimes(1)
      expect(requestAuthorization).toBe(`Bearer ${refreshedToken}`)
      expect(requestUserAgent).toBe("claude-cli/2.1.358 (external, sdk-cli)")
      expect(requestBody).toContain("cc_version=2.1.358.a3e")
    } finally {
      execSyncSpy.mockRestore()
      if (savedKey) process.env.ANTHROPIC_API_KEY = savedKey
      clearCredentialCache()
      rmSync(tmpDir, { recursive: true })
    }
  })

  test.each(["doGenerate", "doStream"] as const)(
    "%s reports missing model credits as non-retryable",
    async (method) => {
      let calls = 0
      const provider = createAnthropicSDK({
        apiKey: "sk-ant-test",
        fetch: (async () => {
          calls++
          return new Response(
            JSON.stringify({
              type: "error",
              error: { type: "rate_limit_error", details: { error_code: "credits_required" } },
            }),
            { status: 429, headers: { "content-type": "application/json" } },
          )
        }) as typeof fetch,
      })
      const model = provider.languageModel("claude-fable-5-2")
      await expect(
        model[method]({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
      ).rejects.toMatchObject({
        isRetryable: false,
        responseBody: JSON.stringify({ error: { message: CREDITS_REQUIRED_MESSAGE } }),
        message: expect.stringContaining("requires usage credits"),
      })
      expect(calls).toBe(1)
    },
  )

  test("sends Claude Code 2.1.358 OAuth beta flags per model", async () => {
    const tmpDir = join(tmpdir(), `test-creds-betas-${Date.now()}`)
    mkdirSync(tmpDir, { recursive: true })
    const credPath = join(tmpDir, "credentials.json")
    writeFileSync(
      credPath,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-test-betas",
          refreshToken: "sk-ant-ort01-unused",
          expiresAt: Date.now() + 3_600_000,
          scopes: ["user:inference"],
          subscriptionType: "max",
        },
      }),
    )

    // Captured from Claude Code 2.1.358 `claude -p` requests.
    const current =
      "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15,advisor-tool-2026-03-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24,fallback-credit-2026-06-01,extended-cache-ttl-2025-04-11"
    const expected: Record<string, string> = {
      "claude-opus-5-5": current,
      "claude-sonnet-5-6": current,
      "claude-fable-5-2": current,
      "claude-opus-5-6": current,
      "claude-fable-5-1": current,
      "claude-sonnet-5-5": current,
      "claude-sonnet-5":
        "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,advisor-tool-2026-03-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
      "claude-haiku-5-5":
        "oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,claude-code-20250219,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15,advisor-tool-2026-03-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
      "claude-opus-5":
        "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15,advisor-tool-2026-03-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24,fallback-credit-2026-06-01,extended-cache-ttl-2025-04-11",
      "claude-fable-5":
        "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15,advisor-tool-2026-03-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24,fallback-credit-2026-06-01,extended-cache-ttl-2025-04-11",
      "claude-opus-4-8":
        "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15,advisor-tool-2026-03-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11",
    }

    const savedKey = process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_API_KEY
    clearCredentialCache()
    try {
      let headers = new Headers()
      const provider = createAnthropicSDK({
        credentialsPath: credPath,
        fetch: (async (_url, init) => {
          headers = new Headers(init?.headers)
          return new Response('{"error":{"type":"authentication_error","message":"test"}}', {
            status: 401,
            headers: { "content-type": "application/json" },
          })
        }) as typeof fetch,
      })
      for (const [modelId, betas] of Object.entries(expected)) {
        try {
          await provider.languageModel(modelId).doGenerate({
            prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            maxOutputTokens: 10,
          } as any)
        } catch {}
        expect(headers.get("anthropic-beta"), modelId).toBe(betas)
        expect(headers.get("x-stainless-package-version")).toBe("0.128.0")
      }
    } finally {
      if (savedKey) process.env.ANTHROPIC_API_KEY = savedKey
      clearCredentialCache()
      rmSync(tmpDir, { recursive: true })
    }
  })
})

describe("selectClaudePromptForModel", () => {
  test("imports prompt contents rather than an asset URL under Node tests", () => {
    expect(CLAUDE_CODE_HAIKU55_SYSTEM_PROMPT).toBe(
      readFileSync(new URL("./claudecode-system-haiku55.txt", import.meta.url), "utf8"),
    )
  })
  test("every registered model uses its own distilled prompt", () => {
    const models = buildPluginModels(false)
    const prompts = new Set<string>()
    for (const id of Object.keys(models)) {
      const suffix = id === "claude-opus-4-8" ? "new" : id.slice(7).replaceAll("-", "")
      const prompt = selectClaudePromptForModel(id)
      expect(prompt, id).toBe(
        readFileSync(new URL(`./claudecode-system-${suffix}.txt`, import.meta.url), "utf8"),
      )
      expect(prompt, id).toContain("# Context management")
      for (const excluded of [
        "Assist with authorized security testing",
        "This iteration of Claude is",
        "You are operating autonomously",
        "# Memory",
        "# auto memory",
        "# Environment",
        "# Session-specific guidance",
        "<pasted_content>",
        "gitStatus:",
      ]) {
        expect(prompt, id).not.toContain(excluded)
      }
      prompts.add(prompt)
    }
    expect(prompts.size).toBe(Object.keys(models).length)
  })

  test("uses the condensed harness for unknown models and extends it for Haiku", () => {
    // Claude Code sends Haiku 5.5 the Sonnet 5.5 harness plus turn-completion guidance.
    expect(selectClaudePromptForModel("claude-haiku-5-5")).toBe(CLAUDE_CODE_HAIKU55_SYSTEM_PROMPT)
    expect(CLAUDE_CODE_HAIKU55_SYSTEM_PROMPT.startsWith(CLAUDE_CODE_SONNET55_SYSTEM_PROMPT)).toBe(
      true,
    )
    expect(selectClaudePromptForModel("claude-unknown")).toBe(CLAUDE_CODE_SONNET55_SYSTEM_PROMPT)
  })
})

describe("buildPluginModels", () => {
  test("preserves model-specific options and subscription pricing", () => {
    const models = buildPluginModels(true)
    for (const model of Object.values(models)) {
      expect(model.cost).toEqual({ input: 0, output: 0, cache_read: 0, cache_write: 0 })
    }
    expect(models["claude-opus-4-8"]).toMatchObject({
      temperature: true,
      options: { effort: "medium" },
    })
    expect(models["claude-opus-4-8"].options).not.toHaveProperty("refusalFallback")
    expect(models["claude-sonnet-5"].options).toEqual({ effort: "high" })
    expect(models["claude-opus-5"].options).toEqual({ effort: "high", refusalFallback: "default" })
    expect(models["claude-fable-5"].options).toEqual({
      effort: "medium",
      refusalFallback: "claude-opus-4-8",
    })
  })
  test("registers the latest public models with current API pricing", async () => {
    const savedKey = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = "sk-ant-test"
    try {
      const models = buildPluginModels(false)

      for (const [id, input, output, cache_read, cache_write] of [
        ["claude-opus-5-6", 4, 20, 0.2, 5],
        ["claude-sonnet-5-6", 2, 10, 0.1, 2.5],
        ["claude-fable-5-2", 8, 40, 0.2, 10],
      ] as const) {
        expect(models[id]).toMatchObject({
          limit: { context: 1_000_000, output: 128_000 },
          cost: { input, output, cache_read, cache_write },
          options: { effort: "medium", refusalFallback: "default" },
        })
      }
      expect(models["claude-opus-5-5"]).toMatchObject({
        name: "Claude Opus 5.5",
        limit: { context: 1_000_000, output: 128_000 },
        cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
        options: { effort: "medium", refusalFallback: "default" },
      })
      expect(models["claude-fable-5-1"]).toMatchObject({
        name: "Claude Fable 5.1",
        limit: { context: 1_000_000, output: 128_000 },
        cost: { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
        options: { effort: "high", refusalFallback: "default" },
      })
      expect(models["claude-sonnet-5-5"]).toMatchObject({
        name: "Claude Sonnet 5.5",
        limit: { context: 1_000_000, output: 128_000 },
        cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
        options: { effort: "medium", refusalFallback: "default" },
      })
      expect(models["claude-haiku-5-5"]).toMatchObject({
        name: "Claude Haiku 5.5",
        limit: { context: 1_000_000, output: 128_000 },
        cost: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
        options: { effort: "medium", refusalFallback: "default" },
      })
      expect(models).not.toHaveProperty("claude-haiku-4-5")
      expect(models["claude-sonnet-5"].cost).toEqual({
        input: 2,
        output: 10,
        cache_read: 0.2,
        cache_write: 2.5,
      })
    } finally {
      if (savedKey == null) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = savedKey
    }
  })
})

import { expect, test } from "vitest"
import { FILE_TOOL_GUIDANCE } from "./file-tool-guidance.ts"
import { selectClaudePromptForModel } from "./index.ts"
import { CREDITS_REQUIRED_MESSAGE } from "./model.ts"
import plugin from "./server.ts"

test("vetoes only the translated credit error for this provider", async () => {
  let retry!: (event: any) => void
  await plugin.setup({
    options: {},
    provider: { transform: async () => {} },
    event: { subscribe: async function* () {} },
    tool: { hook: async () => {} },
    session: {
      hook: async (name: string, hook: typeof retry, scope: unknown) => {
        if (name !== "retry") return
        expect(scope).toEqual({ providerID: "anthropic-sdk" })
        retry = hook
      },
    },
  } as any)
  const proposed = { retry: true, delay: 5000 }
  const event = { error: { status: 429, message: "Too many requests" }, decision: proposed }
  retry(event)
  expect(event.decision).toEqual({ retry: true, delay: 5000 })
  event.error.message = CREDITS_REQUIRED_MESSAGE
  retry(event)
  expect(event.decision).toEqual({ retry: false })
})

test("context hook replaces the base prompt and states per-call shell directories", async () => {
  const contextHooks: Array<(event: any) => void | Promise<void>> = []
  let scope: any
  await plugin.setup({
    options: {},
    provider: { transform: async () => {} },
    event: { subscribe: async function* () {} },
    tool: { hook: async () => {} },
    session: {
      hook: async (name: string, hook: (event: any) => void, options: any) => {
        if (name === "context") {
          contextHooks.push(hook)
          scope = options
        }
      },
    },
  } as any)

  const event = {
    model: { id: "claude-opus-5-5" },
    options: {},
    system: [
      {
        type: "text",
        text: "OpenCode base prompt\n\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: /repo\n  Is directory a git repo: yes\n</env>",
      },
    ],
  }
  for (const hook of contextHooks) await hook(event)
  expect(scope).toEqual({ providerID: "anthropic-sdk" })

  const [base, environment] = event.system
  expect(base.text.startsWith(selectClaudePromptForModel("claude-opus-5-5"))).toBe(true)
  expect(base.text).toContain("a `cd` lasts only for that call")
  expect(base.text).toContain(FILE_TOOL_GUIDANCE)
  expect(base.text).not.toContain("OpenCode base prompt")
  expect(environment.text).toContain("Working directory: /repo")
  expect(environment.text).toContain("Is a git repository: true")
})

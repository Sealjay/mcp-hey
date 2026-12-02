import { describe, expect, test } from "bun:test"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const PROJECT_ROOT = resolve(import.meta.dir, "../..")
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" },
}
const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  },
}

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC replies are untyped
type Reply = { result: any }

async function exchange(
  messages: object[],
  replies: number,
  { auth = false, preload }: { auth?: boolean; preload?: string } = {},
): Promise<Reply[]> {
  const project = mkdtempSync(join(tmpdir(), "mcp-hey-protocol-"))
  try {
    // The server stores state next to src, so run it from a fresh project root.
    const source = join(PROJECT_ROOT, "src")
    cpSync(source, join(project, "src"), {
      recursive: true,
      filter: (path) => path !== join(source, "__tests__"),
    })
    cpSync(join(PROJECT_ROOT, "package.json"), join(project, "package.json"))
    symlinkSync(
      join(PROJECT_ROOT, "node_modules"),
      join(project, "node_modules"),
    )
    const authDir = join(project, "auth")
    mkdirSync(authDir)
    writeFileSync(
      join(authDir, "hey-auth.py"),
      'import sys\nprint("unexpected helper stdout")\nprint("fixture auth helper started", file=sys.stderr)\nsys.exit(1)\n',
    )

    const entry = join(project, "src/index.ts")
    const script = preload
      ? ["run", "--preload", join(project, "fixture.ts"), entry]
      : ["run", entry]
    if (preload) writeFileSync(join(project, "fixture.ts"), preload)

    const proc = Bun.spawn([process.execPath, ...script], {
      cwd: project,
      env: { ...process.env, HEY_SENDER_GROUPS: "off" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
      killSignal: "SIGKILL",
    })
    const diagnostics = new Response(proc.stderr).text()
    const out: Reply[] = []
    const decoder = new TextDecoder()
    const reader = proc.stdout.getReader()
    try {
      let buf = ""
      for (const message of messages) {
        proc.stdin.write(`${JSON.stringify(message)}\n`)
      }
      proc.stdin.flush()
      while (out.length < replies) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let newline = buf.indexOf("\n")
        while (newline >= 0) {
          const line = buf.slice(0, newline).trim()
          buf = buf.slice(newline + 1)
          if (line) out.push(JSON.parse(line))
          newline = buf.indexOf("\n")
        }
      }
      proc.stdin.end()
      const exitCode = await proc.exited
      const stderr = await diagnostics
      expect(exitCode, stderr).toBe(0)
      expect(stderr.includes("[mcp-hey] Starting authentication helper")).toBe(
        auth,
      )
      expect(stderr.includes("fixture auth helper started")).toBe(auth)
      expect(out).toHaveLength(replies)
      return out
    } finally {
      if (proc.exitCode === null) proc.kill("SIGKILL")
      await proc.exited
    }
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
}

function readEmailCall(id: number, options: object, meta?: typeof META) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "hey_read_email",
      arguments: { id: "fixture-thread", ...options },
      _meta: meta,
    },
  }
}

function expectTextReadOptions(result: Reply["result"]) {
  const tool = result.tools.find(
    (candidate: { name: string }) => candidate.name === "hey_read_email",
  )
  expect(tool?.inputSchema.properties).toMatchObject({
    format: { enum: ["html", "text"] },
    max_entries: { type: "integer", minimum: 1, maximum: 100 },
    max_chars_per_entry: { type: "integer", minimum: 1, maximum: 10000 },
    max_chars_total: { type: "integer", minimum: 1, maximum: 50000 },
    keep_quoted: { type: "boolean" },
    include_thread_body: { type: "boolean" },
  })
}

describe("stdio protocol eras", () => {
  test("2025 initializes, lists tools and validates text limits before sign-in", async () => {
    const [init, list, call] = await exchange(
      [
        INIT,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        readEmailCall(3, { format: "text", max_chars_per_entry: 1.5 }),
      ],
      3,
    )
    expect(init.result.protocolVersion).toBe("2025-06-18")
    expect(list.result.tools.length).toBeGreaterThan(30)
    expectTextReadOptions(list.result)
    expect(call.result.isError).toBe(true)
    expect(call.result.content[0].text).toContain("max_chars_per_entry")
  }, 15000)

  test("2026-07-28 discovers tools and validates compact options before sign-in", async () => {
    const [discover, list, call] = await exchange(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "server/discover",
          params: { _meta: META },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: { _meta: META },
        },
        readEmailCall(
          3,
          { format: "text", include_thread_body: "false" },
          META,
        ),
      ],
      3,
    )
    expect(discover.result.supportedVersions).toContain("2026-07-28")
    expect(list.result.resultType).toBe("complete")
    expect(list.result.tools.length).toBeGreaterThan(30)
    expectTextReadOptions(list.result)
    expect(call.result.isError).toBe(true)
    expect(call.result.content[0].text).toContain("include_thread_body")
  }, 15000)

  test("probe with server/discover, then fall back to initialize", async () => {
    const [, init] = await exchange(
      [
        {
          jsonrpc: "2.0",
          id: 0,
          method: "server/discover",
          params: { _meta: META },
        },
        INIT,
      ],
      2,
    )
    expect(init.result.protocolVersion).toBe("2025-06-18")
  }, 15000)
})

test("a HEY tool starts login on demand and returns a protocol error on cancellation", async () => {
  const [, result] = await exchange(
    [
      INIT,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "hey_list_labels", arguments: {} },
      },
    ],
    2,
    { auth: true },
  )

  expect(result.result.isError).toBe(true)
  expect(result.result.content[0].text).toContain(
    "Failed to authenticate with Hey.com",
  )
}, 15000)

const HTML_BODY = "<p>See you Thursday.</p>"

test.each([
  ["default HTML", undefined, HTML_BODY, "fixture-message", HTML_BODY],
  ["explicit HTML", "html", HTML_BODY, "fixture-message", HTML_BODY],
  ["compact text", "text", "", "fixture-raw", "See you Thursday."],
] as const)(
  "%s read marks sender content in the existing JSON envelope",
  async (_kind, format, body, entryId, entryBody) => {
    const preload = `
import { heyClient } from "./src/hey-client"

heyClient.fetchPage = async (path) => {
  const pages = {
    "/topics/fixture-thread": '<main data-topic-id="fixture-thread"><article class="entry entry--sheet" id="entry_fixture-message" data-message-id="fixture-raw"><message-content><template>${HTML_BODY}</template></message-content></article></main>',
    "/messages/fixture-raw.text": "Subject: Fixture\\r\\n\\r\\nSee you Thursday.",
  }
  const text = pages[path]
  if (text === undefined) throw new Error("Unexpected fixture request")
  return { text, url: new URL(path, "https://app.hey.com") }
}
`
    const [, call] = await exchange(
      [
        INIT,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        readEmailCall(2, {
          format,
          ...(format === "text" && { include_thread_body: false }),
        }),
      ],
      2,
      { preload },
    )

    expect(call.result.isError).not.toBe(true)
    expect(call.result.content).toHaveLength(1)
    const result = JSON.parse(call.result.content[0].text)
    expect(Object.keys(result)[0]).toBe("_trust")
    expect(result).toMatchObject({
      data: {
        body,
        entries: [{ entryId, body: entryBody }],
      },
      _cache: { source: "network" },
      _trust: { email_content: "untrusted", notice: expect.any(String) },
    })
  },
  15000,
)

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
  auth = false,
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

    const proc = Bun.spawn(
      [process.execPath, "run", join(project, "src/index.ts")],
      {
        cwd: project,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
        killSignal: "SIGKILL",
      },
    )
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

describe("stdio protocol eras", () => {
  test("2025 initialize then tools/list", async () => {
    const [init, list] = await exchange(
      [
        INIT,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
      2,
    )
    expect(init.result.protocolVersion).toBe("2025-06-18")
    expect(list.result.tools.length).toBeGreaterThan(30)
  }, 15000)

  test("2026-07-28 server/discover then tools/list, no initialize", async () => {
    const [discover, list] = await exchange(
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
      ],
      2,
    )
    expect(discover.result.supportedVersions).toContain("2026-07-28")
    expect(list.result.resultType).toBe("complete")
    expect(list.result.tools.length).toBeGreaterThan(30)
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
    true,
  )

  expect(result.result.isError).toBe(true)
  expect(result.result.content[0].text).toContain(
    "Failed to authenticate with Hey.com",
  )
}, 15000)

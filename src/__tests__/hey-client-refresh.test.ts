import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { HeyClient } from "../hey-client"

const mockSession = {
  cookies: [
    {
      name: "session_token",
      value: "test-session",
      domain: "app.hey.com",
      path: "/",
    },
  ],
  lastValidated: Date.now(),
}

let runAuthHelperCalls = 0
let releaseAuthHelper: (() => void) | null = null

describe("HeyClient.refreshSession", () => {
  test("coalesces concurrent refreshes into one auth helper launch", async () => {
    runAuthHelperCalls = 0
    releaseAuthHelper = null

    const client = new HeyClient({
      ensureValidSession: async () => mockSession,
      loadSession: async () => mockSession,
      runAuthHelper: async () => {
        runAuthHelperCalls++
        await new Promise<void>((resolve) => {
          releaseAuthHelper = resolve
        })
        return true
      },
      validateAuthenticatedSession: async () => mockSession,
    })
    const refreshA = client.refreshSession()
    const refreshB = client.refreshSession()

    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(runAuthHelperCalls).toBe(1)

    // Cast: TS narrows `releaseAuthHelper` to `null` after the reset above
    // and can't see that the runAuthHelper closure has reassigned it.
    const release = releaseAuthHelper as (() => void) | null
    if (!release) {
      throw new Error("expected auth helper to be waiting")
    }
    release()

    await Promise.all([refreshA, refreshB])
  })
})

test("rejects off-origin reads and writes before looking up credentials", async () => {
  let sessionLookups = 0
  const client = new HeyClient({
    ensureValidSession: async () => {
      sessionLookups++
      return null
    },
    loadSession: async () => null,
    runAuthHelper: async () => false,
    validateAuthenticatedSession: async () => null,
  })
  const externalUrl = "https://example.invalid/imbox"

  await expect(client.fetch(externalUrl)).rejects.toThrow(
    "outside the HEY origin",
  )
  await expect(client.post(externalUrl)).rejects.toThrow(
    "outside the HEY origin",
  )
  expect(sessionLookups).toBe(0)
})

describe("HEY request retries", () => {
  const client = new HeyClient({
    ensureValidSession: async () => mockSession,
    loadSession: async () => mockSession,
    runAuthHelper: async () => false,
    validateAuthenticatedSession: async () => mockSession,
  })
  let transport:
    | ReturnType<typeof spyOn<typeof globalThis, "fetch">>
    | undefined
  afterEach(() => {
    transport?.mockRestore()
  })

  test.each([429, 503])(
    "does not retry a write after HTTP %i",
    async (status) => {
      transport = spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(null, { status }),
      )

      await expect(
        client.post("/messages", undefined, "fixture-csrf"),
      ).rejects.toThrow("outcome is unknown")
      expect(transport).toHaveBeenCalledTimes(1)
    },
  )

  test("does not retry a write after a transport failure", async () => {
    transport = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("fixture network failure"),
    )

    await expect(
      client.post("/messages", undefined, "fixture-csrf"),
    ).rejects.toThrow("outcome is unknown")
    expect(transport).toHaveBeenCalledTimes(1)
  })

  test("invalidates CSRF after 422 without replaying the write", async () => {
    const invalidate = spyOn(client, "invalidateCsrfToken")
    transport = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 422 }),
    )
    try {
      expect(
        (await client.post("/messages", undefined, "fixture-csrf")).status,
      ).toBe(422)
      expect(invalidate).toHaveBeenCalledTimes(1)
      expect(transport).toHaveBeenCalledTimes(1)
    } finally {
      invalidate.mockRestore()
    }
  })

  test("still retries a read after a transient HTTP failure", async () => {
    transport = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response("fixture page"))

    expect(await client.fetchHtml("/imbox")).toBe("fixture page")
    expect(transport).toHaveBeenCalledTimes(2)
  })

  test("returns a successful write even when it uses the last quota", async () => {
    const result = new Response(null, {
      status: 204,
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-limit": "100",
        "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 1),
      },
    })
    transport = spyOn(globalThis, "fetch").mockResolvedValue(result)

    expect(await client.post("/messages", undefined, "fixture-csrf")).toBe(
      result,
    )
    await expect(
      client.post("/messages", undefined, "fixture-csrf"),
    ).rejects.toThrow("rate limit reached before sending")
    expect(transport).toHaveBeenCalledTimes(1)
  })
})

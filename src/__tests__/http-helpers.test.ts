import { describe, expect, test } from "bun:test"
import { organiseResponseToResult, tryEndpoints } from "../tools/http-helpers"

function mockResponse(status: number): Response {
  return new Response(null, { status })
}

describe("tryEndpoints", () => {
  test("returns the first response whose status is ok", async () => {
    const calls: string[] = []
    const response = await tryEndpoints(["/a", "/b", "/c"], (endpoint) => {
      calls.push(endpoint)
      return Promise.resolve(mockResponse(endpoint === "/b" ? 200 : 404))
    })
    expect(response.status).toBe(200)
    expect(calls).toEqual(["/a", "/b"])
  })

  test("returns the first response whose status is 302", async () => {
    const calls: string[] = []
    const response = await tryEndpoints(["/a", "/b"], (endpoint) => {
      calls.push(endpoint)
      return Promise.resolve(mockResponse(endpoint === "/a" ? 302 : 200))
    })
    expect(response.status).toBe(302)
    expect(calls).toEqual(["/a"])
  })

  test("returns the last response when all endpoints fail", async () => {
    const calls: string[] = []
    const response = await tryEndpoints(["/a", "/b"], (endpoint) => {
      calls.push(endpoint)
      return Promise.resolve(mockResponse(404))
    })
    expect(response.status).toBe(404)
    expect(calls).toEqual(["/a", "/b"])
  })

  test.each([403, 422, 429, 500])(
    "stops after a response with status %i",
    async (status) => {
      const calls: string[] = []
      const response = await tryEndpoints(["/a", "/b"], (endpoint) => {
        calls.push(endpoint)
        return Promise.resolve(mockResponse(status))
      })

      expect(response.status).toBe(status)
      expect(calls).toEqual(["/a"])
    },
  )

  test("throws if the endpoint list is empty", async () => {
    await expect(
      tryEndpoints([], () => Promise.resolve(mockResponse(200))),
    ).rejects.toThrow("no endpoints attempted")
  })
})

describe("organiseResponseToResult", () => {
  test("runs onSuccess and returns success on 2xx", () => {
    let called = false
    const result = organiseResponseToResult(mockResponse(204), () => {
      called = true
    })
    expect(result).toEqual({ success: true })
    expect(called).toBe(true)
  })

  test("runs onSuccess and returns success on 302", () => {
    let called = false
    const result = organiseResponseToResult(mockResponse(302), () => {
      called = true
    })
    expect(result).toEqual({ success: true })
    expect(called).toBe(true)
  })

  test("returns a failure result and skips onSuccess on 4xx/5xx", () => {
    let called = false
    const result = organiseResponseToResult(mockResponse(500), () => {
      called = true
    })
    expect(result.success).toBe(false)
    expect(result.error).toContain("500")
    expect(called).toBe(false)
  })
})

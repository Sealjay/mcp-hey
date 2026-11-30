import { parse as parseHtml } from "node-html-parser"
import { HeyError } from "./errors"
import {
  ensureValidSession,
  getCookieHeader,
  loadSession,
  runAuthHelper,
  type Session,
  validateAuthenticatedSession,
} from "./session"

const BASE_URL = "https://app.hey.com"
const MAX_HTML_BYTES = 8 * 1024 * 1024

export interface HeyPage {
  text: string
  url: URL
}

export function heyUrl(path: string, base = BASE_URL): URL {
  const url = new URL(path, base)
  if (url.origin !== BASE_URL || url.username || url.password) {
    throw new Error("Request is outside the HEY origin")
  }
  return url
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ""

  const decoder = new TextDecoder()
  const chunks: string[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(
          `HEY response exceeds the ${maxBytes / (1024 * 1024)} MiB limit`,
        )
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
    return chunks.join("")
  } finally {
    reader.releaseLock()
  }
}

function isSignInRedirect(location: string): boolean {
  try {
    return heyUrl(location).pathname.includes("/sign_in")
  } catch {
    return false
  }
}

// Browser-identical headers for Chrome 130 on macOS
function getBrowserHeaders(session: Session): Record<string, string> {
  return {
    Host: "app.hey.com",
    "sec-ch-ua": '"Chromium";v="130", "Google Chrome";v="130"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"macOS"',
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-User": "?1",
    "Sec-Fetch-Dest": "document",
    "Accept-Encoding": "gzip, deflate, br",
    "Accept-Language": "en-GB,en;q=0.9",
    Cookie: getCookieHeader(session),
  }
}

function getAjaxHeaders(
  session: Session,
  csrfToken?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    Host: "app.hey.com",
    "sec-ch-ua": '"Chromium";v="130", "Google Chrome";v="130"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"macOS"',
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    Accept: "text/html, application/xhtml+xml",
    "Accept-Encoding": "gzip, deflate, br",
    "Accept-Language": "en-GB,en;q=0.9",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Dest": "empty",
    "X-Requested-With": "XMLHttpRequest",
    Cookie: getCookieHeader(session),
  }

  if (csrfToken) {
    headers["X-CSRF-Token"] = csrfToken
  }

  return headers
}

interface RateLimitInfo {
  remaining: number
  limit: number
  until?: number
}

// Proactive rate limiter state
const rateLimiter = {
  lastRequestTime: 0,
  minIntervalMs: 100, // Minimum 100ms between requests
  remainingQuota: 100, // Start with conservative estimate
  quotaResetTime: 0,
}

function parseRateLimitHeaders(response: Response): RateLimitInfo | null {
  const remaining = response.headers.get("x-ratelimit-remaining")
  const limit = response.headers.get("x-ratelimit-limit")

  if (remaining && limit) {
    return {
      remaining: Number.parseInt(remaining, 10),
      limit: Number.parseInt(limit, 10),
      until: response.headers.get("x-ratelimit-reset")
        ? Number.parseInt(response.headers.get("x-ratelimit-reset")!, 10)
        : undefined,
    }
  }
  return null
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Requests left in the current rate-limit window: Hey's last
 * `x-ratelimit-remaining`, minus requests made since (an estimate). Optional
 * background work, such as sender group lookups, checks this before starting.
 */
export function rateLimitHeadroom(): number {
  const now = Date.now()
  if (rateLimiter.quotaResetTime > 0 && now > rateLimiter.quotaResetTime) {
    return 100
  }
  return rateLimiter.remainingQuota
}

/**
 * Proactive rate limiting - waits if we're approaching limits.
 */
async function waitForRateLimit(): Promise<void> {
  const now = Date.now()

  // Check if quota has reset (assume 60s window if no reset time known)
  if (rateLimiter.quotaResetTime > 0 && now > rateLimiter.quotaResetTime) {
    rateLimiter.remainingQuota = 100
    rateLimiter.quotaResetTime = 0
  }

  // Enforce minimum interval between requests
  const timeSinceLastRequest = now - rateLimiter.lastRequestTime
  if (timeSinceLastRequest < rateLimiter.minIntervalMs) {
    await sleep(rateLimiter.minIntervalMs - timeSinceLastRequest)
  }

  // If quota is low, add progressive delays
  if (rateLimiter.remainingQuota < 20) {
    const delayMs = Math.max(
      0,
      Math.min(500, (20 - rateLimiter.remainingQuota) * 50),
    )
    await sleep(delayMs)
  }

  // Decrement quota optimistically (will be corrected by response headers)
  rateLimiter.remainingQuota = Math.max(0, rateLimiter.remainingQuota - 1)
  rateLimiter.lastRequestTime = Date.now()
}

/**
 * Update rate limiter state from response headers.
 */
function updateRateLimiter(rateLimit: RateLimitInfo): void {
  rateLimiter.remainingQuota = rateLimit.remaining
  if (rateLimit.until) {
    rateLimiter.quotaResetTime = rateLimit.until * 1000
  }
}

async function backoff(attempt: number): Promise<void> {
  const baseDelay = 2 ** attempt * 1000
  const jitter = Math.random() * 500
  await sleep(baseDelay + jitter)
}

function isSafeRequest(method = "GET"): boolean {
  return ["GET", "HEAD"].includes(method.toUpperCase())
}

async function fetchOnce(url: string, options: RequestInit): Promise<Response> {
  await waitForRateLimit()
  const response = await fetch(url, options)
  const rateLimit = parseRateLimitHeaders(response)
  if (rateLimit) updateRateLimiter(rateLimit)
  return response
}

async function fetchWithRetry(
  url: string,
  options: RequestInit,
): Promise<Response> {
  if (!isSafeRequest(options.method)) {
    if (
      rateLimiter.remainingQuota === 0 &&
      rateLimiter.quotaResetTime > Date.now()
    ) {
      throw new HeyError(
        "rate_limited",
        "HEY rate limit reached before sending the request. Try again after it resets.",
        429,
      )
    }
    let response: Response
    try {
      response = await fetchOnce(url, options)
    } catch {
      throw new HeyError(
        "write_outcome_unknown",
        "HEY write outcome is unknown after a network error",
      )
    }
    if (response.status >= 500 || response.status === 429) {
      await response.body?.cancel().catch(() => {})
      throw new HeyError(
        "write_outcome_unknown",
        `HEY write outcome is unknown (HTTP ${response.status})`,
        response.status,
      )
    }
    return response
  }

  const maxAttempts = 3
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let response: Response
    try {
      response = await fetchOnce(url, options)
    } catch (err) {
      if (attempt === maxAttempts - 1) throw err
      await backoff(attempt)
      continue
    }

    if (response.status < 500 && response.status !== 429) {
      return response
    }
    await response.body?.cancel().catch(() => {})
    if (attempt === maxAttempts - 1) {
      throw new HeyError(
        response.status === 429 ? "rate_limited" : "transient",
        `Request failed with status ${response.status}`,
        response.status,
      )
    }

    console.error(
      `[mcp-hey] HTTP ${response.status}, retrying (attempt ${attempt + 1}/${maxAttempts})`,
    )
    const waitMs =
      response.status === 429 ? rateLimiter.quotaResetTime - Date.now() : 0
    if (waitMs > 0) {
      await sleep(waitMs)
    } else {
      await backoff(attempt)
    }
  }

  throw new HeyError("transient", "Request failed after retries")
}

// CSRF token cache TTL (5 minutes)
const CSRF_TOKEN_TTL_MS = 5 * 60 * 1000

export class HeyClient {
  private session: Session | null = null
  private cachedCsrfToken: string | null = null
  private csrfTokenExpiry = 0
  private refreshInFlight: Promise<void> | null = null

  constructor(
    private readonly sessionDeps: {
      ensureValidSession: () => Promise<Session | null>
      loadSession: () => Promise<Session | null>
      runAuthHelper: () => Promise<boolean>
      validateAuthenticatedSession: (
        session: Session | null,
      ) => Promise<Session | null>
    } = {
      ensureValidSession,
      loadSession,
      runAuthHelper,
      validateAuthenticatedSession,
    },
  ) {}

  async ensureSession(): Promise<Session> {
    if (!this.session) {
      this.session = await this.sessionDeps.ensureValidSession()
    }
    if (!this.session) {
      throw new Error("Failed to authenticate with Hey.com")
    }
    return this.session
  }

  async refreshSession(): Promise<void> {
    if (this.refreshInFlight) {
      return this.refreshInFlight
    }

    this.refreshInFlight = (async () => {
      const success = await this.sessionDeps.runAuthHelper()
      this.invalidateCsrfToken()
      if (!success) {
        this.session = null
        return
      }
      this.session = await this.sessionDeps.validateAuthenticatedSession(
        await this.sessionDeps.loadSession(),
      )
    })().finally(() => {
      this.refreshInFlight = null
    })

    return this.refreshInFlight
  }

  private async handleResponse(
    response: Response,
    isWrite: boolean,
  ): Promise<Response> {
    // Check for redirect to sign_in (session expired)
    const location = response.headers.get("location")
    if (response.status === 302 && location && isSignInRedirect(location)) {
      await response.body?.cancel().catch(() => {})
      console.error("[mcp-hey] Session expired, refreshing...")
      await this.refreshSession()
      throw new Error(
        isWrite ? "Session expired" : "Session expired, please retry",
      )
    }
    return response
  }

  private async request(url: URL, options: RequestInit): Promise<Response> {
    const response = await fetchWithRetry(url.href, options)
    const isWrite = !isSafeRequest(options.method)
    if (isWrite && response.status === 422) {
      // 422 can be a validation error. Refresh the token on the next write.
      this.invalidateCsrfToken()
    }
    return this.handleResponse(response, isWrite)
  }

  async fetch(path: string, options: RequestInit = {}): Promise<Response> {
    const url = heyUrl(path)
    const session = await this.ensureSession()

    return this.request(url, {
      ...options,
      headers: {
        ...getBrowserHeaders(session),
        ...(options.headers || {}),
      },
      redirect: "manual",
    })
  }

  async fetchHtml(path: string, maxRedirects = 5): Promise<string> {
    return (await this.fetchPage(path, { maxRedirects })).text
  }

  async fetchPage(
    path: string,
    { maxRedirects = 5, maxBytes = MAX_HTML_BYTES } = {},
  ): Promise<HeyPage> {
    let currentUrl = heyUrl(path)
    let redirectCount = 0

    while (redirectCount < maxRedirects) {
      const response = await this.fetch(currentUrl.href)

      // Handle redirects (301, 302, 303, 307, 308)
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location")
        await response.body?.cancel().catch(() => {})

        if (!location) {
          throw new Error("HEY redirect is missing its location")
        }

        // Check for auth redirect
        if (isSignInRedirect(location)) {
          console.error("[mcp-hey] Session expired (redirect to sign_in)")
          await this.refreshSession()
          throw new Error("Session expired, please retry")
        }

        currentUrl = heyUrl(location, currentUrl.href)
        redirectCount++
        continue
      }

      // Check for HTTP errors (404, 500, etc.)
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new HeyError(
          "request_failed",
          `HTTP ${response.status}: Failed to fetch from HEY`,
          response.status,
        )
      }

      return {
        text: await readBoundedBody(response, maxBytes),
        url: currentUrl,
      }
    }

    throw new Error(`Too many HEY redirects (${maxRedirects})`)
  }

  async getCsrfToken(): Promise<string> {
    // Return cached token if still valid
    if (this.cachedCsrfToken && Date.now() < this.csrfTokenExpiry) {
      return this.cachedCsrfToken
    }

    const html = await this.fetchHtml("/imbox")
    const root = parseHtml(html)
    const meta = root.querySelector('meta[name="csrf-token"]')

    if (!meta) {
      throw new Error("CSRF token not found")
    }

    const token = meta.getAttribute("content")
    if (!token) {
      throw new Error("CSRF token is empty")
    }

    // Cache the token
    this.cachedCsrfToken = token
    this.csrfTokenExpiry = Date.now() + CSRF_TOKEN_TTL_MS

    return token
  }

  /**
   * Invalidate the cached CSRF token.
   * Call this if a request fails with a CSRF error.
   */
  invalidateCsrfToken(): void {
    this.cachedCsrfToken = null
    this.csrfTokenExpiry = 0
  }

  /**
   * Shared request logic. Each public verb variant supplies its own header builder.
   */
  private async _request(
    method: string,
    path: string,
    body: URLSearchParams | FormData | undefined,
    headersFn: (session: Session, token: string) => Record<string, string>,
    csrfToken?: string,
  ): Promise<Response> {
    const url = heyUrl(path)
    const session = await this.ensureSession()
    const token = csrfToken || (await this.getCsrfToken())

    const headers = headersFn(session, token)

    if (body) {
      headers["Content-Type"] = "application/x-www-form-urlencoded"
    }

    return this.request(url, {
      method,
      headers,
      body: body?.toString(),
      redirect: "manual",
    })
  }

  async post(
    path: string,
    body?: URLSearchParams | FormData,
    csrfToken?: string,
  ): Promise<Response> {
    return this._request(
      "POST",
      path,
      body,
      (session, token) => ({ ...getAjaxHeaders(session, token) }),
      csrfToken,
    )
  }

  async postForm(
    path: string,
    body?: URLSearchParams | FormData,
    csrfToken?: string,
  ): Promise<Response> {
    return this._request(
      "POST",
      path,
      body,
      (session, token) => ({
        ...getBrowserHeaders(session),
        "X-CSRF-Token": token,
        Origin: BASE_URL,
        Referer: `${BASE_URL}/imbox`,
      }),
      csrfToken,
    )
  }

  async postTurbo(
    path: string,
    body?: URLSearchParams | FormData,
    csrfToken?: string,
  ): Promise<Response> {
    return this._request(
      "POST",
      path,
      body,
      (session, token) => ({
        ...getBrowserHeaders(session),
        Accept: "text/vnd.turbo-stream.html, text/html, application/xhtml+xml",
        "X-CSRF-Token": token,
        Origin: BASE_URL,
        Referer: `${BASE_URL}/imbox`,
      }),
      csrfToken,
    )
  }

  async delete(path: string, csrfToken?: string): Promise<Response> {
    return this._request(
      "DELETE",
      path,
      undefined,
      (session, token) => getAjaxHeaders(session, token),
      csrfToken,
    )
  }

  async put(
    path: string,
    body?: URLSearchParams | FormData,
    csrfToken?: string,
  ): Promise<Response> {
    return this._request(
      "PUT",
      path,
      body,
      (session, token) => ({ ...getAjaxHeaders(session, token) }),
      csrfToken,
    )
  }
}

// Export singleton instance
export const heyClient = new HeyClient()

import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, open, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { spawn } from "bun"
import { AUTH_DIR, DATA_DIR } from "./paths"

/**
 * Resolve the absolute path to the python3 interpreter without relying on
 * PATH at spawn time (which would be vulnerable to PATH-hijacking).
 *
 * We try a fixed list of well-known locations first, then fall back to
 * Bun.which() (which still uses PATH but at least pre-resolves to an
 * absolute path before the subprocess is spawned).
 */
export function resolvePython3(): string {
  const knownPaths = [
    "/usr/local/bin/python3",
    "/opt/homebrew/bin/python3",
    "/usr/bin/python3",
  ]
  for (const p of knownPaths) {
    if (existsSync(p)) return p
  }
  const resolved = Bun.which("python3")
  if (!resolved) {
    throw new Error(
      "python3 not found; install Python 3 to use the Hey auth helper",
    )
  }
  return resolved
}

const COOKIES_PATH = join(DATA_DIR, "hey-cookies.json")
const AUTH_SCRIPT = join(AUTH_DIR, "hey-auth.py")

export interface Cookie {
  name: string
  value: string
  domain: string
  path: string
  expiry?: number
}

export interface Session {
  cookies: Cookie[]
  lastValidated: number
}

const REQUIRED_SESSION_COOKIE_NAMES = new Set(["session_token", "_hey_session"])

function isHeyCookie(cookie: Cookie | null): cookie is Cookie {
  if (
    typeof cookie?.domain !== "string" ||
    typeof cookie.name !== "string" ||
    typeof cookie.value !== "string" ||
    typeof cookie.path !== "string"
  ) {
    return false
  }
  const domain = cookie.domain.replace(/^\./, "").toLowerCase()
  return domain === "hey.com" || domain === "app.hey.com"
}

export async function loadSession(): Promise<Session | null> {
  try {
    const session = (await Bun.file(COOKIES_PATH).json()) as Session | null
    if (!Array.isArray(session?.cookies)) return null
    session.cookies = session.cookies.filter(isHeyCookie)
    return hasAuthenticatedSessionCookie(session) ? session : null
  } catch {
    return null
  }
}

export async function saveSession(session: Session): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 })
  const tmpPath = join(DATA_DIR, `hey-cookies.${randomUUID()}.tmp`)
  const file = await open(tmpPath, "wx", 0o600)
  try {
    try {
      const cookies = session.cookies.filter(isHeyCookie)
      await file.writeFile(JSON.stringify({ ...session, cookies }, null, 2))
    } finally {
      await file.close()
    }
    await rename(tmpPath, COOKIES_PATH)
  } finally {
    await rm(tmpPath, { force: true })
  }
}

export function getCookieHeader(session: Session): string {
  return session.cookies
    .filter(isHeyCookie)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ")
}

export async function validateSession(session: Session): Promise<boolean> {
  try {
    const cookieHeader = getCookieHeader(session)
    const response = await fetch("https://app.hey.com/imbox", {
      method: "HEAD",
      headers: {
        Host: "app.hey.com",
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
        Cookie: cookieHeader,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    })

    // If we get redirected to sign_in, session is invalid
    const location = response.headers.get("location")
    if (location?.includes("/sign_in")) {
      return false
    }

    // Check if we got a successful response
    return response.status === 200
  } catch {
    return false
  }
}

export function hasAuthenticatedSessionCookie(session: Session): boolean {
  return session.cookies.some(
    (cookie) =>
      isHeyCookie(cookie) &&
      REQUIRED_SESSION_COOKIE_NAMES.has(cookie.name) &&
      cookie.value.trim().length > 0,
  )
}

export async function validateAuthenticatedSession(
  session: Session | null,
  validate: (session: Session) => Promise<boolean> = validateSession,
): Promise<Session | null> {
  if (!session) {
    return null
  }

  if (!hasAuthenticatedSessionCookie(session)) {
    console.error(
      "[mcp-hey] Auth helper returned cookies without a Hey session",
    )
    return null
  }

  const isValid = await validate(session)
  if (!isValid) {
    console.error("[mcp-hey] Auth helper returned an invalid Hey session")
    return null
  }

  session.lastValidated = Date.now()
  await saveSession(session)
  return session
}

export async function runAuthHelper(): Promise<boolean> {
  console.error("[mcp-hey] Starting authentication helper...")

  const pythonPath = resolvePython3()
  const proc = spawn({
    cmd: [pythonPath, AUTH_SCRIPT],
    stdout: "inherit",
    stderr: "inherit",
  })

  const exitCode = await proc.exited

  if (exitCode === 0) {
    console.error("[mcp-hey] Authentication successful")
    return true
  }
  console.error(`[mcp-hey] Authentication failed with code ${exitCode}`)
  return false
}

// Skip validation if session was validated within this many milliseconds
const VALIDATION_GRACE_PERIOD_MS = 5 * 60 * 1000 // 5 minutes

// Single-flight: concurrent callers share one in-flight refresh so we never
// spawn two auth helpers for the same expiry.
let inFlightRefresh: Promise<Session | null> | null = null

export async function ensureValidSession(): Promise<Session | null> {
  if (inFlightRefresh) return inFlightRefresh
  inFlightRefresh = doEnsureValidSession().finally(() => {
    inFlightRefresh = null
  })
  return inFlightRefresh
}

async function doEnsureValidSession(): Promise<Session | null> {
  let session = await loadSession()

  if (session) {
    // Skip validation if session was validated recently
    const timeSinceValidation = Date.now() - session.lastValidated
    if (
      timeSinceValidation >= 0 &&
      timeSinceValidation < VALIDATION_GRACE_PERIOD_MS
    ) {
      return session
    }

    const isValid = await validateSession(session)
    if (isValid) {
      // Update last validated timestamp
      session.lastValidated = Date.now()
      await saveSession(session)
      return session
    }
    console.error("[mcp-hey] Session expired, re-authenticating...")
  } else {
    console.error("[mcp-hey] No session found, starting authentication...")
  }

  // Need to authenticate
  const success = await runAuthHelper()
  if (!success) {
    return null
  }

  // Load the new session
  session = await loadSession()
  return validateAuthenticatedSession(session)
}

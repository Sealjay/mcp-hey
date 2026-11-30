import { HeyError } from "../errors"
import type { OrganiseResult } from "./organise"

export function isEndpointMiss(response: Response): boolean {
  return response.status === 404 || response.status === 405
}

/** Try another endpoint only when HEY could not route the request. */
export async function tryEndpoints(
  endpoints: string[],
  attempt: (endpoint: string) => Promise<Response>,
): Promise<Response> {
  let last: Response | undefined
  for (const endpoint of endpoints) {
    last = await attempt(endpoint)
    if (!isEndpointMiss(last)) return last
  }
  if (!last) {
    throw new HeyError("request_failed", "no endpoints attempted")
  }
  return last
}

/**
 * Convert a write Response into the tool's result shape. `onSuccess` runs
 * only on 2xx or 302 (Hey returns 302 on successful form submits).
 */
export function organiseResponseToResult(
  response: Response,
  onSuccess: () => void,
): OrganiseResult {
  if (response.ok || response.status === 302) {
    onSuccess()
    return { success: true }
  }
  return {
    success: false,
    error: `Request failed with status ${response.status}`,
  }
}

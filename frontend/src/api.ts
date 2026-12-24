import { API_BASE_URL } from './config'

let unauthorizedHandler: (() => void) | null = null

export function onUnauthorized(handler: () => void) {
  unauthorizedHandler = handler
}

export async function apiFetch(path: string, token: string | null, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const response = await fetch(`${API_BASE_URL}${path}`, { ...init, headers })
  if (response.status === 401) unauthorizedHandler?.()
  return response
}

export async function throwApiError(response: Response, fallback: string): Promise<never> {
  let detail = ''
  try {
    const data = await response.json()
    if (data && typeof data.detail === 'string' && data.detail) {
      detail = data.detail
    } else if (data && typeof data.error === 'string' && data.error) {
      detail = data.error
    }
  } catch {
    // Non-JSON body; fall through to the default message.
  }
  if (!detail) detail = `${fallback} (HTTP ${response.status})`
  throw new Error(detail)
}
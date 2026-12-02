/**
 * Staff session for the IVR admin app.
 *
 * - The access token lives in memory only (never localStorage), so a script
 *   injected into the page cannot read a long-lived credential from storage.
 * - The refresh token is an httpOnly cookie set by the backend; it is sent
 *   only to /api/auth and only with the X-Requested-With header.
 * - `authFetch` adds the Authorization header, and on a 401 refreshes once
 *   (shared between concurrent calls) and retries.
 */

export type StaffUser = {
  id: string;
  name: string;
  email: string;
  role: string;
  permissions: string[];
  agentId: string | null;
  mustChangePassword: boolean;
  /** The one domain this user works in; null for the super admin (every domain). */
  domain: { domainId: string; domainCode: string; displayName: string; organizationName: string; industry: string | null } | null;
};

type SessionPayload = { accessToken: string; accessTokenExpiresAt: number; user: StaffUser };

const CSRF_HEADERS = { 'X-Requested-With': 'ivr-admin' };

let accessToken: string | null = null;
let accessTokenExpiresAt = 0;
let currentUser: StaffUser | null = null;
let refreshInFlight: Promise<StaffUser | null> | null = null;
const listeners = new Set<(user: StaffUser | null) => void>();

export function apiBase(): string {
  if (import.meta.env.DEV) return '';
  const fromEnv = import.meta.env.VITE_BACKEND_HTTP_URL as string | undefined;
  return fromEnv && fromEnv.trim() ? fromEnv.trim().replace(/\/$/, '') : '';
}

export function getAccessToken(): string | null {
  return accessToken;
}

export function getCurrentUser(): StaffUser | null {
  return currentUser;
}

export function hasPermission(...required: string[]): boolean {
  const granted = new Set(currentUser?.permissions ?? []);
  return required.every((permission) => granted.has(permission));
}

export function onSessionChange(listener: (user: StaffUser | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function applySession(payload: SessionPayload | null): StaffUser | null {
  accessToken = payload?.accessToken ?? null;
  accessTokenExpiresAt = payload?.accessTokenExpiresAt ?? 0;
  currentUser = payload?.user ?? null;
  listeners.forEach((listener) => listener(currentUser));
  return currentUser;
}

async function readError(response: Response): Promise<string> {
  try {
    const body = await response.json();
    return Array.isArray(body?.message) ? body.message.join(' ') : String(body?.message || response.statusText);
  } catch {
    return response.statusText;
  }
}

export async function login(email: string, password: string): Promise<StaffUser> {
  const response = await fetch(`${apiBase()}/api/auth/login`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  if (!response.ok) throw new Error(await readError(response));
  return applySession((await response.json()) as SessionPayload)!;
}

/** Use the refresh cookie to get a new access token. Resolves null when there is no session. */
export function refreshSession(): Promise<StaffUser | null> {
  refreshInFlight ??= (async () => {
    try {
      const response = await fetch(`${apiBase()}/api/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: CSRF_HEADERS
      });
      if (!response.ok) return applySession(null);
      return applySession((await response.json()) as SessionPayload);
    } catch {
      return applySession(null);
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

export async function logout(): Promise<void> {
  try {
    await fetch(`${apiBase()}/api/auth/logout`, { method: 'POST', credentials: 'include', headers: CSRF_HEADERS });
  } finally {
    applySession(null);
  }
}

function withAuth(init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers);
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
  return { ...init, headers };
}

/** fetch() for /api calls: bearer token, one refresh-and-retry on 401, redirect to login when the session is gone. */
export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (accessToken && accessTokenExpiresAt - Date.now() < 30_000) await refreshSession();
  let response = await fetch(input, withAuth(init));
  if (response.status === 401) {
    const user = await refreshSession();
    if (user) response = await fetch(input, withAuth(init));
    if (!user || response.status === 401) redirectToLogin();
  }
  return response;
}

export function redirectToLogin(): void {
  const path = window.location.pathname;
  if (path.startsWith('/auth/')) return;
  window.location.assign(`/auth/login?next=${encodeURIComponent(path + window.location.search)}`);
}

/** JSON helper over authFetch that surfaces the backend's error message. */
export async function authJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await authFetch(`${apiBase()}${path}`, { ...init, headers });
  if (!response.ok) throw new Error(`${init.method || 'GET'} ${path} failed (${response.status}): ${await readError(response)}`);
  if (response.status === 204) return undefined as T;
  // Nest sends an empty body for a null result.
  const text = await response.text();
  return (text ? JSON.parse(text) : null) as T;
}

/** One-time ticket for opening a staff websocket (?ticket=...). */
export async function websocketTicket(purpose: 'ivr_test' | 'agent_desk' | 'realtime_gateway'): Promise<string> {
  const result = await authJson<{ ticket: string }>('/api/auth/ws-ticket', {
    method: 'POST',
    body: JSON.stringify({ purpose })
  });
  return result.ticket;
}

export function withTicket(url: string, ticket: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(ticket)}`;
}

export async function requestPasswordReset(email: string): Promise<void> {
  const response = await fetch(`${apiBase()}/api/auth/password/forgot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email })
  });
  if (!response.ok && response.status !== 202) throw new Error(await readError(response));
}

export async function resetPassword(token: string, password: string): Promise<void> {
  const response = await fetch(`${apiBase()}/api/auth/password/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, password })
  });
  if (!response.ok) throw new Error(await readError(response));
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await authJson('/api/auth/password/change', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword })
  });
  if (currentUser) applySession({ accessToken: accessToken!, accessTokenExpiresAt, user: { ...currentUser, mustChangePassword: false } });
}

import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';

/**
 * Per-request context (correlation id, client address, staff user) carried
 * through async calls, so audit records and logs written deep inside a
 * service still know which request and user they belong to.
 */
export type RequestContext = {
  correlationId: string;
  ip?: string;
  userAgent?: string;
  method?: string;
  path?: string;
  userId?: string;
  role?: string;
  /** The staff user's domain; null for the super admin (every domain). */
  domainId?: string | null;
  /** Call identifiers when the work belongs to a phone call rather than an HTTP request. */
  callSid?: string;
  conversationId?: string;
};

const storage = new AsyncLocalStorage<RequestContext>();

export function currentContext(): RequestContext | undefined {
  return storage.getStore();
}

export function runWithContext<T>(context: Partial<RequestContext>, fn: () => T): T {
  const parent = storage.getStore();
  return storage.run({ ...parent, ...context, correlationId: context.correlationId || parent?.correlationId || randomUUID() }, fn);
}

/** Attach the authenticated user to the running request's context. */
export function setContextUser(userId: string, role: string, domainId: string | null = null): void {
  const store = storage.getStore();
  if (store) {
    store.userId = userId;
    store.role = role;
    store.domainId = domainId;
  }
}

/** Accept a caller-supplied correlation id only if it looks like one. */
export function sanitizeCorrelationId(value: unknown): string | null {
  const text = Array.isArray(value) ? value[0] : value;
  return typeof text === 'string' && /^[A-Za-z0-9._:-]{8,100}$/.test(text) ? text : null;
}

/** Client IP: first X-Forwarded-For hop when behind a proxy, else the socket address. */
export function clientIp(request: { headers: Record<string, any>; socket?: { remoteAddress?: string }; ip?: string }): string {
  const forwarded = String(request.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (forwarded || request.ip || request.socket?.remoteAddress || '').slice(0, 64);
}

/** Express middleware: one context per request, echoed back as X-Correlation-Id. */
export function requestContextMiddleware(req: any, res: any, next: () => void): void {
  const correlationId = sanitizeCorrelationId(req.headers['x-correlation-id'] || req.headers['x-request-id']) || randomUUID();
  res.setHeader('X-Correlation-Id', correlationId);
  storage.run(
    {
      correlationId,
      ip: clientIp(req),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 255),
      method: req.method,
      path: String(req.originalUrl || req.url || '').split('?')[0].slice(0, 255),
    },
    next,
  );
}

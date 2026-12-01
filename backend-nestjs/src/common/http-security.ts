/**
 * Browser-facing HTTP hardening without extra dependencies.
 */

const DEV_ORIGINS = [/^https?:\/\/localhost(:\d+)?$/, /^https?:\/\/127\.0\.0\.1(:\d+)?$/];

/**
 * CORS origin callback. Allowed: CORS_ALLOWED_ORIGINS (comma separated,
 * exact match) and, outside production, localhost. Requests with no Origin
 * (same-origin navigation, server-to-server, Twilio) are not CORS requests
 * and pass.
 */
export function corsOriginCheck() {
  // Read on every call: decorators (socket.io gateway) build this before .env is loaded.
  return (origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) => {
    if (!origin) return callback(null, true);
    const production = (process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
    const allowed = (process.env.CORS_ALLOWED_ORIGINS || '')
      .split(',')
      .map((value) => value.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    if (allowed.includes(origin)) return callback(null, true);
    if (!production && DEV_ORIGINS.some((pattern) => pattern.test(origin))) return callback(null, true);
    return callback(null, false);
  };
}

export function securityHeaders(req: any, res: any, next: () => void): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self)');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if ((process.env.NODE_ENV || '').trim().toLowerCase() === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  // API responses carry patient data: never cache them in shared caches.
  if (String(req.originalUrl || req.url || '').startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
}

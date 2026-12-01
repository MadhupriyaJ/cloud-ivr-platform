import { CallHandler, ExecutionContext, Injectable, NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, tap } from 'rxjs';
import { AuditCategory, AuditService } from './audit.service';
import { maskPhone } from '../../common/masking';

export const AUDIT_KEY = 'audit:route';

export type AuditRouteOptions = {
  action: string;
  resourceType: string;
  category?: AuditCategory;
  /** Where the resource id comes from: a route param, a query param, or the response body. */
  idFrom?: { param?: string; query?: string[]; response?: string };
  /** Query parameter names to record (values are masked by the audit service). */
  recordQuery?: string[];
};

/**
 * Mark a controller method for the audit trail. The interceptor records one
 * event after the handler finishes (success or failure), with the user,
 * correlation id and masked identifiers.
 */
export const Audit = (options: AuditRouteOptions) => SetMetadata(AUDIT_KEY, options);

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const options = this.reflector.get<AuditRouteOptions | undefined>(AUDIT_KEY, context.getHandler());
    if (!options || context.getType() !== 'http') return next.handle();

    const request = context.switchToHttp().getRequest();
    const record = (outcome: 'success' | 'failure', response?: unknown, error?: unknown) => {
      const metadata: Record<string, unknown> = {};
      for (const name of options.recordQuery ?? []) {
        if (request.query?.[name] !== undefined) metadata[name] = String(request.query[name]);
      }
      if (Array.isArray((response as any)?.items)) metadata.resultCount = (response as any).items.length;
      if (error) metadata.error = (error as any)?.status ?? 'error';
      this.audit.record({
        action: options.action,
        resourceType: options.resourceType,
        resourceId: resourceIdOf(options, request, response),
        category: options.category ?? (request.method === 'GET' ? 'data_access' : 'data_change'),
        outcome,
        metadata,
      });
    };

    return next.handle().pipe(
      tap({
        next: (response) => record('success', response),
        error: (error) => record('failure', undefined, error),
      }),
    );
  }
}

function resourceIdOf(options: AuditRouteOptions, request: any, response: unknown): string {
  const from = options.idFrom;
  if (from?.param && request.params?.[from.param]) return String(request.params[from.param]);
  for (const name of from?.query ?? []) {
    if (request.query?.[name]) {
      const value = String(request.query[name]);
      // Never put a raw phone number in the audit trail.
      return `${name}:${/phone|mobile/i.test(name) ? maskPhone(value) : value}`;
    }
  }
  if (from?.response && response && typeof response === 'object') {
    const value = (response as Record<string, unknown>)[from.response];
    if (value) return String(value);
  }
  return '-';
}

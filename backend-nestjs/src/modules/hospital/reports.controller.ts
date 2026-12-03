import { Body, Controller, Get, Header, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { LabReportAccessService, ViewResult } from './lab-report-access.service';
import { HmsAdapters } from './hms/hms-adapters';
import { scopedDomainId } from '../auth/domain-scope';
import { Public, RequirePermissions } from '../auth/auth.decorators';
import { RateLimiterService } from '../../common/rate-limiter';
import { clientIp } from '../../common/request-context';

/**
 * The page behind the SMS link. Public (the patient has no staff account),
 * protected by the random link token, the date-of-birth check, view limits
 * and expiry. Plain server-rendered HTML with a strict CSP: no scripts.
 */
@Controller('reports')
export class ReportsController {
  constructor(
    private readonly access: LabReportAccessService,
    private readonly rateLimiter: RateLimiterService,
  ) {}

  @Public()
  @Get('view/:token')
  async show(@Param('token') token: string, @Req() request: Request, @Res() response: Response) {
    await this.render(request, response, token);
  }

  @Public()
  @Post('view/:token')
  async check(@Param('token') token: string, @Body() body: { dob?: string }, @Req() request: Request, @Res() response: Response) {
    await this.render(request, response, token, String(body?.dob || ''));
  }

  private async render(request: Request, response: Response, token: string, dob?: string): Promise<void> {
    response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    response.setHeader('Cache-Control', 'no-store');
    response.type('html');

    const limit = await this.rateLimiter.hit(`report-view:${clientIp(request as any)}`, 30, 3_600_000);
    if (!limit.allowed) {
      response.status(429).send(page('Too many attempts', '<p>Please try again later.</p>'));
      return;
    }
    const result = await this.access.view(token, dob || undefined).catch(() => ({ state: 'invalid' }) as ViewResult);
    response.status(result.state === 'invalid' ? 404 : 200).send(renderResult(result, token));
  }
}

@Controller('integrations/hms')
@RequirePermissions('ivr_config:read')
export class HmsHealthController {
  constructor(private readonly hms: HmsAdapters) {}

  /** Health of the user's own hospital's HMS (super admin: `?domainId=`, else the default). */
  @Get('health')
  @Header('Cache-Control', 'no-store')
  async health(@Query('domainId') domainId?: string) {
    return (await this.hms.forDomain(scopedDomainId() ?? domainId ?? null)).health();
  }
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#1f2937;line-height:1.5}
h1{font-size:1.3rem}table{width:100%;border-collapse:collapse;margin-top:12px}td,th{border-bottom:1px solid #e5e7eb;padding:8px;text-align:left;vertical-align:top}
input,button{font-size:1rem;padding:8px 10px}button{background:#1d4ed8;color:#fff;border:0;border-radius:6px}.muted{color:#6b7280;font-size:.9rem}</style></head>
<body>${body}</body></html>`;
}

function renderResult(result: ViewResult, token: string): string {
  const action = `/api/reports/view/${encodeURIComponent(token)}`;
  const dobForm = (message: string) => `<h1>Your lab reports</h1><p>${message}</p>
<form method="post" action="${escapeHtml(action)}"><label>Date of birth / பிறந்த தேதி<br><input type="date" name="dob" required></label> <button type="submit">View</button></form>
<p class="muted">For your privacy we check your date of birth before showing results.</p>`;
  switch (result.state) {
    case 'invalid':
      return page('Link not valid', '<h1>This link is not valid</h1><p>It may have expired or been used too many times. Please call the hospital to get a new link.</p><p>இந்த இணைப்பு செல்லாது. புதிய இணைப்பிற்கு மருத்துவமனையை அழைக்கவும்.</p>');
    case 'ask_dob':
      return page('Your lab reports', dobForm('Enter your date of birth to see your reports.'));
    case 'wrong_dob':
      return page(
        'Your lab reports',
        result.attemptsLeft > 0
          ? dobForm(`That date of birth does not match. ${result.attemptsLeft} attempt(s) left.`)
          : '<h1>Link locked</h1><p>Too many wrong attempts. Please call the hospital.</p>',
      );
    case 'reports': {
      const rows = result.reports.length
        ? result.reports
            .map(
              (report) =>
                `<tr><td>${escapeHtml(report.test)}<div class="muted">${escapeHtml(report.date ?? '')}</div></td><td>${escapeHtml(report.status)}</td><td>${report.result ? escapeHtml(report.result) : '<span class="muted">Not ready yet</span>'}</td></tr>`,
            )
            .join('')
        : '<tr><td colspan="3">No reports found.</td></tr>';
      return page(
        'Your lab reports',
        `<h1>Lab reports${result.patientName ? ` — ${escapeHtml(result.patientName)}` : ''}</h1>
<table><thead><tr><th>Test</th><th>Status</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table>
<p class="muted">Please discuss your results with your doctor. This link works a limited number of times and expires soon; do not forward it.</p>`,
      );
    }
  }
}

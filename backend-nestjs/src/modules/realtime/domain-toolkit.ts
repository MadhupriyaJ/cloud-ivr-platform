import type { RealtimeTool } from './azure-realtime';

/**
 * What the voice assistant can DO on a line depends on the domain's industry:
 * a hospital line books appointments (HospitalToolsService), a bank line
 * checks balances and blocks cards (BankingToolsService). Each industry is one
 * DomainToolkit; the call bridges (browser studio in main.ts, phone calls in
 * telephony-bridge.service.ts) ask DomainToolkitRegistry for the toolkit of
 * the domain being called and never name an industry themselves.
 *
 * Adding an industry = one new toolkit + one line in DomainToolkitRegistry.
 */

/** Per-call facts every toolkit gets when the call starts. */
export type ToolCallContext = {
  /** Caller ID on phone calls; empty for the browser studio. */
  callerPhone?: string;
  conversationId?: string;
  organizationName: string;
  /**
   * The domain being called. Each domain has its own data and its own
   * connection to the client's system (HMS / CBS), resolved from this id.
   */
  domainId?: string;
};

export type ToolResult = Record<string, unknown>;

export type ToolkitDomain = { domainCode: string; industryType?: string | null };

export interface DomainToolkit {
  /** Industry this toolkit serves, e.g. 'healthcare', 'banking'. */
  readonly industry: string;
  appliesTo(domain: ToolkitDomain): boolean;
  /** Tool definitions sent to the realtime model. */
  definitions(): RealtimeTool[];
  /** Workflow rules added to the domain's own instructions. */
  instructions(now?: Date): string;
  /** Per-call facts (directory, products) and speech-to-text vocabulary, for the session started with `key`. */
  directoryContext(key: string): Promise<{ instructions: string; vocabulary: string }>;
  startSession(key: string, context: ToolCallContext): void;
  endSession(key: string): void;
  /** The caller started a new turn (used by "read back, then yes" gates). */
  noteCallerTurn(key: string): void;
  /** Run one tool call. Never throws. */
  execute(key: string, name: string, args: Record<string, any>): Promise<ToolResult>;
}

/** Industry names as staff type them, mapped to the toolkit industry. */
export function normalizeIndustry(value: string | null | undefined): string {
  const text = String(value || '').trim().toLowerCase();
  if (['healthcare', 'hospital', 'clinic', 'health'].includes(text)) return 'healthcare';
  if (['banking', 'bank', 'finance', 'financial'].includes(text)) return 'banking';
  return text;
}

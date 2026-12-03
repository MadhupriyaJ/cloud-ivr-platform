import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { CbsAdapter } from './cbs.types';
import { HttpCbsAdapter, httpCbsConfigFromEnv, httpCbsConfigProblems } from './http-cbs.adapter';
import { MockCbsAdapter } from './mock-cbs.adapter';
import {
  BankAccountEntity,
  BankCardEntity,
  BankCustomerEntity,
  BankLoanEntity,
  BankServiceRequestEntity,
  BankTransactionEntity,
} from './mock-bank.entities';
import { PerDomainAdapters } from '../../integrations/per-domain-adapters';
import type { HttpConnection } from '../../integrations/integrations.service';
import { IntegrationsService } from '../../integrations/integrations.service';

/**
 * Each bank domain's core banking system:
 *
 *   - its own connection (Integrations page) → that bank's CBS over HTTPS;
 *   - otherwise CBS_PROVIDER=http in .env → the deployment's CBS;
 *   - otherwise the mock bank.
 *
 * The mock bank is ONE shared demo dataset (the Bank* tables, or memory before
 * 013_banking_mock.sql). It is never a real bank's data, so it is not split
 * per domain: every bank domain on the mock sees the same demo customers. A
 * real bank always gets its own connection, and its data stays in its CBS.
 */
@Injectable()
export class CbsAdapters extends PerDomainAdapters<CbsAdapter> {
  private readonly mock: MockCbsAdapter;
  private envAdapter: CbsAdapter | null | undefined;

  constructor(
    @Optional() integrations?: IntegrationsService,
    @Optional() @InjectRepository(BankCustomerEntity) customers?: Repository<BankCustomerEntity>,
    @Optional() @InjectRepository(BankAccountEntity) accounts?: Repository<BankAccountEntity>,
    @Optional() @InjectRepository(BankTransactionEntity) transactions?: Repository<BankTransactionEntity>,
    @Optional() @InjectRepository(BankCardEntity) cards?: Repository<BankCardEntity>,
    @Optional() @InjectRepository(BankServiceRequestEntity) requests?: Repository<BankServiceRequestEntity>,
    @Optional() @InjectRepository(BankLoanEntity) loans?: Repository<BankLoanEntity>,
  ) {
    super(integrations);
    this.mock = new MockCbsAdapter(
      customers && accounts && transactions && cards && requests && loans ? { customers, accounts, transactions, cards, requests, loans } : null,
    );
  }

  protected defaultAdapter(): CbsAdapter {
    if (this.envAdapter === undefined) this.envAdapter = this.fromEnv();
    return this.envAdapter ?? this.mock;
  }

  protected builtinAdapter(): CbsAdapter {
    return this.mock;
  }

  protected httpAdapter(config: HttpConnection): CbsAdapter | null {
    const problems = httpCbsConfigProblems(config);
    if (problems.length) {
      this.logger.error(`Core banking connection is misconfigured: ${problems.join(' ')}`);
      return null;
    }
    return new HttpCbsAdapter(config);
  }

  /** CBS_PROVIDER=http: one shared adapter for bank domains without their own connection. */
  private fromEnv(): CbsAdapter | null {
    if ((process.env.CBS_PROVIDER || 'mock').trim().toLowerCase() !== 'http') return null;
    const config = httpCbsConfigFromEnv();
    const problems = httpCbsConfigProblems(config);
    if (problems.length) {
      this.logger.error(`CBS_PROVIDER=http is misconfigured (${problems.join(' ')}); using the mock bank.`);
      return null;
    }
    this.logger.log(`Default core banking system: ${new URL(config.baseUrl).host} (${config.authType}).`);
    return new HttpCbsAdapter(config);
  }
}

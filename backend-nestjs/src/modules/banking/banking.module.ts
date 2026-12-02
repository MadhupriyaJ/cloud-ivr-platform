import { Logger, Module } from '@nestjs/common';
import { getRepositoryToken, TypeOrmModule } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { BankingController } from './banking.controller';
import { BankingToolsService } from './banking-tools.service';
import { CBS_ADAPTER, CbsAdapter } from './cbs/cbs.types';
import { HttpCbsAdapter, httpCbsConfigFromEnv, httpCbsConfigProblems } from './cbs/http-cbs.adapter';
import { MockBankRepositories, MockCbsAdapter } from './cbs/mock-cbs.adapter';
import {
  BankAccountEntity,
  BankCardEntity,
  BankCustomerEntity,
  BankLoanEntity,
  BankServiceRequestEntity,
  BankTransactionEntity,
  MOCK_BANK_ENTITIES,
} from './cbs/mock-bank.entities';

/**
 * CBS_PROVIDER=mock (default) uses the demo bank in the Bank* tables;
 * CBS_PROVIDER=http calls the bank's core banking system
 * (docs/CBS_INTEGRATION.md). A broken http configuration falls back to the
 * mock with an error log, so the line keeps answering, and /api/banking/health
 * reports which provider is live.
 */
export function createCbsAdapter(repos: MockBankRepositories | null): CbsAdapter {
  const logger = new Logger('CbsAdapter');
  const provider = (process.env.CBS_PROVIDER || 'mock').trim().toLowerCase();
  if (provider === 'http') {
    const config = httpCbsConfigFromEnv();
    const problems = httpCbsConfigProblems(config);
    if (!problems.length) {
      logger.log(`Using the bank's core banking system at ${new URL(config.baseUrl).host} (${config.authType}).`);
      return new HttpCbsAdapter(config);
    }
    logger.error(`CBS_PROVIDER=http is misconfigured (${problems.join(' ')}); using the mock bank.`);
  }
  return new MockCbsAdapter(repos);
}

@Module({
  imports: [TypeOrmModule.forFeature(MOCK_BANK_ENTITIES)],
  controllers: [BankingController],
  providers: [
    BankingToolsService,
    {
      provide: CBS_ADAPTER,
      useFactory: (
        customers: Repository<BankCustomerEntity>,
        accounts: Repository<BankAccountEntity>,
        transactions: Repository<BankTransactionEntity>,
        cards: Repository<BankCardEntity>,
        requests: Repository<BankServiceRequestEntity>,
        loans: Repository<BankLoanEntity>,
      ) => createCbsAdapter({ customers, accounts, transactions, cards, requests, loans }),
      inject: MOCK_BANK_ENTITIES.map((entity) => getRepositoryToken(entity)),
    },
  ],
  exports: [BankingToolsService, CBS_ADAPTER],
})
export class BankingModule {}

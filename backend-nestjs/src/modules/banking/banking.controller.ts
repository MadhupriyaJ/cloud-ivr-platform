import { BadRequestException, Body, Controller, Get, Inject, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { RequirePermissions } from '../auth/auth.decorators';
import { AuditService } from '../audit/audit.service';
import { maskPhone } from '../../common/masking';
import {
  CBS_ADAPTER,
  CardBlockReason,
  CbsAdapter,
  CbsCustomer,
  CbsError,
  SERVICE_REQUEST_STATUSES,
  ServiceRequestStatus,
} from './cbs/cbs.types';
import { cbsIdempotencyKey } from './cbs/http-cbs.adapter';

class UpdateServiceRequestDto {
  @IsIn(['in_progress', 'completed', 'rejected'])
  status!: ServiceRequestStatus;
}

class BlockCardDto {
  @IsIn(['lost', 'stolen', 'damaged', 'suspected_fraud', 'other'])
  reason!: CardBlockReason;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

/**
 * Bank workspace for the bank's staff: look up a customer, see their accounts
 * (masked), cards and requests, block a card, and work the service request
 * queue the IVR fills. Everything goes through CbsAdapter, so in production
 * staff see the bank's live CBS data, never a copy.
 */
@Controller('banking')
@RequirePermissions('bank_customers:read')
export class BankingController {
  constructor(
    @Inject(CBS_ADAPTER) private readonly cbs: CbsAdapter,
    private readonly audit: AuditService,
  ) {}

  @Get('health')
  health() {
    return this.cbs.health();
  }

  @Get('customers')
  async customers(@Query('search') search = '', @Query('limit') limit?: string) {
    const items = await this.cbs.searchCustomers(String(search).slice(0, 80), clampLimit(limit, 25));
    return { items: items.map(publicCustomer) };
  }

  @Get('customers/:customerId')
  async customer(@Param('customerId') customerId: string) {
    const customer = await this.cbs.getCustomer(checkId(customerId));
    if (!customer) throw new NotFoundException('Customer not found.');
    const [accounts, cards, requests, loans] = await Promise.all([
      this.cbs.listAccounts(customer.customerId),
      this.cbs.listCards(customer.customerId),
      this.cbs.listServiceRequests(customer.customerId),
      this.cbs.listLoans(customer.customerId),
    ]);
    this.audit.record({ action: 'banking.customer_view', resourceType: 'bank_customer', resourceId: customer.customerId, category: 'data_access' });
    return { customer: publicCustomer(customer), accounts, cards, requests, loans };
  }

  @Get('service-requests')
  @RequirePermissions('bank_service_requests:read')
  async serviceRequests(@Query('status') status?: string, @Query('limit') limit?: string) {
    if (status && !SERVICE_REQUEST_STATUSES.includes(status as ServiceRequestStatus)) {
      throw new BadRequestException(`status must be one of ${SERVICE_REQUEST_STATUSES.join(', ')}.`);
    }
    return { items: await this.cbs.listAllServiceRequests({ status: (status || undefined) as ServiceRequestStatus | undefined, limit: clampLimit(limit, 100) }) };
  }

  @Patch('service-requests/:requestId')
  @RequirePermissions('bank_service_requests:write')
  async updateServiceRequest(@Param('requestId') requestId: string, @Body() body: UpdateServiceRequestDto) {
    const updated = await this.cbs.updateServiceRequestStatus(checkId(requestId), body.status).catch(notFoundAsHttp);
    this.audit.record({
      action: 'banking.service_request_status',
      resourceType: 'bank_service_request',
      resourceId: updated.requestId,
      category: 'data_change',
      metadata: { reference: updated.reference, status: body.status },
    });
    return updated;
  }

  @Post('cards/:cardId/block')
  @RequirePermissions('bank_cards:manage')
  async blockCard(@Param('cardId') cardId: string, @Body() body: BlockCardDto) {
    const id = checkId(cardId);
    const blocked = await this.cbs.blockCard(id, body.reason, cbsIdempotencyKey('staff-block', id)).catch(notFoundAsHttp);
    this.audit.record({
      action: 'banking.card_block',
      resourceType: 'bank_card',
      resourceId: blocked.cardId,
      category: 'data_change',
      metadata: { reason: body.reason, reference: blocked.blockReference, alreadyBlocked: blocked.alreadyBlocked, note: body.note },
    });
    return blocked;
  }
}

/** Staff see who the customer is, with contact details masked. */
function publicCustomer(customer: CbsCustomer) {
  return {
    customerId: customer.customerId,
    customerCode: customer.customerCode,
    fullName: customer.fullName,
    phoneMasked: maskPhone(customer.phoneNumber),
    status: customer.status,
    segment: customer.segment,
    branchName: customer.branchName,
  };
}

function checkId(value: string): string {
  const text = String(value || '').trim();
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(text)) throw new BadRequestException('Invalid id.');
  return text;
}

function clampLimit(value: string | undefined, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.min(Math.floor(number), 200) : fallback;
}

function notFoundAsHttp(error: unknown): never {
  if (error instanceof CbsError && error.kind === 'not_found') throw new NotFoundException('Not found.');
  if (error instanceof CbsError && (error.kind === 'conflict' || error.kind === 'invalid_request')) throw new BadRequestException(error.message);
  throw error;
}

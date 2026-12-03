import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { HospitalService } from '../hospital.service';
import { PatientEntity } from '../patient.entity';
import { HmsAdapter } from './hms.types';
import { DatabaseHmsAdapter } from './database-hms.adapter';
import { HttpHmsAdapter, httpHmsConfigFromEnv, httpHmsConfigProblems } from './http-hms.adapter';
import { HttpConnection, IntegrationsService } from '../../integrations/integrations.service';
import { PerDomainAdapters } from '../../integrations/per-domain-adapters';
import { DomainEntity } from '../../domains/domain.entity';
import { industryOf } from '../../auth/permissions';

/**
 * Each hospital's HMS: the voice tools, reminders and report links ask for
 * the adapter of the hospital (domain) they work for.
 *
 *   - Its own connection (Integrations page) → that hospital's HMS over HTTPS.
 *   - Otherwise the deployment default: HMS_PROVIDER=http in .env (one shared
 *     HMS, the single-hospital set-up), else this platform's database,
 *     limited to that hospital's doctors, patients and appointments.
 */
@Injectable()
export class HmsAdapters extends PerDomainAdapters<HmsAdapter> {
  private envAdapter: HmsAdapter | null | undefined;

  constructor(
    private readonly hospital: HospitalService,
    @InjectRepository(PatientEntity) private readonly patients: Repository<PatientEntity>,
    @InjectRepository(DomainEntity) private readonly domains: Repository<DomainEntity>,
    @Optional() integrations?: IntegrationsService,
  ) {
    super(integrations);
  }

  /** Hospitals served by this deployment, for jobs that run across all of them (reminders). */
  async hospitals(): Promise<Array<{ domainId: string; organizationName: string }>> {
    const domains = await this.domains.find({ where: { isActive: true } });
    return domains
      .filter((domain) => industryOf(domain.industryType) === 'healthcare')
      .map((domain) => ({ domainId: domain.domainId, organizationName: domain.organizationName }));
  }

  protected defaultAdapter(domainId: string | null): HmsAdapter {
    return this.fromEnv() ?? new DatabaseHmsAdapter(this.hospital, this.patients, domainId);
  }

  protected builtinAdapter(domainId: string): HmsAdapter {
    return new DatabaseHmsAdapter(this.hospital, this.patients, domainId);
  }

  protected httpAdapter(config: HttpConnection): HmsAdapter | null {
    return httpHmsConfigProblems(config).length ? null : new HttpHmsAdapter(config);
  }

  /** HMS_PROVIDER=http from .env, built once; null when not set (or broken: logged). */
  private fromEnv(): HmsAdapter | null {
    if (this.envAdapter !== undefined) return this.envAdapter;
    this.envAdapter = null;
    if ((process.env.HMS_PROVIDER || 'database').trim().toLowerCase() === 'http') {
      const config = httpHmsConfigFromEnv();
      const problems = httpHmsConfigProblems(config);
      if (problems.length) this.logger.error(`HMS_PROVIDER=http is misconfigured (${problems.join(' ')}); using the built-in database.`);
      else {
        this.logger.log(`Default HMS: ${new URL(config.baseUrl).host} (${config.authType}).`);
        this.envAdapter = new HttpHmsAdapter(config);
      }
    }
    return this.envAdapter;
  }
}

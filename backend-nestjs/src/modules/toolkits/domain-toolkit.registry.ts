import { Injectable } from '@nestjs/common';
import { DomainToolkit, ToolkitDomain } from '../realtime/domain-toolkit';
import { HospitalToolsService } from '../hospital/hospital-tools.service';
import { BankingToolsService } from '../banking/banking-tools.service';

/**
 * The one place that knows which industries have voice tools. The call
 * bridges ask for the toolkit of the domain being called; a domain whose
 * industry has no toolkit gets none (the assistant can still talk and hand
 * the caller to a person).
 *
 * New industry: build its DomainToolkit, export it from its module, add it here.
 */
@Injectable()
export class DomainToolkitRegistry {
  private readonly toolkits: DomainToolkit[];

  constructor(hospital: HospitalToolsService, banking: BankingToolsService) {
    this.toolkits = [hospital, banking];
  }

  forDomain(domain: ToolkitDomain): DomainToolkit | null {
    return this.toolkits.find((toolkit) => toolkit.appliesTo(domain)) ?? null;
  }

  /** Industries the platform can run a voice IVR for. */
  get industries(): string[] {
    return this.toolkits.map((toolkit) => toolkit.industry);
  }
}

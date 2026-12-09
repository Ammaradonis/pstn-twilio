import { Controller, Get } from '@nestjs/common';

import { SoftphoneConfig } from '../softphone/softphone.config';

import { PstnFreeswitchHealthService } from './pstn-freeswitch-health.service';
import { PstnConfig } from './pstn.config';
import { gatewayFor } from './pstn.registry';

/**
 * Coarse, unauthenticated health endpoints.
 *
 * `/api/health/twilio` keeps its existing meaning and is untouched. These three are
 * additive and deliberately return **only a status word** — no number, no hostname,
 * no account id — because they are public. The detailed report that names checks,
 * providers and remediation steps lives behind JWT at `/api/voipms/diagnostics` and
 * `/api/telnyx/diagnostics`.
 *
 * A caller of these endpoints learns "is the integration configured enough to try",
 * which is exactly what an uptime monitor needs and nothing more.
 */
@Controller('health')
export class PstnHealthController {
  constructor(
    private readonly config: PstnConfig,
    private readonly softphone: SoftphoneConfig,
    private readonly freeSwitch: PstnFreeswitchHealthService,
  ) {}

  @Get('freeswitch')
  async freeswitch(): Promise<{ status: string; checks: Record<string, string> }> {
    const checks: Record<string, string> = {
      module: this.softphone.env.enabled ? 'enabled' : 'disabled',
      wss: this.softphone.registrationReady ? 'configured' : 'not_configured',
      bridge: this.softphone.bridgeReady ? 'configured' : 'not_configured',
    };
    // Probe the switch through the same read-only path the diagnostics use. Each
    // provider is probed separately because the gateway check is provider-scoped:
    // asking only about VoIP.ms left the Telnyx gateway permanently "unknown" even
    // when the switch was reporting it as REGED.
    const [voipmsChecks, telnyxChecks] = await Promise.all([
      this.freeSwitch.switchChecks('VOIPMS').catch(() => []),
      this.freeSwitch.switchChecks('TELNYX').catch(() => []),
    ]);
    const controlPlane = voipmsChecks.find((check) => check.name === 'FreeSWITCH control plane');
    checks.controlPlane = controlPlane?.state ?? 'unknown';
    checks.gatewayVoipms =
      voipmsChecks.find((check) => check.name.includes('gateway'))?.state ?? 'unknown';
    checks.gatewayTelnyx =
      telnyxChecks.find((check) => check.name.includes('gateway'))?.state ?? 'unknown';

    const ok =
      this.softphone.env.enabled &&
      this.softphone.registrationReady &&
      checks.controlPlane === 'ok';
    return { status: ok ? 'ok' : 'degraded', checks };
  }

  @Get('voipms')
  voipms(): { status: string; checks: Record<string, string> } {
    const configured =
      this.config.voipmsApiUsername !== null && this.config.voipmsApiPassword !== null;
    return {
      status: !this.config.enabled('VOIPMS') ? 'disabled' : configured ? 'ok' : 'not_configured',
      checks: {
        enabled: String(this.config.enabled('VOIPMS')),
        api: configured ? 'configured' : 'not_configured',
        gateway: gatewayFor('VOIPMS'),
        webhook: this.config.voipmsWebhookSecret ? 'configured' : 'not_configured',
      },
    };
  }

  @Get('telnyx')
  telnyx(): { status: string; checks: Record<string, string> } {
    const configured = this.config.telnyxApiKey !== null;
    return {
      status: !this.config.enabled('TELNYX') ? 'disabled' : configured ? 'ok' : 'not_configured',
      checks: {
        enabled: String(this.config.enabled('TELNYX')),
        api: configured ? 'configured' : 'not_configured',
        gateway: gatewayFor('TELNYX'),
        webhook: this.config.telnyxWebhookPublicKey ? 'configured' : 'not_configured',
      },
    };
  }
}

import { Injectable, Logger } from '@nestjs/common';
import type { PstnCheck, PstnProvider } from '@pstn-twilio/shared';

import { SoftphoneBridgeService } from '../softphone/softphone-bridge.service';
import { SoftphoneDevicesService } from '../softphone/softphone-devices.service';
import { SoftphoneDiagnosticsService } from '../softphone/softphone-diagnostics.service';
import { SoftphoneConfig } from '../softphone/softphone.config';

import { gatewayFor, PSTN_WIRING } from './pstn.registry';

/**
 * The FreeSWITCH-side half of the new providers' diagnostics.
 *
 * It answers questions a carrier API cannot: is the switch reachable through the
 * bridge, is the browser SIP profile alive, is *this provider's* gateway registered,
 * and how many devices are registered right now. Everything here comes from the
 * existing softphone diagnostics and bridge — no new FreeSWITCH access path is
 * introduced, and nothing here can be used to run an arbitrary ESL command.
 *
 * A failed probe yields a `PstnCheck` with a state, never an exception, because a
 * diagnostics page that 500s is a diagnostics page that hides the problem.
 */
@Injectable()
export class PstnFreeswitchHealthService {
  private readonly logger = new Logger(PstnFreeswitchHealthService.name);

  constructor(
    private readonly softphoneConfig: SoftphoneConfig,
    private readonly diagnostics: SoftphoneDiagnosticsService,
    private readonly bridge: SoftphoneBridgeService,
    private readonly devices: SoftphoneDevicesService,
  ) {}

  /** Shared switch checks, reported on each provider's diagnostics page. */
  async switchChecks(provider: PstnProvider): Promise<PstnCheck[]> {
    const checks: PstnCheck[] = [];

    if (!this.softphoneConfig.env.enabled) {
      checks.push({
        name: 'FreeSWITCH platform',
        state: 'not_configured',
        detail:
          'SOFTPHONE_ENABLED is not set on the API, so the shared FreeSWITCH platform is inert and no call can be placed.',
      });
      return checks;
    }

    checks.push({
      name: 'Browser SIP transport (WSS)',
      state: this.softphoneConfig.registrationReady ? 'ok' : 'configuration_invalid',
      detail: this.softphoneConfig.registrationReady
        ? 'A secure WSS URL is configured, so a browser can register.'
        : 'SOFTPHONE_WSS_URL is missing or is not a wss:// URL, so no browser can register.',
    });

    const state = await this.diagnostics.switchState().catch(() => null);
    if (!state) {
      checks.push({
        name: 'FreeSWITCH control plane',
        state: 'api_unreachable',
        detail:
          'The bridge has not reported the switch in the last five minutes, so call state cannot be observed or controlled.',
      });
      return checks;
    }

    checks.push({
      name: 'FreeSWITCH control plane',
      state: state.reachable ? 'ok' : 'api_unreachable',
      detail: state.reachable
        ? `Event Socket connected${state.version ? `, FreeSWITCH ${state.version}` : ''}.`
        : 'The bridge is running but its Event Socket is not connected; no call can complete.',
    });

    const gateway = gatewayFor(provider);
    const gatewayState = state.gateways[gateway] ?? null;
    checks.push({
      name: `${provider === 'VOIPMS' ? 'VoIP.ms' : 'Telnyx'} gateway (${gateway})`,
      state:
        gatewayState === null
          ? 'unknown'
          : /^(REGED|UP)/i.test(gatewayState)
            ? 'ok'
            : // NOREG is FreeSWITCH's "not registered". For an IP-authenticated
              // trunk that is normal, but both carriers served by this check are
              // credential trunks, so NOREG means the trunk is genuinely down and
              // the UI must say so rather than "unknown".
              /NOREG|FAILED|DOWN|UNREGED/i.test(gatewayState)
              ? 'gateway_unregistered'
              : 'unknown',
      detail:
        gatewayState === null
          ? `The switch did not report a state for ${gateway}. Inbound calls cannot ring and outbound calls cannot complete until it registers.`
          : /^(REGED|UP)/i.test(gatewayState)
            ? `${gateway} is ${gatewayState}.`
            : `${gateway} is ${gatewayState}. Calls on this carrier cannot complete.`,
    });

    checks.push({
      name: 'Registered browser endpoints',
      state: (state.registrations ?? 0) > 0 ? 'ok' : 'gateway_unregistered',
      // This number comes from the bridge's periodic report, so it lags a registration
      // by up to a minute. The sentence says which timestamp it reflects rather than
      // contradicting the "Registered" badge in the header.
      detail:
        (state.registrations ?? 0) > 0
          ? `${state.registrations} device(s) registered as of ${new Date(state.observedAt).toLocaleTimeString()}.`
          : `No device was registered as of ${new Date(state.observedAt).toLocaleTimeString()}. A registration made after that moment appears in the header immediately and here within a minute.`,
    });

    try {
      const backlog = await this.bridge.backlog();
      checks.push({
        name: 'Bridge command queue',
        state: backlog.failedRecently > 0 ? 'account_issue' : 'ok',
        detail:
          backlog.failedRecently > 0
            ? `${backlog.failedRecently} call-control command(s) failed in the last 15 minutes; a call may still be up on the switch.`
            : `${backlog.pending} command(s) pending, none failed recently.`,
      });
    } catch {
      checks.push({
        name: 'Bridge command queue',
        state: 'unknown',
        detail: 'The command queue could not be read.',
      });
    }

    return checks;
  }

  /** Registered browser endpoints for one user, for the portal header. */
  async registeredDevices(userId: string): Promise<{ total: number; registered: number }> {
    try {
      const devices = await this.devices.listDevices(userId);
      return {
        total: devices.length,
        registered: devices.filter((device) => device.linkState === 'registered').length,
      };
    } catch (error) {
      this.logger.warn(`Could not list devices: ${String(error)}`);
      return { total: 0, registered: 0 };
    }
  }

  gatewayName(provider: PstnProvider): string {
    return gatewayFor(provider);
  }
}

/** Re-exported so the provider modules share one definition of the wiring table. */
export { PSTN_WIRING };

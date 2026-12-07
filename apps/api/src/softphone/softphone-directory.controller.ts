import { Body, Controller, Header, HttpCode, Logger, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { isSoftphoneSipUsername } from './softphone-credentials';
import { SoftphoneDevicesService } from './softphone-devices.service';
import { SoftphoneDirectoryGuard } from './softphone-directory.guard';
import { SoftphoneConfig } from './softphone.config';

/**
 * The `mod_xml_curl` directory binding.
 *
 * FreeSWITCH POSTs here for every REGISTER. The endpoint is not JWT-authenticated
 * (FreeSWITCH is not a user); it is authenticated by `SoftphoneDirectoryGuard`.
 *
 * Every answer is a `<document type="freeswitch/xml">`. `switch_xml_locate` looks for a
 * `<section>` *child* of the returned root, so a bare `<section>` root is never read:
 * FreeSWITCH logs "Can't find user" and answers the REGISTER with 403.
 *
 * Every failure path returns FreeSWITCH's "not found" result with HTTP 200. That is not
 * laziness: FreeSWITCH then falls back to its static directory, which defines no users,
 * so it **refuses** the registration, the correct answer for an unknown, expired,
 * revoked or unentitled user. Returning a 5xx instead would make FreeSWITCH retry and
 * turn a clean refusal into a retry storm.
 */
@Controller('softphone/directory')
@UseGuards(SoftphoneDirectoryGuard)
export class SoftphoneDirectoryController {
  private readonly logger = new Logger(SoftphoneDirectoryController.name);

  constructor(
    private readonly devices: SoftphoneDevicesService,
    private readonly config: SoftphoneConfig,
  ) {}

  @Post()
  // mod_xml_curl accepts exactly 200 ("Received HTTP error 201 trying to fetch …"
  // otherwise) and then refuses the registration. Nest answers a POST with 201 by
  // default, so without this every REGISTER fails even though the lookup succeeded.
  @HttpCode(200)
  @Header('Content-Type', 'text/xml; charset=utf-8')
  @Throttle({ short: { limit: 300, ttl: 60_000 } })
  async lookup(@Body() body: Record<string, string | undefined>): Promise<string> {
    const username = body?.['user'] ?? '';
    const domain = body?.['domain'] ?? '';
    const action = body?.['action'] ?? '';

    try {
      if (action && action !== 'sip_auth') {
        // A dial-string lookup is not used: devices never dial each other, and
        // answering it would widen what a device credential can reach.
        return emptySection();
      }
      // Reject anything that is not one of our usernames before touching the database.
      // The shape check is also the first line of XML-injection defence: a username
      // containing `<`, `"` or `&` cannot pass it, so it never reaches the template.
      // Use the shared validator rather than a second copy of the pattern, so the two
      // cannot drift apart.
      if (!isSoftphoneSipUsername(username)) return emptySection();
      if (domain && domain !== this.config.env.sipDomain && domain !== this.config.env.sipRealm) {
        return emptySection();
      }

      const user = await this.devices.findDirectoryUser(username);
      if (!user) return emptySection();

      await this.devices.recordCredentialUse(username);
      return directoryXml(user);
    } catch (error) {
      this.logger.warn(
        `Directory lookup failed closed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return emptySection();
    }
  }
}

function emptySection(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml">
  <section name="result">
    <result status="not found"/>
  </section>
</document>`;
}

/**
 * The directory entry for one device.
 *
 * Deliberate omissions, each a security property:
 *   - no `user-context`: the credential cannot reach any dialplan context directly;
 *   - no `effective-caller-id` or `outbound_caller_id` the device could override;
 *   - no `vm-password`, `call-group` or `toll_allow`;
 *   - `$${default_password}` is absent, so vanilla FreeSWITCH's 1000-1019 accounts
 *     do not exist in this deployment at all.
 *
 * Inside a group, FreeSWITCH only finds users wrapped in `<users>` (see its shipped
 * `directory/default.xml`). A `<user>` placed directly in `<group>` is never found:
 * sofia logs "Can't find user" and answers the authenticated REGISTER with 403.
 */
function directoryXml(user: { username: string; a1Hash: string; domain: string }): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml">
<section name="directory">
  <domain name="${escapeXml(user.domain)}">
    <params>
      <param name="dial-string" value="{^^:sip_invite_domain=\${domain_name}:presence_id=\${dialed_user}@\${dialed_domain}}\${sofia_contact(\${domain_name}/\${dialed_user})}"/>
    </params>
    <groups>
      <group name="softphone">
        <users>
          <user id="${escapeXml(user.username)}">
            <params>
              <param name="a1-hash" value="${escapeXml(user.a1Hash)}"/>
            </params>
          </user>
        </users>
      </group>
    </groups>
  </domain>
</section>
</document>`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

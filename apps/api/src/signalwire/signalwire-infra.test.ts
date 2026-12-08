import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SIGNALWIRE_CONTEXT } from './signalwire-fs-xml';
import { SIGNALWIRE_ECHO_EXTENSION, SIGNALWIRE_FS_BASIC_USER } from './signalwire.config';

/**
 * The SignalWire host's configuration (infra/signalwire) against the API code it must
 * match, and against the BulkVS host it must never overlap. Every check here is a way the
 * first boot would otherwise fail silently: a context name typo makes every call 403, a
 * wrong xml_curl path makes every REGISTER fail, an undefined ACL name unloads mod_sofia.
 */

const ROOT = join(__dirname, '..', '..', '..', '..');
const SW = join(ROOT, 'infra', 'signalwire');
const CONF = join(SW, 'freeswitch', 'conf');
const read = (...parts: string[]) => readFileSync(join(...parts), 'utf8');

function files(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...files(full, ext));
    else if (entry.endsWith(ext)) out.push(full);
  }
  return out;
}

/** Tag balance after stripping comments, PIs and self-closing tags: enough to catch a broken file. */
function wellFormed(xml: string): boolean {
  const body = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<X-PRE-PROCESS[^>]*\/>/g, '');
  const stack: string[] = [];
  for (const match of body.matchAll(/<(\/?)([A-Za-z_][\w.-]*)([^>]*?)(\/?)>/g)) {
    const [, closing, name, , selfClosing] = match;
    if (selfClosing) continue;
    if (closing) {
      if (stack.pop() !== name) return false;
    } else stack.push(name!);
  }
  return stack.length === 0;
}

const range = (text: string, re: RegExp): [number, number] => {
  const m = re.exec(text);
  if (!m) throw new Error(`range not found: ${re}`);
  return [Number(m[1]), Number(m[2])];
};
const overlaps = (a: [number, number], b: [number, number]) => a[0] <= b[1] && b[0] <= a[1];
/** Configuration only: explanatory comments may name the BulkVS host to say why it differs. */
const stripComments = (text: string) =>
  text.replace(/<!--[\s\S]*?-->/g, '').replace(/(^|\s)#.*$/gm, '$1');

describe('SignalWire FreeSWITCH configuration', () => {
  const xmlFiles = files(CONF, '.xml');

  it('every XML file is well formed', () => {
    expect(xmlFiles.length).toBeGreaterThanOrEqual(14);
    for (const file of xmlFiles) expect(wellFormed(readFileSync(file, 'utf8')), file).toBe(true);
    expect(wellFormed(read(CONF, 'gateways', 'sw_gateway.xml.example'))).toBe(true);
  });

  it('the browser profile routes into the one context the API answers for', () => {
    const profile = read(CONF, 'sip_profiles', 'signalwire_browser.xml');
    expect(profile).toContain(`<param name="context" value="${SIGNALWIRE_CONTEXT}"/>`);
    expect(read(CONF, 'dialplan', 'signalwire_users.xml')).toContain(
      `<context name="${SIGNALWIRE_CONTEXT}">`,
    );
    expect(profile).toContain('<param name="wss-binding" value=":7443"/>');
    expect(profile).not.toMatch(/ws-binding"\s+value=":5066"|name="ws-binding"/);
  });

  it('xml_curl and json_cdr point at the SignalWire switch routes with the right Basic user', () => {
    const curl = read(CONF, 'autoload_configs', 'xml_curl.conf.xml');
    expect(curl).toContain('$${signalwire_api_url}/api/signalwire/fs/directory');
    expect(curl).toContain('$${signalwire_api_url}/api/signalwire/fs/dialplan');
    expect(
      curl
        .match(/gateway-credentials" value="([^:]+):/g)
        ?.every((m) => m.includes(`"${SIGNALWIRE_FS_BASIC_USER}:`)),
    ).toBe(true);
    expect(stripComments(curl)).not.toMatch(/softphone|bulkvs/i);
    const cdr = read(CONF, 'autoload_configs', 'json_cdr.conf.xml');
    expect(cdr).toContain('$${signalwire_api_url}/api/signalwire/fs/cdr');
    expect(cdr).toContain(`value="${SIGNALWIRE_FS_BASIC_USER}:$\${fs_shared_secret}"`);
    expect(cdr).toContain('<param name="log-b-leg" value="true"/>');
    // The routes really exist on the controller.
    const controller = read(
      ROOT,
      'apps',
      'api',
      'src',
      'signalwire',
      'signalwire-switch.controller.ts',
    );
    expect(controller).toContain("@Controller('signalwire/fs')");
    for (const route of [
      "@Post('directory')",
      "@Post('dialplan')",
      "@Post('cdr')",
      "@Get('commands')",
      "@Post('heartbeat')",
    ]) {
      expect(controller).toContain(route);
    }
  });

  it('the static dialplan never bridges anywhere', () => {
    for (const file of files(join(CONF, 'dialplan'), '.xml')) {
      const xml = readFileSync(file, 'utf8');
      expect(xml).not.toMatch(/application="bridge"/);
      expect(xml).not.toMatch(/sofia\/gateway/);
    }
    // Not even the echo extension: it is served by the API after the intent check.
    expect(read(CONF, 'dialplan', 'signalwire_users.xml')).not.toContain(SIGNALWIRE_ECHO_EXTENSION);
  });

  it('every ACL a profile or the event socket names is defined', () => {
    const acl = read(CONF, 'autoload_configs', 'acl.conf.xml');
    const defined = new Set([...acl.matchAll(/<list name="([^"]+)"/g)].map((m) => m[1]));
    const used = xmlFiles.flatMap((file) =>
      [
        ...readFileSync(file, 'utf8').matchAll(
          /name="apply-(?:candidate|inbound)-acl" value="([^"]+)"/g,
        ),
      ].map((m) => m[1]),
    );
    expect(used.length).toBeGreaterThanOrEqual(2);
    for (const name of used) expect(defined.has(name), name).toBe(true);
    expect(read(CONF, 'autoload_configs', 'event_socket.conf.xml')).toContain(
      '<param name="listen-ip" value="127.0.0.1"/>',
    );
  });

  it('the build and runtime module lists agree, and include mod_json_cdr', () => {
    const built = read(SW, 'freeswitch', 'modules.build.conf')
      .split('\n')
      .map((l) => l.replace(/^.*\//, '').trim())
      .filter(Boolean)
      .sort();
    const loaded = [
      ...read(CONF, 'autoload_configs', 'modules.conf.xml').matchAll(/load module="([^"]+)"/g),
    ]
      .map((m) => m[1])
      .sort();
    expect(built).toEqual(loaded);
    expect(loaded).toContain('mod_json_cdr');
    expect(loaded).toContain('mod_xml_curl');
  });

  it('profiles and gateways are SignalWire-named; vars never define a generated name', () => {
    for (const file of files(join(CONF, 'sip_profiles'), '.xml')) {
      expect(readFileSync(file, 'utf8')).toMatch(/<profile name="signalwire_[a-z_]+">/);
    }
    expect(read(CONF, 'gateways', 'sw_gateway.xml.example')).toMatch(
      /<gateway name="sw_[a-z0-9_]{1,40}">/,
    );
    expect(read(CONF, 'gateways', '.gitignore')).toMatch(/^\*\.xml$/m);
    const vars = read(CONF, 'vars.xml');
    for (const generated of [
      'public_ip',
      'esl_password',
      'fs_shared_secret',
      'signalwire_api_url',
      'signalwire_domain',
    ]) {
      expect(vars).not.toMatch(new RegExp(`data="${generated}=`));
      expect(read(SW, 'freeswitch', 'scripts', 'entrypoint.sh')).toContain(`data="${generated}=`);
    }
  });
});

describe('the SignalWire host cannot be confused with the BulkVS host', () => {
  it('uses different RTP and TURN relay windows, and the same window everywhere', () => {
    const swRtp = range(read(CONF, 'vars.xml'), /rtp_start_port=(\d+)"[\s\S]*?rtp_end_port=(\d+)"/);
    const bulkRtp = range(
      read(ROOT, 'infra', 'freeswitch', 'conf', 'vars.xml'),
      /rtp_start_port=(\d+)"[\s\S]*?rtp_end_port=(\d+)"/,
    );
    expect(overlaps(swRtp, bulkRtp)).toBe(false);
    expect(read(SW, 'firewall', 'nftables.conf')).toContain(
      `udp dport ${swRtp[0]}-${swRtp[1]} accept`,
    );
    expect(read(SW, 'terraform', 'main.tf')).toContain(`port        = "${swRtp[0]}-${swRtp[1]}"`);
    expect(read(SW, 'freeswitch', 'Dockerfile')).toContain(`${swRtp[0]}-${swRtp[1]}/udp`);

    const swRelay = range(
      read(SW, 'coturn', 'turnserver.conf.template'),
      /min-port=(\d+)\s+max-port=(\d+)/,
    );
    const bulkRelay = range(
      read(ROOT, 'infra', 'coturn', 'turnserver.conf'),
      /min-port=(\d+)\s+max-port=(\d+)/,
    );
    expect(overlaps(swRelay, bulkRelay)).toBe(false);
    expect(read(SW, 'firewall', 'nftables.conf')).toContain(
      `udp dport ${swRelay[0]}-${swRelay[1]} accept`,
    );
  });

  it('opens no carrier SIP port and no Event Socket port', () => {
    const nft = read(SW, 'firewall', 'nftables.conf').replace(/#.*$/gm, '');
    expect(nft).not.toMatch(/dport (5060|5061|5090|5092|8021)\b/);
    expect(nft).toContain('table inet signalwire');
    const tf = read(SW, 'terraform', 'main.tf').replace(/#.*$/gm, '');
    expect(tf).not.toMatch(/port\s*=\s*"(5060|5061|5090|5092|8021)"/);
  });

  it('admits only SignalWire addresses to the gateway TLS contact port (5093)', () => {
    const vars = read(CONF, 'vars.xml');
    const tlsPort = /carrier_tls_port=(\d+)"/.exec(vars)?.[1];
    expect(tlsPort).toBe('5093');
    const nft = read(SW, 'firewall', 'nftables.conf').replace(/#.*$/gm, '');
    const rules = nft.split('\n').filter((line) => line.includes(`dport ${tlsPort}`));
    expect(rules).toEqual([`    tcp dport ${tlsPort} ip saddr @signalwire_sip4 counter accept`]);
    expect(nft).toMatch(/set signalwire_sip4 \{\s*type ipv4_addr\s*\}/);
    // The refresher fills that set from SignalWire's documented names and nothing else.
    const refresh = read(SW, 'firewall', 'refresh-signalwire-sip.sh');
    expect(refresh).toContain('sip.signalwire.com relay.signalwire.com firewall.signalwire.com');
    expect(refresh).toContain('flush set inet signalwire signalwire_sip4');
    expect(refresh).toMatch(/\*\.signalwire\.com\) NAMES=/);
    expect(read(SW, 'firewall', 'signalwire-sip-allow.timer')).toContain('OnUnitActiveSec=15min');
    expect(read(SW, 'firewall', 'nftables.service.d', 'signalwire-sip.conf')).toContain(
      'ExecReload=-/opt/pstn-signalwire/firewall/refresh-signalwire-sip.sh',
    );
    // Cloud layer: IPv4 only (the host set is IPv4); the host decides who.
    const tf = read(SW, 'terraform', 'main.tf');
    expect(tf).toMatch(
      new RegExp(`port\\s*=\\s*"${tlsPort}"\\s*\\n\\s*source_ips\\s*=\\s*\\["0\\.0\\.0\\.0/0"\\]`),
    );
    // The gateway advertises that port under our certificate's name, once.
    const gw = read(CONF, 'gateways', 'sw_gateway.xml.example');
    expect(gw).toContain('<param name="contact-host" value="$${signalwire_domain}"/>');
    expect(gw).not.toContain('name="contact-params"');
  });

  it('host scripts read only SIGNALWIRE_* variables and never name a BulkVS gateway', () => {
    const scripts = [
      read(SW, 'freeswitch', 'scripts', 'entrypoint.sh'),
      read(SW, 'agent', 'signalwire_agent.py'),
      read(SW, 'compose', 'docker-compose.yml'),
      read(SW, 'coturn', 'render.sh'),
    ];
    for (const source of scripts) {
      const names = [
        ...source.matchAll(/\b(TWILIO|BULKVS|SOFTPHONE|FREESWITCH|COTURN|CARRIER)_[A-Z0-9_]+/g),
      ].map((m) => m[0]);
      expect(names).toEqual([]);
    }
    for (const file of files(CONF, '.xml'))
      expect(readFileSync(file, 'utf8')).not.toMatch(
        /gateway name="bulkvs"|sofia\/gateway\/bulkvs/,
      );
  });

  it('the host agent speaks the same contract as the API', () => {
    const agent = read(SW, 'agent', 'signalwire_agent.py');
    expect(agent).toContain(`BASIC_USER = "${SIGNALWIRE_FS_BASIC_USER}"`);
    expect(agent).toContain('/api/signalwire/fs');
    expect(agent).toContain('BROWSER_PROFILE = "signalwire_browser"');
    // The two command kinds the API enqueues, and nothing else.
    const kinds = [...agent.matchAll(/if kind == "([a-z_]+)":/g)].map((m) => m[1]).sort();
    expect(kinds).toEqual(['flush_registration', 'hangup']);
    const api =
      read(ROOT, 'apps', 'api', 'src', 'signalwire', 'signalwire-calls.service.ts') +
      read(ROOT, 'apps', 'api', 'src', 'signalwire', 'signalwire-devices.service.ts');
    const enqueued = [...api.matchAll(/kind: '([a-z_]+)',/g)].map((m) => m[1]);
    for (const kind of enqueued) expect(kinds).toContain(kind);
  });

  it('the BulkVS tree is not referenced by the SignalWire tree', () => {
    for (const file of [
      ...files(SW, '.yml'),
      ...files(SW, '.sh'),
      ...files(SW, '.tf'),
      ...files(SW, '.xml'),
    ]) {
      expect(stripComments(readFileSync(file, 'utf8'))).not.toMatch(
        /infra\/freeswitch|infra\/hetzner|hetzner_key|2\.31\.210\.157|softphone-internal/,
      );
    }
    expect(existsSync(join(SW, 'freeswitch', 'conf', 'vars_generated.xml'))).toBe(false);
  });
});

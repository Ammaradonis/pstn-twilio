import { randomUUID } from 'node:crypto';

import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaService } from '../prisma/prisma.service';
import { REDIS_CLIENT, RedisService } from '../redis/redis.service';
import { SignalwireAppModule } from '../signalwire-app.module';

import { SIGNALWIRE_FS_BASIC_USER, SignalwireConfig } from './signalwire.config';
import {
  FakePrisma,
  FakeRedis,
  signalwireTestConfig,
  signalwireTestEnv,
  TEST_SECRET,
} from './testing/signalwire-test-kit';

const env = signalwireTestEnv();
const DEST = '+13125550123';
const basic = (secret = TEST_SECRET) =>
  `Basic ${Buffer.from(`${SIGNALWIRE_FS_BASIC_USER}:${secret}`).toString('base64')}`;

describe('SignalWire API over HTTP (real module, fake database)', () => {
  let app: INestApplication;
  let prisma: FakePrisma;
  const jwt = new JwtService({ secret: env.JWT_SECRET });
  const owner = { id: randomUUID(), email: 'owner@example.test', role: 'OWNER', disabledAt: null };
  const operator = {
    id: randomUUID(),
    email: 'operator@example.test',
    role: 'OPERATOR',
    disabledAt: null,
  };
  const outsider = {
    id: randomUUID(),
    email: 'outsider@example.test',
    role: 'OPERATOR',
    disabledAt: null,
  };
  const token = (user: { id: string }) => `Bearer ${jwt.sign({ sub: user.id })}`;

  beforeAll(async () => {
    prisma = new FakePrisma();
    prisma.table('user').push(owner, operator, outsider);
    prisma
      .table('signalwireAccess')
      .push({ userId: operator.id, enabled: true, createdAt: new Date(), updatedAt: new Date() });
    const redis = new FakeRedis();
    const moduleRef = await Test.createTestingModule({ imports: [SignalwireAppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(REDIS_CLIENT)
      .useValue(redis.client)
      .overrideProvider(RedisService)
      .useValue(redis)
      .overrideProvider(SignalwireConfig)
      .useValue(signalwireTestConfig(env))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('serves an unauthenticated health check that reveals no configuration', async () => {
    const res = await request(app.getHttpServer()).get('/api/signalwire/health').expect(200);
    expect(res.body).toEqual({
      status: 'ok',
      provider: 'SIGNALWIRE',
      enabled: true,
      database: 'ok',
    });
  });

  it('requires a session and a SignalWire grant', async () => {
    await request(app.getHttpServer()).get('/api/signalwire/bootstrap').expect(401);
    await request(app.getHttpServer())
      .get('/api/signalwire/bootstrap')
      .set('Authorization', 'Bearer not-a-jwt')
      .expect(401);
    const forged = new JwtService({ secret: 'some-other-secret-0000000000000000' }).sign({
      sub: owner.id,
    });
    await request(app.getHttpServer())
      .get('/api/signalwire/bootstrap')
      .set('Authorization', `Bearer ${forged}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/signalwire/bootstrap')
      .set('Authorization', token(outsider))
      .expect(403);
    const res = await request(app.getHttpServer())
      .get('/api/signalwire/bootstrap')
      .set('Authorization', token(operator))
      .expect(200);
    expect(res.body.provider).toBe('SIGNALWIRE');
    expect(res.body.readiness.canCallPstn).toBe(false);
    expect(res.body.readiness.blockers.join(' ')).toMatch(/caller ID/);
  });

  it('keeps owner routes owner-only', async () => {
    await request(app.getHttpServer())
      .get('/api/signalwire/admin/caller-ids')
      .set('Authorization', token(operator))
      .expect(403);
    await request(app.getHttpServer())
      .get('/api/signalwire/admin/caller-ids')
      .set('Authorization', token(owner))
      .expect(200);
  });

  it('refuses switch requests without the shared Basic secret', async () => {
    const server = app.getHttpServer();
    await request(server)
      .post('/api/signalwire/fs/directory')
      .type('form')
      .send({ user: 'sw_AAAAAAAAAAAAAAAAAAAA' })
      .expect(401);
    await request(server)
      .post('/api/signalwire/fs/directory')
      .set('Authorization', basic('wrong-secret-wrong-secret-wrong-secret-00'))
      .type('form')
      .send({ user: 'sw_AAAAAAAAAAAAAAAAAAAA' })
      .expect(401);
    await request(server)
      .post('/api/signalwire/fs/dialplan')
      .set('Authorization', token(owner))
      .type('form')
      .send({ section: 'dialplan' })
      .expect(401);
  });

  it('answers an unknown directory user with HTTP 200 "not found"', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/signalwire/fs/directory')
      .set('Authorization', basic())
      .type('form')
      .send({
        section: 'directory',
        action: 'sip_auth',
        user: 'sw_AAAAAAAAAAAAAAAAAAAA',
        domain: 'sip-signalwire.example.test',
      })
      .expect(200);
    expect(res.headers['content-type']).toMatch(/text\/xml/);
    expect(res.text).toContain('status="not found"');
  });

  it('refuses to turn recording or voicemail on, and serves no recording audio', async () => {
    const server = app.getHttpServer();
    await request(server)
      .patch('/api/signalwire/settings')
      .set('Authorization', token(operator))
      .send({ recordingEnabled: true })
      .expect(409);
    await request(server)
      .patch('/api/signalwire/settings')
      .set('Authorization', token(operator))
      .send({ voicemailEnabled: true })
      .expect(409);
    await request(server)
      .get(`/api/signalwire/recordings/${randomUUID()}/media`)
      .set('Authorization', token(operator))
      .expect(404);
  });

  it('rejects unknown body fields', async () => {
    await request(app.getHttpServer())
      .post('/api/signalwire/dial-check')
      .set('Authorization', token(operator))
      .send({ destination: '911', callerId: '+12025550147' })
      .expect(400);
    const res = await request(app.getHttpServer())
      .post('/api/signalwire/dial-check')
      .set('Authorization', token(operator))
      .send({ destination: '911' })
      .expect(200);
    expect(res.body).toMatchObject({ allowed: false, reason: 'emergency_blocked' });
  });

  it('runs a call end to end: enroll → credential → REGISTER lookup → prepare → INVITE lookup → CDR', async () => {
    const server = app.getHttpServer();
    const auth = token(operator);
    prisma.table('signalwireCallerId').push({
      id: randomUUID(),
      provider: 'SIGNALWIRE',
      userId: operator.id,
      e164: '+12025550147',
      label: 'Main',
      kind: 'VERIFIED',
      providerResourceId: randomUUID(),
      gatewayName: 'sw_verified_main',
      verifiedAt: new Date(),
      active: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const deviceId = randomUUID();
    await request(server)
      .post('/api/signalwire/devices')
      .set('Authorization', auth)
      .send({ id: deviceId, name: 'Chrome' })
      .expect(200);
    const config = await request(server)
      .get('/api/signalwire/device/config')
      .set('Authorization', auth)
      .expect(200);
    expect(config.body.wssUrl).toBe(env.SIGNALWIRE_WSS_URL);
    expect(config.body.iceServers.some((s: { credential?: string }) => s.credential)).toBe(true);
    expect(JSON.stringify(config.body)).not.toContain(env.SIGNALWIRE_TURN_SECRET);

    const cred = await request(server)
      .post('/api/signalwire/device/credentials')
      .set('Authorization', auth)
      .send({ deviceId })
      .expect(200);
    expect(cred.body.username).toMatch(/^sw_/);

    const directory = await request(server)
      .post('/api/signalwire/fs/directory')
      .set('Authorization', basic())
      .type('form')
      .send({
        section: 'directory',
        action: 'sip_auth',
        user: cred.body.username,
        domain: 'sip-signalwire.example.test',
      })
      .expect(200);
    expect(directory.text).toContain('name="a1-hash"');
    expect(directory.text).not.toContain(cred.body.password);

    const intent = await request(server)
      .post('/api/signalwire/calls/prepare')
      .set('Authorization', auth)
      .send({ deviceId, destination: '312-555-0123' })
      .expect(200);
    expect(intent.body.sipTarget).toBe(`sip:${DEST}@sip-signalwire.example.test`);

    const fsCallUuid = randomUUID();
    const invite = {
      section: 'dialplan',
      'Hunt-Context': 'signalwire_users',
      'Hunt-Destination-Number': DEST,
      'Unique-ID': fsCallUuid,
      variable_sip_auth_username: cred.body.username,
      'variable_sip_h_X-SW-Intent': intent.body.intentId,
    };
    const dialplan = await request(server)
      .post('/api/signalwire/fs/dialplan')
      .set('Authorization', basic())
      .type('form')
      .send(invite)
      .expect(200);
    expect(dialplan.text).toContain('sofia/gateway/sw_verified_main/+13125550123');

    const replay = await request(server)
      .post('/api/signalwire/fs/dialplan')
      .set('Authorization', basic())
      .type('form')
      .send({ ...invite, 'Unique-ID': randomUUID() })
      .expect(200);
    expect(replay.text).toContain('status="not found"');

    const wrongContext = await request(server)
      .post('/api/signalwire/fs/dialplan')
      .set('Authorization', basic())
      .type('form')
      .send({ ...invite, 'Hunt-Context': 'public' })
      .expect(200);
    expect(wrongContext.text).toContain('status="not found"');

    const call = (
      await request(server)
        .get(`/api/signalwire/calls/by-intent/${intent.body.intentId}`)
        .set('Authorization', auth)
        .expect(200)
    ).body.call;
    expect(call.status).toBe('INITIATED');

    const cdr = {
      variables: {
        uuid: fsCallUuid,
        direction: 'inbound',
        signalwire_call_id: call.id,
        start_epoch: '1765195200',
        answer_epoch: '1765195205',
        end_epoch: '1765195265',
        duration: '65',
        billsec: '60',
        hangup_cause: 'NORMAL_CLEARING',
        read_codec: 'opus',
      },
    };
    const first = await request(server)
      .post('/api/signalwire/fs/cdr')
      .set('Authorization', basic())
      .send(cdr)
      .expect(200);
    expect(first.body).toEqual({ ok: true, duplicate: false, applied: true });
    const again = await request(server)
      .post('/api/signalwire/fs/cdr')
      .set('Authorization', basic())
      .type('form')
      .send({ cdr: JSON.stringify(cdr) })
      .expect(200);
    expect(again.body.duplicate).toBe(true);

    const history = await request(server)
      .get('/api/signalwire/calls')
      .set('Authorization', auth)
      .expect(200);
    expect(history.body.items[0]).toMatchObject({
      status: 'COMPLETED',
      billableSeconds: 60,
      provider: 'SIGNALWIRE',
    });

    // Another user cannot read it.
    await request(server)
      .get(`/api/signalwire/calls/${call.id}`)
      .set('Authorization', token(owner))
      .expect(404);
  });

  it('lets the host agent claim each switch command once', async () => {
    const server = app.getHttpServer();
    prisma.table('signalwireFsCommand').push({
      id: randomUUID(),
      kind: 'hangup',
      payload: { uuid: randomUUID() },
      fsCallUuid: null,
      status: 'PENDING',
      attempts: 0,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    });
    const first = await request(server)
      .get('/api/signalwire/fs/commands')
      .set('Authorization', basic())
      .expect(200);
    const second = await request(server)
      .get('/api/signalwire/fs/commands')
      .set('Authorization', basic())
      .expect(200);
    expect(first.body.commands.length).toBeGreaterThanOrEqual(1);
    expect(second.body.commands).toHaveLength(0);
    await request(server)
      .post(`/api/signalwire/fs/commands/${first.body.commands[0].id}/result`)
      .set('Authorization', basic())
      .send({ ok: true })
      .expect(200);
  });
});

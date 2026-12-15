import { createHash, randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcrypt';
import { DatabaseModule } from '../database/database.module';
import { PrismaService } from '../database/prisma.service';
import { AuthModule } from './auth.module';
import { AuthService } from './auth.service';

// Opt in with a disposable PostgreSQL database with the current schema.
const databaseUrl = process.env.AUTH_SESSION_TEST_DATABASE_URL;
const describeIntegration = databaseUrl ? describe : describe.skip;

const secret = 'auth-session-test-secret';
const currentPassword = 'old-password';
const newPassword = 'new-password-123';
const path = '/api/v1/auth';
const hashToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

describeIntegration('Self-service password change (PostgreSQL)', () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let auth: AuthService;
  let jwt: JwtService;
  let passwordHash: string;
  let account: Awaited<ReturnType<typeof createAccount>>;

  async function createAccount() {
    const key = randomUUID();
    return prisma.user.create({
      data: {
        username: key,
        email: `${key}@example.test`,
        firstName: 'Auth',
        lastName: 'Test',
        passwordHash,
        role: { create: { name: key } },
      },
    });
  }

  beforeAll(async () => {
    if (
      !databaseUrl ||
      new URL(databaseUrl).pathname !== '/auth_session_test'
    ) {
      throw new Error('Use a disposable database named auth_session_test.');
    }

    prisma = new PrismaService({ datasourceUrl: databaseUrl });
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        DatabaseModule,
        AuthModule,
      ],
    })
      .overrideProvider(ConfigService)
      .useValue(new ConfigService({ JWT_ACCESS_SECRET: secret }))
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();
    auth = module.get(AuthService);
    jwt = module.get(JwtService);
    app = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        forbidNonWhitelisted: true,
        transform: true,
        whitelist: true,
      }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    passwordHash = await bcrypt.hash(currentPassword, 4);
  });

  beforeEach(async () => {
    account = await createAccount();
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app?.close();
  });

  function patch(
    accessToken?: string,
    payload: Record<string, unknown> = { currentPassword, newPassword },
  ) {
    return app.inject({
      method: 'PATCH',
      url: `${path}/me/password`,
      headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
      payload,
    });
  }

  function me(accessToken: string) {
    return app.inject({
      method: 'GET',
      url: `${path}/me`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
  }

  function legacyToken(user = account) {
    return jwt.signAsync(
      { sub: user.id, username: user.username },
      { secret, expiresIn: '5m' },
    );
  }

  it('requires authentication and rejects invalid input before changing credentials', async () => {
    expect((await patch()).statusCode).toBe(401);
    const token = await legacyToken();
    for (const payload of [
      { currentPassword, newPassword: 'too-short' },
      { currentPassword, newPassword: '\u00e9'.repeat(37) },
      { currentPassword: 'a'.repeat(73), newPassword },
      { currentPassword, newPassword, userId: randomUUID() },
    ]) {
      expect((await patch(token, payload)).statusCode).toBe(400);
    }

    const saved = await prisma.user.findUniqueOrThrow({
      where: { id: account.id },
    });
    expect(saved.passwordHash).toBe(passwordHash);
    expect(saved.sessionVersion).toBe(0);
  });

  it('returns 400 for a wrong password without invalidating the session, then rate-limits per account', async () => {
    const token = await legacyToken();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await patch(token, {
        currentPassword: 'wrong-password',
        newPassword,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        message: 'La contrasena actual es incorrecta',
      });
    }
    expect((await me(token)).statusCode).toBe(200);
    expect((await patch(token)).statusCode).toBe(429);
    const other = await createAccount();
    expect((await patch(await legacyToken(other))).statusCode).toBe(204);
  });

  it('returns an empty 204, revokes all old sessions, and leaves an unchanged user signed in', async () => {
    const { username, id } = account;
    const old = await auth.login({ username, password: currentPassword });
    const second = await auth.login({ username, password: currentPassword });
    const legacy = await legacyToken();
    const other = await createAccount();
    const otherLegacy = await legacyToken(other);
    const otherSession = await auth.login({
      username: other.username,
      password: currentPassword,
    });
    expect((await me(legacy)).statusCode).toBe(200);

    const response = await patch(old.accessToken);
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect((await me(old.accessToken)).statusCode).toBe(401);
    expect((await me(second.accessToken)).statusCode).toBe(401);
    expect((await me(legacy)).statusCode).toBe(401);
    await expect(auth.refresh(old.refreshToken)).rejects.toMatchObject({
      status: 401,
    });
    await expect(auth.refresh(second.refreshToken)).rejects.toMatchObject({
      status: 401,
    });
    expect((await me(otherLegacy)).statusCode).toBe(200);
    await expect(
      auth.refresh(otherSession.refreshToken),
    ).resolves.toHaveProperty('accessToken');

    await expect(
      auth.login({ username, password: currentPassword }),
    ).rejects.toMatchObject({ status: 401 });
    const fresh = await auth.login({ username, password: newPassword });
    expect((await me(fresh.accessToken)).statusCode).toBe(200);
    const rotated = await auth.refresh(fresh.refreshToken);
    expect((await me(rotated.accessToken)).statusCode).toBe(200);
    await expect(auth.refresh(fresh.refreshToken)).rejects.toMatchObject({
      status: 401,
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: id, action: 'auth.password.change' },
    });
    expect(audit).toMatchObject({
      actorUserId: id,
      entityName: 'User',
      metadata: { revokedRefreshTokens: 2 },
    });
  });

  it('rolls back the password, version, and revocations if the audit write fails', async () => {
    const { id, username } = account;
    const old = await auth.login({ username, password: currentPassword });
    const transaction = prisma.$transaction.bind(prisma);
    jest.spyOn(prisma, '$transaction').mockImplementationOnce((run, options) =>
      transaction((tx) => {
        jest
          .spyOn(tx.auditLog, 'create')
          .mockRejectedValueOnce(new Error('audit unavailable'));
        return run(tx);
      }, options),
    );

    await expect(
      auth.changePassword(id, { currentPassword, newPassword }),
    ).rejects.toThrow('audit unavailable');
    expect(await prisma.user.findUnique({ where: { id } })).toMatchObject({
      passwordHash,
      sessionVersion: 0,
    });
    expect((await me(old.accessToken)).statusCode).toBe(200);
    await expect(auth.refresh(old.refreshToken)).resolves.toHaveProperty(
      'accessToken',
    );
  });

  it.each(['login', 'refresh'] as const)(
    'rejects %s when a password change commits after its initial credential read',
    async (operation) => {
      const { id, username } = account;
      const old = await auth.login({ username, password: currentPassword });
      const entered = signal();
      const resume = signal();
      const transaction = prisma.$transaction.bind(prisma);
      jest
        .spyOn(prisma, '$transaction')
        .mockImplementationOnce(async (run, options) => {
          entered.resolve();
          await resume.promise;
          return transaction(run, options);
        });

      const issuing =
        operation === 'login'
          ? auth.login({ username, password: currentPassword })
          : auth.refresh(old.refreshToken);
      const rejected = expect(issuing).rejects.toMatchObject({ status: 401 });

      try {
        await entered.promise;
        expect((await patch(old.accessToken)).statusCode).toBe(204);
      } finally {
        resume.resolve();
        await rejected;
      }
      expect(await prisma.refreshToken.count({ where: { userId: id } })).toBe(
        1,
      );
    },
  );

  it('locks the account during issuance and revokes the replacement refresh token if issuance wins', async () => {
    const { id, username } = account;
    const old = await auth.login({ username, password: currentPassword });
    const signing = signal();
    const resume = signal();
    const sign = jwt.signAsync.bind(jwt);
    jest
      .spyOn(jwt, 'signAsync')
      .mockImplementationOnce(async (payload, opts) => {
        signing.resolve();
        await resume.promise;
        return sign(payload, opts);
      });

    const issuing = auth.refresh(old.refreshToken);
    let changing: ReturnType<typeof patch> | undefined;
    try {
      await signing.promise;
      await expect(
        prisma.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${id}::uuid FOR NO KEY UPDATE NOWAIT`,
      ).rejects.toMatchObject({ meta: { code: '55P03' } });

      const started = signal();
      const transaction = prisma.$transaction.bind(prisma);
      jest
        .spyOn(prisma, '$transaction')
        .mockImplementationOnce((run, options) =>
          transaction((tx) => {
            started.resolve();
            return run(tx);
          }, options),
        );
      changing = patch(old.accessToken);
      await started.promise;
    } finally {
      resume.resolve();
    }
    const refreshed = await issuing;
    expect((await changing)?.statusCode).toBe(204);
    expect((await me(refreshed.accessToken)).statusCode).toBe(401);
    const replacement = await prisma.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashToken(refreshed.refreshToken) },
    });
    expect(replacement.revokedAt).toBeInstanceOf(Date);
  });
});

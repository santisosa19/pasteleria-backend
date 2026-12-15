import { ExecutionContext, ValidationPipe } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import type { RequestWithUser } from '../../common/types/request-with-user';
import { PrismaService } from '../database/prisma.service';
import { RolesController } from './roles.controller';
import { RolesService } from './roles.service';

describe('PATCH /roles/:id/permissions', () => {
  const permissionId = '65c59633-22cc-46ba-9370-5a713e63434e';
  const operator = {
    id: 'operator-role',
    name: 'operator',
    permissions: [{ permissionId }],
    _count: { users: 1 },
  };
  const tx = {
    auditLog: { create: jest.fn() },
    role: { findUniqueOrThrow: jest.fn() },
    rolePermission: { deleteMany: jest.fn(), createMany: jest.fn() },
  };
  const prisma = {
    role: { findUnique: jest.fn() },
    permission: { count: jest.fn() },
    $transaction: jest.fn((run: (client: typeof tx) => unknown) => run(tx)),
  };
  let app: NestFastifyApplication;
  let actorPermissions: string[];

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [RolesController],
      providers: [RolesService, { provide: PrismaService, useValue: prisma }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const request = context.switchToHttp().getRequest<RequestWithUser>();
          request.user = {
            id: 'actor',
            email: 'actor@example.com',
            firstName: 'Test',
            lastName: 'User',
            username: 'actor',
            role: { id: 'admin-role', name: 'admin' },
            permissions: actorPermissions,
          };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    app.useGlobalPipes(
      new ValidationPipe({
        forbidNonWhitelisted: true,
        transform: true,
        whitelist: true,
      }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    actorPermissions = ['roles:permissions:update'];
    prisma.role.findUnique.mockImplementation(
      ({ where: { id } }: { where: { id: string } }) =>
        id === 'admin-role' ? { ...operator, id, name: 'admin' } : operator,
    );
  });

  function patch(id: string, payload: { permissionIds?: string[] }) {
    return app.inject({
      method: 'PATCH',
      url: `/roles/${id}/permissions`,
      payload,
    });
  }

  it('rejects callers who can read and rename roles but cannot edit permissions', async () => {
    actorPermissions = ['roles:read', 'permissions:read', 'roles:update'];
    const response = await patch(operator.id, { permissionIds: [] });

    expect(response.statusCode).toBe(403);
    expect(prisma.role.findUnique).not.toHaveBeenCalled();
  });

  it('rejects editing admin even when the caller has the write permission', async () => {
    const response = await patch('admin-role', { permissionIds: [] });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      message: 'No se pueden modificar los permisos del rol admin',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([{ permissionIds: [] }, { name: 'owner' }])(
    'rejects an admin edit through the generic role PATCH with %j',
    async (payload) => {
      actorPermissions = ['roles:update'];
      const response = await app.inject({
        method: 'PATCH',
        url: '/roles/admin-role',
        payload,
      });

      expect(response.statusCode).toBe(400);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it('accepts a valid replacement for a custom role', async () => {
    const nextPermissionId = '6f24e6f7-e455-4bc5-b53d-cc1e365ca4c4';
    const saved = {
      ...operator,
      permissions: [{ permissionId: nextPermissionId }],
    };
    prisma.permission.count.mockResolvedValue(1);
    tx.role.findUniqueOrThrow.mockResolvedValue(saved);

    const response = await patch(operator.id, {
      permissionIds: [nextPermissionId],
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(saved);
    expect(tx.rolePermission.deleteMany).toHaveBeenCalledWith({
      where: { roleId: operator.id },
    });
    expect(tx.rolePermission.createMany).toHaveBeenCalledWith({
      data: [{ roleId: operator.id, permissionId: nextPermissionId }],
      skipDuplicates: true,
    });
  });

  it('accepts [] to clear a custom role, but rejects an omitted list', async () => {
    tx.role.findUniqueOrThrow.mockResolvedValue({
      ...operator,
      permissions: [],
    });

    expect((await patch(operator.id, {})).statusCode).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const response = await patch(operator.id, { permissionIds: [] });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ permissions: [] });
    expect(tx.rolePermission.deleteMany).toHaveBeenCalledWith({
      where: { roleId: operator.id },
    });
    expect(tx.rolePermission.createMany).not.toHaveBeenCalled();
  });
});

import { randomBytes, createHash } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import bcrypt from 'bcrypt';
import { PrismaService } from '../database/prisma.service';
import { AuthenticatedUser } from '../../common/types/authenticated-user';
import { ChangePasswordDto } from './dto/change-password.dto';
import { LoginDto } from './dto/login.dto';

const userInclude = {
  role: {
    include: {
      permissions: {
        include: {
          permission: true,
        },
      },
    },
  },
} as const;

type JwtDuration = `${number}${'s' | 'm' | 'h' | 'd'}`;
const credentialSelect = {
  id: true,
  isActive: true,
  passwordHash: true,
  sessionVersion: true,
} as const;
const readCommitted = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
};
const invalidCredentials = 'Credenciales invalidas';
const invalidRefreshToken = 'Token de actualizacion invalido';
const wrongCurrentPassword = 'La contrasena actual es incorrecta';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
  ) {}

  async login(dto: LoginDto) {
    const credentials = await this.prisma.user.findUnique({
      select: credentialSelect,
      where: { username: dto.username },
    });

    if (
      !credentials?.isActive ||
      !(await bcrypt.compare(dto.password, credentials.passwordHash))
    ) {
      throw new UnauthorizedException(invalidCredentials);
    }

    return this.prisma.$transaction(async (tx) => {
      await this.lockUserForIssuance(tx, credentials.id);
      const user = await tx.user.findUnique({
        include: userInclude,
        where: {
          id: credentials.id,
          isActive: true,
          passwordHash: credentials.passwordHash,
          sessionVersion: credentials.sessionVersion,
        },
      });

      if (!user) {
        throw new UnauthorizedException(invalidCredentials);
      }

      const tokens = await this.issueTokens(tx, user);
      return { ...tokens, user: this.toAuthenticatedUser(user) };
    }, readCommitted);
  }

  async refresh(refreshToken: string) {
    const storedToken = await this.prisma.refreshToken.findUnique({
      select: { id: true, userId: true },
      where: {
        tokenHash: this.hashToken(refreshToken),
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
    });

    if (!storedToken) {
      throw new UnauthorizedException(invalidRefreshToken);
    }

    return this.prisma.$transaction(async (tx) => {
      await this.lockUserForIssuance(tx, storedToken.userId);
      const user = await tx.user.findUnique({
        include: userInclude,
        where: { id: storedToken.userId, isActive: true },
      });

      if (!user) {
        throw new UnauthorizedException(invalidRefreshToken);
      }

      const now = new Date();
      const consumed = await tx.refreshToken.updateMany({
        data: { revokedAt: now },
        where: {
          id: storedToken.id,
          revokedAt: null,
          expiresAt: { gt: now },
        },
      });
      if (consumed.count !== 1) {
        throw new UnauthorizedException(invalidRefreshToken);
      }

      const tokens = await this.issueTokens(tx, user);
      return { ...tokens, user: this.toAuthenticatedUser(user) };
    }, readCommitted);
  }

  async changePassword(userId: string, dto: ChangePasswordDto) {
    const credentials = await this.prisma.user.findUnique({
      select: credentialSelect,
      where: { id: userId },
    });
    if (!credentials?.isActive) {
      throw new UnauthorizedException('Token invalido');
    }
    if (
      !(await bcrypt.compare(dto.currentPassword, credentials.passwordHash))
    ) {
      throw new BadRequestException(wrongCurrentPassword);
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, 12);
    await this.prisma.$transaction(async (tx) => {
      // The conditional UPDATE locks the same user row as login and refresh.
      const updated = await tx.user.updateMany({
        data: { passwordHash, sessionVersion: { increment: 1 } },
        where: {
          id: userId,
          isActive: true,
          passwordHash: credentials.passwordHash,
          sessionVersion: credentials.sessionVersion,
        },
      });
      if (updated.count !== 1) {
        throw new BadRequestException(wrongCurrentPassword);
      }

      const revoked = await tx.refreshToken.updateMany({
        data: { revokedAt: new Date() },
        where: { userId, revokedAt: null },
      });
      await tx.auditLog.create({
        data: {
          actorUserId: userId,
          action: 'auth.password.change',
          entityName: 'User',
          entityId: userId,
          metadata: { revokedRefreshTokens: revoked.count },
        },
      });
    }, readCommitted);
  }

  async logout(refreshToken: string) {
    await this.prisma.refreshToken.updateMany({
      data: { revokedAt: new Date() },
      where: {
        revokedAt: null,
        tokenHash: this.hashToken(refreshToken),
      },
    });

    return { success: true };
  }

  private async lockUserForIssuance(
    tx: Prisma.TransactionClient,
    userId: string,
  ) {
    // Take the user lock before touching refresh tokens, just like a password change.
    await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
  }

  private async issueTokens(
    tx: Prisma.TransactionClient,
    user: { id: string; username: string; sessionVersion: number },
  ) {
    const accessToken = await this.jwtService.signAsync(
      {
        sub: user.id,
        username: user.username,
        sessionVersion: user.sessionVersion,
      },
      {
        expiresIn: this.getAccessTokenExpiresIn(),
        secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
      },
    );
    const refreshToken = randomBytes(64).toString('hex');

    await tx.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: this.hashToken(refreshToken),
        expiresAt: new Date(
          Date.now() +
            this.parseDurationToMs(
              this.config.get<string>('JWT_REFRESH_EXPIRES_IN') ?? '7d',
            ),
        ),
      },
    });

    return {
      accessToken,
      refreshToken,
    };
  }

  private hashToken(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  private parseDurationToMs(duration: string) {
    const match = /^(\d+)([smhd])$/.exec(duration.trim());

    if (!match) {
      return 7 * 24 * 60 * 60 * 1000;
    }

    const value = Number(match[1]);
    const unit = match[2];
    const multipliers = {
      s: 1000,
      m: 60 * 1000,
      h: 60 * 60 * 1000,
      d: 24 * 60 * 60 * 1000,
    };

    return value * multipliers[unit as keyof typeof multipliers];
  }

  private getAccessTokenExpiresIn(): JwtDuration {
    const value = this.config.get<string>('JWT_ACCESS_EXPIRES_IN') ?? '15m';

    if (!/^\d+[smhd]$/.test(value)) {
      return '15m';
    }

    return value as JwtDuration;
  }

  private toAuthenticatedUser(user: {
    id: string;
    username: string;
    email: string;
    firstName: string;
    lastName: string;
    role: {
      id: string;
      name: string;
      permissions: { permission: { code: string } }[];
    };
  }): AuthenticatedUser {
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      role: {
        id: user.role.id,
        name: user.role.name,
      },
      permissions: user.role.permissions.map(
        (rolePermission) => rolePermission.permission.code,
      ),
    };
  }
}

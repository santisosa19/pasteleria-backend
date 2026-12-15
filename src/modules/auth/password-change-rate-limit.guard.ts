import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { RequestWithUser } from '../../common/types/request-with-user';

@Injectable()
export class PasswordChangeRateLimitGuard implements CanActivate {
  private readonly attempts = new Map<
    string,
    { count: number; resetAt: number }
  >();

  canActivate(context: ExecutionContext) {
    const { user } = context.switchToHttp().getRequest<RequestWithUser>();
    if (!user) {
      throw new UnauthorizedException();
    }

    const now = Date.now();
    const current = this.attempts.get(user.id);
    if (!current || current.resetAt <= now) {
      for (const [id, window] of this.attempts) {
        if (window.resetAt <= now) this.attempts.delete(id);
      }
      this.attempts.set(user.id, { count: 1, resetAt: now + 60_000 });
    } else {
      if (current.count >= 5) {
        throw new HttpException(
          'Demasiados intentos de cambio de contrasena. Intenta nuevamente en un minuto.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      current.count += 1;
    }

    return true;
  }
}

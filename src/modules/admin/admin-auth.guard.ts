import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { AdminAuthService } from './admin-auth.service';

@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(private readonly auth: AdminAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<any>();
    const header = req.headers?.authorization as string | undefined;
    if (!header || !header.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing admin token');
    }
    const token = header.slice(7).trim();
    if (!token) throw new UnauthorizedException('Missing admin token');

    // 1. Standard backend admin JWT (POST /admin/verify-password)
    try {
      this.auth.verifyToken(token);
      return true;
    } catch {
      // Fall through to Supabase access token check for platform admin email.
    }

    // 2. Supabase access token belonging to the platform super-admin email
    const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
    if (supabaseUrl && supabaseKey) {
      try {
        const res = await fetch(`${supabaseUrl.replace(/\/$/, '')}/auth/v1/user`, {
          headers: { apikey: supabaseKey, Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const user = (await res.json()) as { email?: string };
          const email = (user?.email || '').toLowerCase().trim();
          if (email && email === this.auth.getAdminEmail()) {
            return true;
          }
        }
      } catch {
        // Ignore network errors and throw Unauthorized below.
      }
    }

    throw new UnauthorizedException('Invalid or unauthorized admin token');
  }
}

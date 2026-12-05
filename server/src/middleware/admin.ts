import { NextFunction, Response } from 'express';
import { AuthProvider, UserRole, type User } from '../entities/User';
import type { AuthenticatedRequest } from './auth';

/**
 * Admins (the owners' own app accounts) are listed in the ADMIN_EMAILS env
 * var, comma-separated — never in code. Being on the list isn't enough: the
 * account must be a parent that signs in with Google, whose email Google has
 * verified. Password accounts are never admins, because a password signup's
 * email is not verified (anyone could register an admin's address first).
 */
function adminEmails(): Set<string> {
  return new Set(
    (process.env.ADMIN_EMAILS ?? '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isAdminUser(user: Pick<User, 'email' | 'role' | 'authProvider'> | undefined | null): boolean {
  if (!user?.email || user.role !== UserRole.PARENT || user.authProvider !== AuthProvider.GOOGLE) return false;
  return adminEmails().has(user.email.trim().toLowerCase());
}

/**
 * Runs after requireAuth, on every admin request. Non-admins get the same 404
 * as an unknown route, so the admin API doesn't reveal that it exists.
 */
export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!isAdminUser(req.user)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
}

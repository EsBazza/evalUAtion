import { cache } from 'react';
import { auth } from '@/auth';
import { prisma } from '@/lib/prisma';
import {
  AuthorizationError,
  canAccessDepartment,
  evaluationScope,
  hasRole,
  resolveRole,
  type AppRole,
  type CurrentUser,
  type EvaluationScope,
} from '@/lib/authz-rules';

export { AuthorizationError, scopeDepartmentId, scopeEvaluationWhere } from '@/lib/authz-rules';
export type { AppRole, CurrentUser, EvaluationScope } from '@/lib/authz-rules';

/**
 * The signed-in user with their role re-checked against the database.
 * Cached per request, so several guards in one request cost one query.
 */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  const session = await auth();
  const email = session?.user?.email;
  if (!email) return null;

  const dbUser = await prisma.user.findUnique({
    where: { email },
    select: { role: true, departmentId: true, name: true },
  });

  const resolved = resolveRole(email, dbUser);
  if (!resolved) return null;

  return {
    email,
    name: dbUser?.name ?? session.user?.name ?? null,
    ...resolved,
  };
});

export async function requireUser(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) throw new AuthorizationError('Please sign in to continue.');
  return user;
}

export async function requireRole(...roles: AppRole[]): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!hasRole(user, roles)) throw new AuthorizationError();
  return user;
}

/** Full system administrators only. */
export const requireAdmin = () => requireRole('ADMIN');

/** Administrators and department sub admins. */
export const requireStaff = () => requireRole('ADMIN', 'SUB_ADMIN');

export async function requireDepartmentAccess(departmentId: string): Promise<CurrentUser> {
  const user = await requireStaff();
  if (!canAccessDepartment(user, departmentId)) throw new AuthorizationError();
  return user;
}

/** Admins, the professor's department sub admin, a sub admin whose department they teach in, or the professor themself. */
export async function requireProfessorAccess(
  professorId: string
): Promise<{ user: CurrentUser; scope: EvaluationScope }> {
  const user = await requireUser();
  const professor = await prisma.professor.findUnique({
    where: { id: professorId },
    select: {
      email: true,
      departmentId: true,
      ...(user.role === 'SUB_ADMIN' && user.departmentId
        ? {
            teachingAssignments: {
              where: { section: { departmentId: user.departmentId } },
              take: 1,
              select: { id: true },
            },
          }
        : {}),
    },
  });
  if (!professor) throw new AuthorizationError();
  const teaches = 'teachingAssignments' in professor && professor.teachingAssignments.length > 0;
  const scope = evaluationScope(user, professor, teaches);
  if (!scope) throw new AuthorizationError();
  return { user, scope };
}

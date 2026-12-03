import type { AdminRoleName } from "@/types/database.types";

/**
 * Matriz centralizada de controlo de acesso baseado em funções (RBAC).
 * Partilhada entre navegação UI, Server Components, API Routes e Server Actions.
 */
export const RBAC_ROLES = {
  registrationsRead: [
    "super_admin",
    "registration_admin",
    "validator",
    "consultant",
  ],
  registrationsWrite: ["super_admin", "registration_admin", "validator"],
  registrationsDelete: ["super_admin"],
  organizationsRead: ["super_admin", "registration_admin", "consultant"],
  organizationsWrite: ["super_admin", "registration_admin"],
  accreditationRead: [
    "super_admin",
    "registration_admin",
    "accreditation_operator",
  ],
  accreditationConfirm: ["super_admin", "accreditation_operator"],
  attendanceRead: [
    "super_admin",
    "registration_admin",
    "attendance_operator",
  ],
  attendanceRecord: ["super_admin", "attendance_operator"],
  sessionsManage: ["super_admin", "registration_admin"],
  reportsExport: ["super_admin", "registration_admin", "consultant"],
  settingsManage: ["super_admin", "registration_admin"],
  usersManage: ["super_admin"],
  auditRead: ["super_admin", "registration_admin", "consultant"],
} as const satisfies Record<string, readonly AdminRoleName[]>;

export type RbacPermission = keyof typeof RBAC_ROLES;

export interface RbacSubject {
  isActive: boolean;
  isSuperAdmin: boolean;
  roles: AdminRoleName[];
}

/**
 * Verifica se o utilizador administrativo possui pelo menos uma das funções exigidas.
 */
export function hasAnyRole(
  admin: RbacSubject | null | undefined,
  allowedRoles: readonly AdminRoleName[]
): boolean {
  if (!admin || !admin.isActive) return false;
  if (admin.isSuperAdmin) return true;
  return admin.roles.some((role) => allowedRoles.includes(role));
}

/**
 * Verifica permissão nomeada a partir da matriz centralizada RBAC_ROLES.
 */
export function hasPermission(
  admin: RbacSubject | null | undefined,
  permission: RbacPermission
): boolean {
  return hasAnyRole(admin, RBAC_ROLES[permission]);
}

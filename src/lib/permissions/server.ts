import { redirect } from "next/navigation";
import {
  getCurrentAdmin,
  type AdminUserSession,
} from "@/features/administration/actions/auth-actions";

/**
 * Garante sessão administrativa activa em Server Components / páginas /admin/*.
 * Redirecciona imediatamente para /admin/login caso o utilizador não esteja autenticado
 * ou o seu perfil tenha sido desactivado.
 */
export async function requireAdminSession(): Promise<AdminUserSession> {
  const admin = await getCurrentAdmin();
  if (!admin) {
    redirect("/admin/login");
  }
  return admin;
}

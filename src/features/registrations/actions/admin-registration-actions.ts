"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getCurrentAdmin } from "@/features/administration/actions/auth-actions";
import { hasPermission } from "@/lib/permissions/rbac";
import { CONFERENCE_CONFIG } from "@/lib/config";
import type { RegistrationStatus } from "@/types/database.types";

export type AdminStatusChangeResult =
  | { success: true; message: string; newStatus: RegistrationStatus }
  | { success: false; error: string };

export type AdminDeleteRegistrationResult =
  | { success: true; message: string }
  | { success: false; error: string };

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Altera o estado de uma inscrição utilizando a Stored Procedure atómica com lock de capacidade.
 */
export async function updateRegistrationStatus(
  registrationId: string,
  newStatus: RegistrationStatus,
  reason: string = ""
): Promise<AdminStatusChangeResult> {
  const currentAdmin = await getCurrentAdmin();
  if (
    !currentAdmin ||
    (!currentAdmin.isSuperAdmin &&
      !currentAdmin.roles.includes("registration_admin") &&
      !currentAdmin.roles.includes("validator"))
  ) {
    return {
      success: false,
      error: "Não tem permissões suficientes para alterar o estado desta inscrição.",
    };
  }

  const supabase = await createClient();

  const { error } = await supabase.rpc("change_registration_status", {
    p_registration_id: registrationId,
    p_new_status: newStatus,
    p_reason: reason.trim() || `Alteração para ${newStatus} pelo painel administrativo`,
  });

  if (error) {
    if (error.message.includes("CAPACITY_EXCEEDED_CANNOT_REACTIVATE") || error.code === "P0005") {
      return {
        success: false,
        error:
          `Não é possível reativar esta inscrição pois a capacidade limite de ${CONFERENCE_CONFIG.capacity} participantes foi atingida. Para reativar, aumente a capacidade da conferência nas configurações ou aguarde a libertação de uma vaga.`,
      };
    }

    if (error.message.includes("FORBIDDEN_INSUFFICIENT_PERMISSIONS") || error.code === "42501") {
      return {
        success: false,
        error: "Não tem permissões suficientes para alterar o estado desta inscrição.",
      };
    }

    return {
      success: false,
      error: `Erro ao atualizar estado: ${error.message}`,
    };
  }

  // Revalidação dos caminhos Next.js
  revalidatePath("/admin/dashboard");
  revalidatePath("/admin/inscricoes");
  revalidatePath(`/admin/inscricoes/${registrationId}`);

  const statusLabel =
    newStatus === "approved"
      ? "aprovada"
      : newStatus === "rejected"
      ? "rejeitada"
      : newStatus === "cancelled"
      ? "cancelada"
      : "colocada em análise pendente";

  return {
    success: true,
    message: `A inscrição foi ${statusLabel} com sucesso.`,
    newStatus,
  };
}

/**
 * Elimina definitivamente uma inscrição (exclusivo para super_admin ativo),
 * registando snapshot completo em `audit_logs` e bloqueando remoção se já houver
 * credenciamento ou registo de presença associados.
 */
export async function deleteRegistration(
  registrationId: string,
  reason: string
): Promise<AdminDeleteRegistrationResult> {
  const currentAdmin = await getCurrentAdmin();
  if (!hasPermission(currentAdmin, "registrationsDelete")) {
    return {
      success: false,
      error: "Apenas o Super Administrador ativo pode eliminar inscrições.",
    };
  }

  if (!UUID_REGEX.test(registrationId)) {
    return {
      success: false,
      error: "Identificador de inscrição inválido.",
    };
  }

  const trimmedReason = reason.trim();
  if (trimmedReason.length < 3 || trimmedReason.length > 300) {
    return {
      success: false,
      error: "Indique um motivo válido para a eliminação (3 a 300 caracteres).",
    };
  }

  const supabase = await createClient();

  const { error } = await supabase.rpc("delete_registration_permanently", {
    p_registration_id: registrationId,
    p_reason: trimmedReason,
  });

  if (error) {
    if (
      error.message.includes("REGISTRATION_HAS_ACTIVITY") ||
      error.code === "P0015"
    ) {
      return {
        success: false,
        error:
          "Não é possível eliminar definitivamente uma inscrição que já possui registo de credenciamento ou presença em sessão. Utilize 'Cancelar Inscrição' para preservar o histórico do evento.",
      };
    }

    if (
      error.message.includes("REGISTRATION_NOT_FOUND") ||
      error.code === "P0002"
    ) {
      return {
        success: false,
        error: "A inscrição indicada já não existe ou foi eliminada anteriormente.",
      };
    }

    if (
      error.message.includes("FORBIDDEN_INSUFFICIENT_PERMISSIONS") ||
      error.code === "42501"
    ) {
      return {
        success: false,
        error: "Apenas o Super Administrador ativo pode eliminar inscrições.",
      };
    }

    if (
      error.message.includes("Could not find the function") ||
      error.code === "PGRST202"
    ) {
      return {
        success: false,
        error:
          "Função de eliminação ainda não aplicada na base de dados (execute a migração 00019_delete_registration_rpc.sql no Supabase).",
      };
    }

    return {
      success: false,
      error: `Erro ao eliminar inscrição: ${error.message}`,
    };
  }

  revalidatePath("/admin/dashboard");
  revalidatePath("/admin/inscricoes");
  revalidatePath("/admin/credenciamento");
  revalidatePath("/admin/auditoria");
  revalidatePath(`/admin/inscricoes/${registrationId}`);

  return {
    success: true,
    message: "Inscrição eliminada definitivamente com registo em auditoria.",
  };
}

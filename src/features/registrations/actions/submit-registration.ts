"use server";

import { headers } from "next/headers";
import { createAdminClient } from "@/lib/supabase/admin";
import { CONFERENCE_CONFIG } from "@/lib/config";
import {
  checkPublicRegistrationRateLimit,
  verifyTurnstileTokenIfConfigured,
} from "@/lib/security/rate-limit";
import {
  publicRegistrationSchema,
  type PublicRegistrationInput,
} from "@/lib/validations/registration.schema";

export type SubmitRegistrationResult =
  | {
      success: true;
      registrationCode: string;
      fullName: string;
      submittedAt: string;
      message?: string;
    }
  | {
      success: false;
      error: string;
      fieldErrors?: Record<string, string[]>;
    };

async function getClientIp(): Promise<string> {
  try {
    const hdrs = await headers();
    const forwardedFor = hdrs.get("x-forwarded-for");
    if (forwardedFor) {
      const firstIp = forwardedFor.split(",")[0]?.trim();
      if (firstIp) return firstIp;
    }
    const realIp = hdrs.get("x-real-ip")?.trim();
    if (realIp) return realIp;
  } catch {
    // Fallback seguro fora de contexto HTTP
  }
  return "unknown";
}

export async function submitRegistration(
  rawInput: PublicRegistrationInput
): Promise<SubmitRegistrationResult> {
  // 1. Defesa Honeypot contra robôs de spam
  if (rawInput.website_url && rawInput.website_url.trim().length > 0) {
    return {
      success: true,
      registrationCode: `${CONFERENCE_CONFIG.codePrefix}-BOT-OK`,
      fullName: rawInput.fullName || "Participante",
      submittedAt: new Date().toISOString(),
    };
  }

  // 2. Defesa contra submissão automatizada sem tempo humano mínimo (>= 1.8s) ou timestamp forjado
  const nowMs = Date.now();
  if (
    typeof rawInput.formLoadedAt !== "number" ||
    !Number.isFinite(rawInput.formLoadedAt) ||
    rawInput.formLoadedAt > nowMs + 30_000 ||
    nowMs - rawInput.formLoadedAt < 1800
  ) {
    return {
      success: false,
      error:
        "O formulário foi submetido com demasiada rapidez ou sem sessão válida. Por favor, aguarde um instante e tente novamente.",
    };
  }

  // 3. Validação rigorosa no servidor com Zod
  //    (data de nascimento, idade 11-30, derivação de faixa-etária, estado civil,
  //     escolaridade, intendência ↔ cargo pastoral, categoria de membro e função)
  const validation = publicRegistrationSchema.safeParse(rawInput);
  if (!validation.success) {
    const flatErrors = validation.error.flatten().fieldErrors;
    return {
      success: false,
      error: "Existem campos obrigatórios em falta ou com valores inválidos.",
      fieldErrors: flatErrors as Record<string, string[]>,
    };
  }

  const data = validation.data;
  const clientIp = await getClientIp();

  // 4. Verificação Cloudflare Turnstile (quando configurada em ambiente)
  const turnstileCheck = await verifyTurnstileTokenIfConfigured(
    rawInput.turnstileToken,
    clientIp
  );
  if (!turnstileCheck.ok) {
    return {
      success: false,
      error: turnstileCheck.error || "Falha na verificação de segurança.",
    };
  }

  try {
    // Usa cliente administrativo privilegiado apenas após todas as verificações server-side;
    // a RPC submit_public_registration está restrita a service_role (bloqueada para anon/PostgREST).
    const adminClient = createAdminClient();

    // 5. Rate limiting persistente + memória (por IP, telefone e e-mail)
    const rateLimit = await checkPublicRegistrationRateLimit(adminClient, {
      clientIp,
      normalizedPhone: data.phone.replace(/\D/g, ""),
      normalizedEmail: data.email,
    });
    if (!rateLimit.allowed) {
      return {
        success: false,
        error:
          rateLimit.error ||
          "Demasiadas tentativas num curto período. Aguarde antes de tentar novamente.",
      };
    }

    // 6. Obtenção da conferência ativa oficial
    const { data: conference, error: confError } = await adminClient
      .from("conferences")
      .select("id, registration_open")
      .eq("slug", CONFERENCE_CONFIG.slug)
      .maybeSingle();

    if (confError || !conference) {
      return {
        success: false,
        error:
          "A conferência selecionada não foi encontrada ou não está configurada.",
      };
    }

    if (!conference.registration_open) {
      return {
        success: false,
        error:
          "As inscrições para esta edição da Conferência encontram-se temporariamente encerradas.",
      };
    }

    // 7. Chamada à Stored Procedure atómica (acesso exclusivo service_role)
    const { data: rpcResult, error: rpcError } = await adminClient.rpc(
      "submit_public_registration",
      {
        p_conference_id: conference.id,
        p_idempotency_key: data.idempotencyKey,
        p_full_name: data.fullName,
        p_sex: data.sex,
        p_phone: data.phone,
        p_email: data.email,
        p_marital_status: data.maritalStatus,
        p_birth_date: data.birthDate,
        p_age_group: data.ageGroup,
        p_education_level: data.educationLevel,
        p_local_church: data.localChurch,
        p_ecclesiastical_district: data.ecclesiasticalDistrict,
        p_municipality: data.municipality,
        p_member_category: data.memberCategory,
        p_organizational_role: data.organizationalRole,
        p_custom_role: null,
        p_participant_category: data.participantCategory,
        p_delegation_responsible: data.delegationResponsible ?? null,
        p_organization_id: null,
      }
    );

    if (rpcError) {
      if (
        rpcError.message.includes("CAPACITY_REACHED") ||
        rpcError.code === "P0004"
      ) {
        return {
          success: false,
          error: `A capacidade limite de ${CONFERENCE_CONFIG.capacity} participantes para esta Conferência foi atingida. As novas inscrições estão bloqueadas.`,
        };
      }

      if (
        rpcError.message.includes("REGISTRATIONS_CLOSED") ||
        rpcError.code === "P0003"
      ) {
        return {
          success: false,
          error: "As inscrições para esta Conferência foram encerradas.",
        };
      }

      if (
        rpcError.message.includes("AGE_OUT_OF_RANGE") ||
        rpcError.message.includes("FUTURE_BIRTH_DATE") ||
        rpcError.message.includes("INVALID_BIRTH_DATE") ||
        rpcError.code === "P0013"
      ) {
        return {
          success: false,
          error:
            "A data de nascimento é inválida ou a idade calculada não se enquadra nas faixas etárias definidas (11 a 30 anos).",
          fieldErrors: {
            birthDate: [
              "Verifique a data de nascimento: a idade deve estar entre 11 e 30 anos.",
            ],
          },
        };
      }

      if (
        rpcError.message.includes("INVALID_PASTORAL_CHARGE") ||
        rpcError.message.includes("INVALID_INTENDENCIA") ||
        rpcError.code === "P0014"
      ) {
        return {
          success: false,
          error:
            "Os dados submetidos não passaram na validação de integridade do servidor.",
        };
      }

      console.error("[submitRegistration] RPC error:", rpcError.code);
      return {
        success: false,
        error:
          "Não foi possível concluir a sua inscrição neste momento. Por favor, tente novamente.",
      };
    }

    const typedResult = rpcResult as {
      status: string;
      registration_code: string;
      submitted_at: string;
      message?: string;
    };

    return {
      success: true,
      registrationCode: typedResult.registration_code,
      fullName: data.fullName,
      submittedAt: typedResult.submitted_at || new Date().toISOString(),
      message: typedResult.message,
    };
  } catch {
    return {
      success: false,
      error:
        "Ocorreu um erro inesperado de comunicação. Por favor, tente novamente.",
    };
  }
}

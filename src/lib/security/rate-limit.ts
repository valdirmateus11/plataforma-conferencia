import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database.types";
import { CONFERENCE_CONFIG } from "@/lib/config";

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  error?: string;
}

// Memória local como primeira linha de defesa contra rajadas na mesma instância
const memoryBuckets = new Map<string, number[]>();

function checkMemoryBucket(
  key: string,
  maxRequests: number,
  windowMs: number,
  nowMs: number
): { allowed: boolean; retryAfterSeconds: number } {
  const cutoff = nowMs - windowMs;
  const existing = (memoryBuckets.get(key) || []).filter((ts) => ts > cutoff);

  if (existing.length >= maxRequests) {
    const oldest = existing[0] ?? cutoff;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - nowMs) / 1000)
    );
    memoryBuckets.set(key, existing);
    return { allowed: false, retryAfterSeconds };
  }

  existing.push(nowMs);
  memoryBuckets.set(key, existing);

  // Evita crescimento ilimitado em processos de longa duração
  if (memoryBuckets.size > 5000) {
    for (const [k, timestamps] of memoryBuckets.entries()) {
      if (timestamps.every((ts) => ts <= cutoff)) {
        memoryBuckets.delete(k);
      }
    }
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

export function hashRateLimitIdentifier(prefix: string, rawValue: string): string {
  const digest = createHash("sha256")
    .update(`${prefix}:${rawValue.trim().toLowerCase()}`)
    .digest("hex");
  return `${prefix}:${digest}`;
}

/**
 * Rate limiting persistente apoiado na tabela `audit_logs` do Supabase.
 * Adequado para ambientes serverless/distribuídos porque não depende de memória local de instância.
 */
export async function checkExportRateLimit(
  adminClient: SupabaseClient<Database>,
  userId: string,
  action: "EXPORT_REGISTRATIONS_CSV" | "EXPORT_ATTENDANCE_CSV",
  options?: {
    maxRequests?: number;
    windowMinutes?: number;
    now?: Date;
  }
): Promise<RateLimitResult> {
  const maxRequests =
    options?.maxRequests ?? CONFERENCE_CONFIG.exportRateLimit.maxRequests;
  const windowMinutes =
    options?.windowMinutes ?? CONFERENCE_CONFIG.exportRateLimit.windowMinutes;
  const now = options?.now ?? new Date();
  const windowStart = new Date(now.getTime() - windowMinutes * 60 * 1000);

  try {
    const { data, count, error } = await adminClient
      .from("audit_logs")
      .select("created_at", { count: "exact" })
      .eq("actor_user_id", userId)
      .eq("action", action)
      .gte("created_at", windowStart.toISOString())
      .order("created_at", { ascending: true });

    if (error) {
      // Fail-closed em erro de verificação para proteger exportações em massa
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 60,
        error:
          "Não foi possível validar o limite de exportações neste momento. Tente novamente dentro de instantes.",
      };
    }

    const used = count ?? data?.length ?? 0;

    if (used >= maxRequests) {
      const oldestTimestamp = data?.[0]?.created_at
        ? new Date(data[0].created_at).getTime()
        : windowStart.getTime();
      const resetAt = oldestTimestamp + windowMinutes * 60 * 1000;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((resetAt - now.getTime()) / 1000)
      );

      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
        error: `Limite de ${maxRequests} exportações em ${windowMinutes} minutos atingido. Aguarde ${retryAfterSeconds} segundos antes de tentar novamente.`,
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - used - 1),
      retryAfterSeconds: 0,
    };
  } catch {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 60,
      error: "Erro ao verificar o limite de taxa de exportação.",
    };
  }
}

interface PublicRateLimitRule {
  bucketKey: string;
  maxRequests: number;
  windowMinutes: number;
}

/**
 * Rate limiting multi-camada para submissões públicas de inscrição:
 * - Primeira linha em memória (protege rajadas imediatas)
 * - Persistência em `public.registration_rate_limits` via `service_role` (cross-instance)
 * - Limita por IP (hash SHA-256), telefone normalizado e e-mail normalizado.
 */
export async function checkPublicRegistrationRateLimit(
  adminClient: SupabaseClient<Database>,
  params: {
    clientIp: string;
    normalizedPhone: string;
    normalizedEmail: string;
    now?: Date;
  }
): Promise<RateLimitResult> {
  const now = params.now ?? new Date();
  const nowMs = now.getTime();

  const rules: PublicRateLimitRule[] = [
    ...(params.clientIp && params.clientIp !== "unknown"
      ? [
          {
            bucketKey: hashRateLimitIdentifier("ip", params.clientIp),
            maxRequests: 5,
            windowMinutes: 15,
          },
        ]
      : []),
    {
      bucketKey: hashRateLimitIdentifier("phone", params.normalizedPhone),
      maxRequests: 3,
      windowMinutes: 30,
    },
    {
      bucketKey: hashRateLimitIdentifier("email", params.normalizedEmail),
      maxRequests: 3,
      windowMinutes: 30,
    },
  ];

  // 1. Verificação em memória (imediata)
  for (const rule of rules) {
    const mem = checkMemoryBucket(
      rule.bucketKey,
      rule.maxRequests,
      rule.windowMinutes * 60 * 1000,
      nowMs
    );
    if (!mem.allowed) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: mem.retryAfterSeconds,
        error: `Demasiadas tentativas de inscrição num curto período. Aguarde ${mem.retryAfterSeconds} segundos antes de tentar novamente.`,
      };
    }
  }

  // 2. Verificação persistente no PostgreSQL (tabela interna protegida por RLS)
  try {
    const maxWindowMinutes = Math.max(...rules.map((r) => r.windowMinutes));
    const oldestWindowStart = new Date(
      nowMs - maxWindowMinutes * 60 * 1000
    ).toISOString();

    const { data: recentEvents, error: fetchErr } = await adminClient
      .from("registration_rate_limits")
      .select("bucket_key, created_at")
      .in(
        "bucket_key",
        rules.map((r) => r.bucketKey)
      )
      .gte("created_at", oldestWindowStart)
      .order("created_at", { ascending: true });

    if (fetchErr) {
      // Se a tabela da migração 00011 ainda não foi aplicada, mantém a defesa em memória
      const msg = fetchErr.message || "";
      if (
        fetchErr.code === "42P01" ||
        fetchErr.code === "PGRST205" ||
        msg.includes("registration_rate_limits")
      ) {
        return { allowed: true, remaining: 1, retryAfterSeconds: 0 };
      }

      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 60,
        error:
          "Não foi possível validar o limite de submissões neste momento. Tente novamente dentro de instantes.",
      };
    }

    const events = recentEvents || [];
    for (const rule of rules) {
      const ruleWindowStartMs = nowMs - rule.windowMinutes * 60 * 1000;
      const matching = events.filter(
        (ev) =>
          ev.bucket_key === rule.bucketKey &&
          new Date(ev.created_at).getTime() >= ruleWindowStartMs
      );

      if (matching.length >= rule.maxRequests) {
        const oldestTs = new Date(matching[0].created_at).getTime();
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((oldestTs + rule.windowMinutes * 60 * 1000 - nowMs) / 1000)
        );
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds,
          error: `Limite de submissões excedido. Aguarde ${retryAfterSeconds} segundos antes de tentar novamente.`,
        };
      }
    }

    // Regista o evento para os buckets aplicáveis
    await adminClient.from("registration_rate_limits").insert(
      rules.map((rule) => ({
        bucket_key: rule.bucketKey,
        created_at: now.toISOString(),
      }))
    );

    // Limpeza oportunista de registos expirados (> 2 horas)
    if (Math.random() < 0.05) {
      const cleanupCutoff = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
      await adminClient
        .from("registration_rate_limits")
        .delete()
        .lt("created_at", cleanupCutoff);
    }

    return { allowed: true, remaining: 1, retryAfterSeconds: 0 };
  } catch {
    return { allowed: true, remaining: 1, retryAfterSeconds: 0 };
  }
}

/**
 * Verifica token Cloudflare Turnstile no servidor quando TURNSTILE_SECRET_KEY está configurada.
 */
export async function verifyTurnstileTokenIfConfigured(
  token: string | null | undefined,
  remoteIp?: string
): Promise<{ ok: boolean; error?: string }> {
  const secretKey = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secretKey) {
    return { ok: true };
  }

  if (!token || !token.trim()) {
    return {
      ok: false,
      error: "Verificação de segurança obrigatória em falta. Recarregue a página e tente novamente.",
    };
  }

  try {
    const body = new URLSearchParams({
      secret: secretKey,
      response: token.trim(),
    });
    if (remoteIp && remoteIp !== "unknown") {
      body.set("remoteip", remoteIp);
    }

    const res = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      }
    );
    const data = (await res.json()) as { success?: boolean };
    if (!data.success) {
      return {
        ok: false,
        error: "Falha na verificação anti-robô. Tente novamente.",
      };
    }

    return { ok: true };
  } catch {
    return {
      ok: false,
      error: "Não foi possível confirmar a verificação de segurança. Tente novamente.",
    };
  }
}

"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  CheckCircle2,
  ArrowLeft,
  ShieldCheck,
} from "lucide-react";
import { ConferenceLogo } from "@/components/ui/conference-logo";
import { CONFERENCE_CONFIG } from "@/lib/config";

export default function RegistrationSuccessPage() {
  const [participantName, setParticipantName] = useState("");

  useEffect(() => {
    try {
      const stored = sessionStorage.getItem(CONFERENCE_CONFIG.successStorageKey);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed.name) setParticipantName(parsed.name);
      }
    } catch {
      // Ignora erro de acesso ao sessionStorage
    }
  }, []);

  return (
    <main className="flex-1 min-h-screen flex flex-col justify-center items-center px-4 py-12 sm:px-6 lg:px-8 bg-[#F1F5F9]">
      <div className="max-w-xl w-full bg-[#F1F5F9] rounded-3xl border border-slate-300/90 shadow-xl p-6 sm:p-10 text-center">
        {/* Logótipo Oficial DDJL */}
        <div className="flex justify-center mb-6">
          <ConferenceLogo size="lg" href="/" />
        </div>

        {/* Ícone de Sucesso Institucional */}
        <div className="w-16 h-16 rounded-full bg-emerald-50 border border-emerald-200 flex items-center justify-center mx-auto mb-4 text-emerald-600 shadow-xs">
          <CheckCircle2 className="w-9 h-9" />
        </div>

        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 mb-3">
          Inscrição Submetida com Sucesso
        </div>

        <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-slate-900 mb-2">
          {participantName ? `Obrigado, ${participantName}!` : "Inscrição Confirmada!"}
        </h1>

        <p className="text-slate-600 text-sm leading-relaxed mb-6">
          A sua inscrição na{" "}
          <strong className="text-emerald-950 font-bold">
            {CONFERENCE_CONFIG.name}
          </strong>{" "}
          foi submetida com sucesso e registada junto da{" "}
          {CONFERENCE_CONFIG.orgName} ({CONFERENCE_CONFIG.orgAcronym}).
        </p>

        {/* Instruções Oficiais para o Dia da Conferência */}
        <div className="rounded-2xl border border-slate-300/80 bg-[#F1F5F9] p-4 sm:p-5 text-left space-y-3 mb-6 text-xs text-slate-700">
          <div className="flex items-center gap-2 text-slate-900 font-bold border-b border-slate-200/80 pb-2">
            <ShieldCheck className="w-4 h-4 text-emerald-700" />
            <span>Informações de Acolhimento e Credenciamento</span>
          </div>

          <div className="space-y-2 text-slate-600">
            <div className="flex items-start gap-2">
              <span className="w-5 h-5 rounded-full bg-emerald-100 text-emerald-800 font-bold flex items-center justify-center shrink-0 text-xs">
                1
              </span>
              <p>
                <strong>Data &amp; Local:</strong> {CONFERENCE_CONFIG.dateRange}, no{" "}
                <strong>{CONFERENCE_CONFIG.venue}</strong> ({CONFERENCE_CONFIG.district}).
              </p>
            </div>

            <div className="flex items-start gap-2">
              <span className="w-5 h-5 rounded-full bg-emerald-100 text-emerald-800 font-bold flex items-center justify-center shrink-0 text-xs">
                2
              </span>
              <p>
                <strong>Credenciamento Presencial:</strong> Apresente o seu Bilhete de
                Identidade (B.I.) no Secretariado da Conferência para confirmar os seus
                dados e receber o seu crachá e pasta de congressista.
              </p>
            </div>
          </div>
        </div>

        {/* Botão de Regresso */}
        <div className="pt-2 flex flex-col sm:flex-row items-center justify-center gap-3">
          <Link
            href="/"
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 bg-[#F1F5F9] px-5 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-200 transition-colors shadow-sm"
          >
            <ArrowLeft className="w-4 h-4" />
            Voltar à Página Inicial
          </Link>
        </div>
      </div>
    </main>
  );
}

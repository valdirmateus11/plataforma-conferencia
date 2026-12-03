import { ShieldAlert } from "lucide-react";

interface AdminAccessDeniedProps {
  title: string;
  description: string;
}

export function AdminAccessDenied({
  title,
  description,
}: AdminAccessDeniedProps) {
  return (
    <div className="p-8 text-center bg-[#F1F5F9] rounded-2xl shadow-sm border border-slate-200 max-w-xl mx-auto my-12 space-y-4">
      <div className="w-12 h-12 bg-rose-50 text-rose-600 rounded-2xl flex items-center justify-center mx-auto">
        <ShieldAlert className="w-6 h-6" aria-hidden="true" />
      </div>
      <h2 className="text-base font-bold text-slate-900">{title}</h2>
      <p className="text-xs text-slate-500 leading-relaxed">{description}</p>
    </div>
  );
}

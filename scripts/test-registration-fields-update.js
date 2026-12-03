const fs = require("fs");
const path = require("path");
const Module = require("module");
const ts = require("typescript");
const { createClient } = require("@supabase/supabase-js");

const ROOT_DIR = path.resolve(__dirname, "..");

// Loader leve para executar os módulos TypeScript reais de src/ com suporte ao alias @/
function loadTsModule(relPath) {
  const fullPath = path.join(ROOT_DIR, relPath);
  const source = fs.readFileSync(fullPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });

  const mod = new Module(fullPath, module);
  mod.filename = fullPath;
  mod.paths = Module._nodeModulePaths(path.dirname(fullPath));

  const originalRequire = mod.require.bind(mod);
  mod.require = (id) => {
    if (id.startsWith("@/")) {
      const targetRel = path.join("src", id.slice(2));
      const candidateTs = targetRel + ".ts";
      const candidateIndexTs = path.join(targetRel, "index.ts");
      if (fs.existsSync(path.join(ROOT_DIR, candidateTs))) {
        return loadTsModule(candidateTs);
      }
      if (fs.existsSync(path.join(ROOT_DIR, candidateIndexTs))) {
        return loadTsModule(candidateIndexTs);
      }
    }
    return originalRequire(id);
  };

  mod._compile(transpiled.outputText, fullPath);
  return mod.exports;
}

const constants = loadTsModule("src/lib/constants/conference-data.ts");
const schemaMod = loadTsModule("src/lib/validations/registration.schema.ts");
const utilsMod = loadTsModule("src/lib/utils/index.ts");
const rbacMod = loadTsModule("src/lib/permissions/rbac.ts");
const rateLimitMod = loadTsModule("src/lib/security/rate-limit.ts");

const {
  MARITAL_STATUSES,
  AGE_GROUPS,
  EDUCATION_LEVELS,
  LUANDA_MUNICIPALITIES,
  INTENDENCIAS,
  INTENDENCIA_LABELS,
  INTENDENCIA_OPTIONS,
  CARGOS_PASTORAIS,
  MEMBER_CATEGORIES,
  PARTICIPANT_CATEGORIES,
  isValidCargoParaIntendencia,
  formatIntendencia,
  evaluateBirthDateAndAgeGroup,
  getTodayInLuandaParts,
} = constants;
const { publicRegistrationSchema } = schemaMod;
const {
  formatGender,
  isMaleSex,
  isFemaleSex,
  formatOrganizationalRole,
  formatBirthDate,
} = utilsMod;
const { hasPermission } = rbacMod;
const { hashRateLimitIdentifier } = rateLimitMod;

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.error(`  ❌ FALHA: ${label}`);
  }
}

function formatISODate(year, month, day) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addDaysToParts(parts, deltaDays) {
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

function birthDateForExactAge(yearsAgo, dayOffsetFromToday = 0) {
  const today = getTodayInLuandaParts();
  const base = { year: today.year - yearsAgo, month: today.month, day: today.day };
  // Handle Feb 29 safely when shifting years
  const probe = new Date(Date.UTC(base.year, base.month - 1, base.day));
  const shifted = addDaysToParts(
    {
      year: probe.getUTCFullYear(),
      month: probe.getUTCMonth() + 1,
      day: probe.getUTCDate(),
    },
    dayOffsetFromToday
  );
  return formatISODate(shifted.year, shifted.month, shifted.day);
}

function baseValidPayload(overrides = {}) {
  return {
    idempotencyKey: "550e8400-e29b-41d4-a716-446655440000",
    fullName: "João Paulo Manuel",
    sex: "Masculino",
    maritalStatus: "Solteiro",
    birthDate: birthDateForExactAge(22),
    ageGroup: "Jovem Regular",
    educationLevel: "Licenciado",
    phone: "923456789",
    email: "joao.manuel@exemplo.ao",
    municipality: "Belas",
    ecclesiasticalDistrict: "LC",
    localChurch: "São Paulo",
    memberCategory: "Efectivo",
    participantCategory: "Comissão Organizadora",
    delegationResponsible: null,
    website_url: "",
    formLoadedAt: Date.now() - 5000,
    ...overrides,
  };
}

async function runTests() {
  console.log("================================================================");
  console.log("🧪 SUITE DE TESTES: ACTUALIZAÇÃO DE CAMPOS DE INSCRIÇÃO (00010 v2)");
  console.log("================================================================\n");

  // 1. Estado Civil
  console.log("[1] Estado Civil:");
  assert(
    MARITAL_STATUSES.length === 2 &&
      MARITAL_STATUSES[0] === "Solteiro" &&
      MARITAL_STATUSES[1] === "Casado",
    "Estado Civil tem exactamente Solteiro e Casado"
  );
  for (const ms of MARITAL_STATUSES) {
    assert(
      publicRegistrationSchema.safeParse(baseValidPayload({ maritalStatus: ms })).success,
      `Aceita Estado Civil válido: ${ms}`
    );
  }
  assert(
    !publicRegistrationSchema.safeParse(baseValidPayload({ maritalStatus: "Divorciado" })).success,
    "Rejeita Estado Civil não autorizado ('Divorciado')"
  );

  // 2. Data de Nascimento e Faixa-etária automática (considerando dia e mês)
  console.log("\n[2] Data de Nascimento & Faixa-etária Automática:");
  assert(
    AGE_GROUPS.length === 2 &&
      AGE_GROUPS.includes("Adolescente") &&
      AGE_GROUPS.includes("Jovem Regular"),
    "Faixas-etárias exactas: Adolescente e Jovem Regular"
  );

  const dob11 = birthDateForExactAge(11, 0);
  const eval11 = evaluateBirthDateAndAgeGroup(dob11);
  assert(
    eval11.isWithinAllowedRange && eval11.age === 11 && eval11.ageGroup === "Adolescente",
    "Idade exacta 11 anos hoje -> Adolescente"
  );

  const dob10Almost11 = birthDateForExactAge(11, 1); // aniversário amanhã -> ainda 10 anos
  const eval10 = evaluateBirthDateAndAgeGroup(dob10Almost11);
  assert(
    !eval10.isWithinAllowedRange && eval10.age === 10 && eval10.ageGroup === null,
    "11 anos só amanhã (10 anos hoje) -> rejeitado por dia/mês"
  );
  assert(
    !publicRegistrationSchema.safeParse(baseValidPayload({ birthDate: dob10Almost11, ageGroup: "" })).success,
    "Schema rejeita menor de 11 anos (10 anos)"
  );

  const dob17 = birthDateForExactAge(17, 0);
  const eval17 = evaluateBirthDateAndAgeGroup(dob17);
  assert(
    eval17.isWithinAllowedRange && eval17.age === 17 && eval17.ageGroup === "Adolescente",
    "Idade exacta 17 anos -> Adolescente"
  );

  const dob18 = birthDateForExactAge(18, 0);
  const eval18 = evaluateBirthDateAndAgeGroup(dob18);
  assert(
    eval18.isWithinAllowedRange && eval18.age === 18 && eval18.ageGroup === "Jovem Regular",
    "Idade exacta 18 anos hoje -> Jovem Regular"
  );

  const dob17Almost18 = birthDateForExactAge(18, 1); // faz 18 amanhã -> ainda 17
  const eval17b = evaluateBirthDateAndAgeGroup(dob17Almost18);
  assert(
    eval17b.isWithinAllowedRange && eval17b.age === 17 && eval17b.ageGroup === "Adolescente",
    "Faz 18 amanhã -> ainda 17 anos (Adolescente)"
  );

  const dob30 = birthDateForExactAge(30, 0);
  const eval30 = evaluateBirthDateAndAgeGroup(dob30);
  assert(
    eval30.isWithinAllowedRange && eval30.age === 30 && eval30.ageGroup === "Jovem Regular",
    "Idade exacta 30 anos -> Jovem Regular"
  );

  const dob31 = birthDateForExactAge(31, 0);
  const eval31 = evaluateBirthDateAndAgeGroup(dob31);
  assert(
    !eval31.isWithinAllowedRange && eval31.age === 31 && eval31.ageGroup === null,
    "Idade 31 anos -> fora da faixa definida"
  );
  assert(
    !publicRegistrationSchema.safeParse(baseValidPayload({ birthDate: dob31, ageGroup: "" })).success,
    "Schema rejeita maior de 30 anos (31 anos)"
  );

  const tomorrowParts = addDaysToParts(getTodayInLuandaParts(), 1);
  const futureDob = formatISODate(tomorrowParts.year, tomorrowParts.month, tomorrowParts.day);
  const evalFuture = evaluateBirthDateAndAgeGroup(futureDob);
  assert(evalFuture.isFuture && !evalFuture.validDate, "Rejeita data de nascimento futura");
  assert(
    !publicRegistrationSchema.safeParse(baseValidPayload({ birthDate: futureDob })).success,
    "Schema rejeita data futura"
  );
  assert(
    !publicRegistrationSchema.safeParse(baseValidPayload({ birthDate: "2005-02-30" })).success,
    "Schema rejeita data de calendário inválida (2005-02-30)"
  );

  // Recálculo automático server-side no schema mesmo se ageGroup vier vazio/divergente
  const parsedAuto = publicRegistrationSchema.parse(
    baseValidPayload({ birthDate: dob17, ageGroup: "" })
  );
  assert(
    parsedAuto.ageGroup === "Adolescente",
    "Schema deriva automaticamente ageGroup = 'Adolescente' a partir de birthDate"
  );

  // 3. Grau de Escolaridade (23 opções exactas)
  console.log("\n[3] Grau de Escolaridade:");
  assert(EDUCATION_LEVELS.length === 23, "Existem exactamente 23 graus de escolaridade");
  assert(
    EDUCATION_LEVELS[0] === "1ª Classe" &&
      EDUCATION_LEVELS[12] === "13ª Classe" &&
      EDUCATION_LEVELS[13] === "1º Ano" &&
      EDUCATION_LEVELS[18] === "6º Ano" &&
      EDUCATION_LEVELS[19] === "Licenciado" &&
      EDUCATION_LEVELS[20] === "Pós-Graduando" &&
      EDUCATION_LEVELS[21] === "Mestrando" &&
      EDUCATION_LEVELS[22] === "Nenhum",
    "Ordem exacta das 23 opções de Grau de Escolaridade"
  );
  assert(
    EDUCATION_LEVELS.every(
      (edu) => publicRegistrationSchema.safeParse(baseValidPayload({ educationLevel: edu })).success
    ),
    "Todos os 23 graus de escolaridade passam na validação"
  );
  assert(
    !publicRegistrationSchema.safeParse(baseValidPayload({ educationLevel: "Doutoramento" })).success,
    "Rejeita grau de escolaridade fora da lista oficial"
  );

  // 4. E-mail e Municípios de Luanda
  console.log("\n[4] E-mail e Municípios de Luanda:");
  const normalized = publicRegistrationSchema.parse(
    baseValidPayload({ email: "  Ana.Silva@Gmail.COM " })
  );
  assert(normalized.email === "ana.silva@gmail.com", "E-mail normalizado em minúsculas");
  assert(
    !publicRegistrationSchema.safeParse(baseValidPayload({ email: "" })).success,
    "Rejeita e-mail vazio (obrigatório)"
  );
  assert(LUANDA_MUNICIPALITIES.length === 16, "Existem exactamente 16 municípios autorizados");
  assert(
    LUANDA_MUNICIPALITIES.every(
      (m) => publicRegistrationSchema.safeParse(baseValidPayload({ municipality: m })).success
    ),
    "Todos os 16 municípios autorizados passam na validação"
  );

  // 5. Intendências e Cargos Pastorais Dependentes (VC, LC, TBKK)
  console.log("\n[5] Intendências (VC, LC, TBKK) e Cargos Pastorais Dependentes:");
  assert(
    INTENDENCIAS.length === 3 &&
      INTENDENCIAS[0] === "VC" &&
      INTENDENCIAS[1] === "LC" &&
      INTENDENCIAS[2] === "TBKK",
    "Existem exactamente 3 Intendências na ordem oficial (VC, LC, TBKK)"
  );
  assert(
    INTENDENCIA_OPTIONS.length === 3 &&
      INTENDENCIA_OPTIONS[0].value === "VC" &&
      INTENDENCIA_OPTIONS[0].label === "Viana e Cacuaco - VC" &&
      INTENDENCIA_OPTIONS[1].value === "LC" &&
      INTENDENCIA_OPTIONS[1].label === "Luanda e Cazenga - LC" &&
      INTENDENCIA_OPTIONS[2].value === "TBKK" &&
      INTENDENCIA_OPTIONS[2].label === "Talatona, Belas e Kilamba-Kiaxi - TBKK",
    "Rótulos oficiais das 3 Intendências estão exactos na ordem solicitada"
  );
  assert(
    INTENDENCIA_LABELS.VC === "Viana e Cacuaco - VC" &&
      INTENDENCIA_LABELS.LC === "Luanda e Cazenga - LC" &&
      INTENDENCIA_LABELS.TBKK === "Talatona, Belas e Kilamba-Kiaxi - TBKK",
    "Mapeamento INTENDENCIA_LABELS preserva siglas internas VC, LC e TBKK"
  );
  assert(CARGOS_PASTORAIS.LC.length === 42, "LC contém exactamente 42 cargos pastorais");
  assert(CARGOS_PASTORAIS.VC.length === 28, "VC contém exactamente 28 cargos pastorais");
  assert(CARGOS_PASTORAIS.TBKK.length === 32, "TBKK contém exactamente 32 cargos pastorais");

  for (const intendencia of INTENDENCIAS) {
    const cargos = CARGOS_PASTORAIS[intendencia];
    const allValid = cargos.every((cargo) =>
      publicRegistrationSchema.safeParse(
        baseValidPayload({ ecclesiasticalDistrict: intendencia, localChurch: cargo })
      ).success
    );
    assert(
      allValid,
      `Todos os ${cargos.length} cargos pastorais de ${intendencia} passam na validação`
    );
  }

  assert(
    !publicRegistrationSchema.safeParse(
      baseValidPayload({ ecclesiasticalDistrict: "CRISH", localChurch: "São Paulo" })
    ).success,
    "Rejeita Intendência antiga ('CRISH') nas novas inscrições"
  );

  const mismatch = publicRegistrationSchema.safeParse(
    baseValidPayload({ ecclesiasticalDistrict: "VC", localChurch: "São Paulo" }) // São Paulo pertence a LC
  );
  assert(!mismatch.success, "Rejeita Cargo Pastoral de outra Intendência (São Paulo em VC)");
  assert(
    isValidCargoParaIntendencia("LC", "Monte Sinai") &&
      !isValidCargoParaIntendencia("TBKK", "Monte Sinai"),
    "Helper isValidCargoParaIntendencia valida LC vs TBKK correctamente"
  );

  // 6. Categoria de Membro, Categoria de Participação e Função na Organização
  console.log("\n[6] Categoria de Membro, Participação e Funções na Organização:");
  assert(
    MEMBER_CATEGORIES.length === 2 &&
      MEMBER_CATEGORIES[0] === "À Prova" &&
      MEMBER_CATEGORIES[1] === "Efectivo" &&
      !MEMBER_CATEGORIES.includes("Catecúmeno"),
    "Categoria de Membro tem exclusivamente À Prova e Efectivo (sem Catecúmeno)"
  );
  for (const mc of MEMBER_CATEGORIES) {
    assert(
      publicRegistrationSchema.safeParse(baseValidPayload({ memberCategory: mc })).success,
      `Categoria de Membro aceite: ${mc}`
    );
  }
  assert(
    !publicRegistrationSchema.safeParse(baseValidPayload({ memberCategory: "Catecúmeno" })).success,
    "Rejeita Categoria de Membro removida ('Catecúmeno')"
  );
  assert(
    !publicRegistrationSchema.safeParse(baseValidPayload({ memberCategory: "Visitante" })).success,
    "Rejeita Categoria de Membro inválida"
  );

  assert(
    PARTICIPANT_CATEGORIES.length === 2 &&
      PARTICIPANT_CATEGORIES[0] === "Delegado" &&
      PARTICIPANT_CATEGORIES[1] === "Comissão Organizadora" &&
      !PARTICIPANT_CATEGORIES.includes("Convidado"),
    "Categoria de Participação tem exclusivamente Delegado e Comissão Organizadora (sem Convidado)"
  );
  for (const cat of PARTICIPANT_CATEGORIES) {
    const res = publicRegistrationSchema.safeParse(
      baseValidPayload({
        participantCategory: cat,
        delegationResponsible: null,
      })
    );
    assert(res.success, `Categoria de participação aceite sem Responsável da Delegação: ${cat}`);
  }
  assert(
    !publicRegistrationSchema.safeParse(
      baseValidPayload({ participantCategory: "Convidado" })
    ).success,
    "Rejeita Categoria de Participação removida ('Convidado')"
  );
  assert(
    !publicRegistrationSchema.safeParse(
      baseValidPayload({ participantCategory: "Delegado Efetivo" })
    ).success,
    "Rejeita Categoria de Participação antiga ('Delegado Efetivo')"
  );
  const delegateWithoutResp = publicRegistrationSchema.safeParse(
    baseValidPayload({ participantCategory: "Delegado", delegationResponsible: "   " })
  );
  assert(
    delegateWithoutResp.success && delegateWithoutResp.data.delegationResponsible === null,
    "Delegado com Responsável da Delegação vazio/espaços normaliza para null e passa"
  );
  const delegateWithResp = publicRegistrationSchema.safeParse(
    baseValidPayload({
      participantCategory: "Delegado",
      delegationResponsible: "  Pastor António  ",
    })
  );
  assert(
    delegateWithResp.success && delegateWithResp.data.delegationResponsible === "Pastor António",
    "Delegado com Responsável da Delegação preenchido faz trim e passa"
  );
  assert(
    !publicRegistrationSchema.safeParse(
      baseValidPayload({
        participantCategory: "Delegado",
        delegationResponsible: "A".repeat(121),
      })
    ).success,
    "Rejeita Responsável da Delegação acima de 120 caracteres"
  );

  assert(
    constants.ORGANIZATIONAL_ROLES === undefined,
    "Constante ORGANIZATIONAL_ROLES removida de conference-data.ts"
  );
  const parsedWithoutOrgRole = publicRegistrationSchema.safeParse(baseValidPayload());
  assert(
    parsedWithoutOrgRole.success &&
      !("organizationalRole" in parsedWithoutOrgRole.data) &&
      parsedWithoutOrgRole.data.dietaryRestrictions === null,
    "Schema Zod aceita submissão sem organizationalRole e com dietaryRestrictions omitido (null)"
  );
  const dietaryEmpty = publicRegistrationSchema.safeParse(
    baseValidPayload({ dietaryRestrictions: "   \n  " })
  );
  assert(
    dietaryEmpty.success && dietaryEmpty.data.dietaryRestrictions === null,
    "Restrições Alimentares vazias/espaços normalizam para null e passam"
  );
  const sampleDietary = "Alergia a amendoim;\nIntolerância à lactose (não consumir derivados).";
  const dietaryFilled = publicRegistrationSchema.safeParse(
    baseValidPayload({ dietaryRestrictions: `  ${sampleDietary}  ` })
  );
  assert(
    dietaryFilled.success && dietaryFilled.data.dietaryRestrictions === sampleDietary,
    "Restrições Alimentares preservam acentos, pontuação e quebras de linha"
  );
  assert(
    !publicRegistrationSchema.safeParse(
      baseValidPayload({ dietaryRestrictions: "A".repeat(501) })
    ).success,
    "Rejeita Restrições Alimentares acima de 500 caracteres"
  );

  // 7. Verificações no componente de formulário UI
  console.log("\n[7] Comportamento de UI no formulário público:");
  const formSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/forms/registration-form.tsx"),
    "utf8"
  );
  assert(
    !formSource.includes("organizationalRole") &&
      !formSource.includes("ORGANIZATIONAL_ROLES") &&
      !formSource.includes("Função na Organização"),
    "Campo 'Função na Organização' completamente removido do formulário público"
  );
  assert(
    formSource.includes("MEMBER_CATEGORIES.map") && !formSource.includes("Catecúmeno"),
    "Formulário público apresenta apenas MEMBER_CATEGORIES sem 'Catecúmeno'"
  );
  assert(
    formSource.includes("PARTICIPANT_CATEGORIES.map") && !formSource.includes("Convidado"),
    "Formulário público apresenta apenas PARTICIPANT_CATEGORIES sem 'Convidado'"
  );
  assert(
    formSource.includes("INTENDENCIA_OPTIONS.map") &&
      formSource.includes("value={dist.value}") &&
      formSource.includes("{dist.label}"),
    "Select de Intendência no formulário apresenta rótulos completos com valores VC/LC/TBKK"
  );
  assert(
    formSource.includes('if (name === "ecclesiasticalDistrict")') &&
      formSource.includes('localChurch: ""'),
    "Alterar Intendência limpa automaticamente o Cargo Pastoral seleccionado"
  );
  assert(
    formSource.includes("disabled={isSubmitting || !formData.ecclesiasticalDistrict}"),
    "Select Cargo Pastoral fica desactivado até a Intendência ser seleccionada"
  );
  assert(
    formSource.includes('id="birthDate"') &&
      formSource.includes('id="ageGroup"') &&
      formSource.includes("readOnly"),
    "Campos birthDate e ageGroup (readOnly/automático) presentes no formulário"
  );
  const delegRespBlockIdx = formSource.indexOf('id="delegationResponsible"');
  const delegRespLabelSlice =
    delegRespBlockIdx > 0 ? formSource.slice(Math.max(0, delegRespBlockIdx - 450), delegRespBlockIdx + 120) : "";
  assert(
    delegRespBlockIdx !== -1 &&
      delegRespLabelSlice.includes("Responsável da Delegação") &&
      delegRespLabelSlice.includes("(Opcional)") &&
      !delegRespLabelSlice.includes("text-rose-500") &&
      !formSource.slice(delegRespBlockIdx, delegRespBlockIdx + 400).includes("required"),
    "Campo Responsável da Delegação permanece visível como opcional e sem obrigatoriedade"
  );
  assert(
    !formSource.includes("registrationCode") &&
      !formSource.includes("?code=") &&
      !formSource.includes("código único de"),
    "Formulário público não referencia nem redirecciona com código de inscrição"
  );
  const successSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/inscricao/sucesso/page.tsx"),
    "utf8"
  );
  assert(
    !successSource.includes("registrationCode") &&
      !successSource.includes("Código Único") &&
      !successSource.includes("handleCopyCode") &&
      !successSource.includes("Apresente este código"),
    "Página de sucesso não apresenta nem menciona código ou ID de inscrição"
  );
  const actionSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/features/registrations/actions/submit-registration.ts"),
    "utf8"
  );
  assert(
    !actionSource.includes("registrationCode") && !actionSource.includes("-BOT-OK"),
    "Server Action submitRegistration não devolve código de inscrição ao cliente"
  );
  const idxPersonal = formSource.indexOf("SECÇÃO 1: Dados Pessoais");
  const idxInfoComp = formSource.indexOf("SECÇÃO 2: Informações Complementares");
  const idxEccles = formSource.indexOf("SECÇÃO 3: Dados Eclesiásticos e Localização");
  assert(
    idxPersonal !== -1 &&
      idxInfoComp > idxPersonal &&
      idxEccles > idxInfoComp &&
      formSource.includes("<textarea") &&
      formSource.includes('id="dietaryRestrictions"') &&
      formSource.includes(
        "Indique se possui alguma restrição alimentar (ex.: alergia a amendoim, intolerância à lactose, dieta vegetariana, etc.)."
      ) &&
      formSource.includes("Caso não possua restrições alimentares, deixe em branco."),
    "Secção 'Informações Complementares' com textarea opcional posicionada logo após 'Dados Pessoais'"
  );
  const detailSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/admin/inscricoes/[id]/page.tsx"),
    "utf8"
  );
  const exportInscSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/api/export/inscricoes/route.ts"),
    "utf8"
  );
  const exportPresSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/app/api/export/presencas/route.ts"),
    "utf8"
  );
  assert(
    detailSource.includes("Informações Complementares") &&
      detailSource.includes("dietary_restrictions") &&
      detailSource.includes("Não informado") &&
      exportInscSource.includes("Restrições Alimentares") &&
      exportPresSource.includes("Restrições Alimentares"),
    "Painel administrativo e exportações CSV integram Restrições Alimentares com fallback 'Não informado'"
  );

  // 8. Helpers de compatibilidade com registos históricos
  console.log("\n[8] Compatibilidade com Registos Históricos:");
  assert(formatGender("M") === "Masculino" && isMaleSex("M"), "Registo antigo 'M' tratado como Masculino");
  assert(formatGender("F") === "Feminino" && isFemaleSex("F"), "Registo antigo 'F' tratado como Feminino");
  assert(
    formatOrganizationalRole("Outro", "Técnico de Som") === "Outro (Técnico de Som)",
    "Formatação histórica de função 'Outro' preservada para registos antigos"
  );
  assert(formatBirthDate("2004-05-19") === "19/05/2004", "Formatação pt-PT de data de nascimento");
  assert(
    formatIntendencia("VC") === "Viana e Cacuaco - VC" &&
      formatIntendencia("LC") === "Luanda e Cazenga - LC" &&
      formatIntendencia("TBKK") === "Talatona, Belas e Kilamba-Kiaxi - TBKK" &&
      formatIntendencia("CRISH") === "CRISH" &&
      formatIntendencia("Distrito Central") === "Distrito Central",
    "formatIntendencia formata siglas actuais e preserva registos históricos sem alteração"
  );

  // 9. Verificação real no Supabase Cloud (leitura de registos antigos + estado da migração 00010)
  console.log("\n[9] Verificação de Persistência & Compatibilidade no Supabase Cloud:");
  const envPath = path.join(ROOT_DIR, ".env.local");
  if (!fs.existsSync(envPath)) {
    console.log("  ⚠️  .env.local não encontrado — verificação cloud ignorada.");
  } else {
    const envContent = fs.readFileSync(envPath, "utf8");
    const env = {};
    envContent.split("\n").forEach((line) => {
      const m = line.trim().match(/^([^#=]+)=(.*)$/);
      if (m) env[m[1].trim()] = m[2].trim();
    });

    const adminClient = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const anonClient = createClient(
      env.NEXT_PUBLIC_SUPABASE_URL,
      env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    );

    const { data: legacyRows, error: legacyErr } = await adminClient
      .from("registrations")
      .select("id, registration_code, sex, local_church, ecclesiastical_district")
      .limit(5);

    assert(
      !legacyErr && Array.isArray(legacyRows),
      `Registos históricos legíveis (${legacyRows?.length || 0} consultados)`
    );

    const { error: colCheckErr } = await adminClient
      .from("registrations")
      .select("marital_status, birth_date, age_group, education_level, member_category")
      .limit(1);

    if (colCheckErr) {
      console.log(`  ⚠️  MIGRAÇÃO 00010 PENDENTE NO SUPABASE CLOUD: ${colCheckErr.message}`);
      console.log(
        "     → Aplique 'supabase/migrations/00010_registration_fields_v2.sql' no SQL Editor do Supabase para activar os novos campos em produção."
      );
    } else {
      assert(true, "Colunas v2 presentes no Supabase Cloud");
      const { data: conf } = await adminClient
        .from("conferences")
        .select("id")
        .eq("slug", "iii-conferencia-distrital-luanda-2026")
        .single();

      if (conf) {
        const testBirthDate = birthDateForExactAge(16);
        const idempKey = `test-00010-${Date.now()}`;

        // Verifica se a migração 00011 (bloqueio directo de anon à RPC + registration_rate_limits) já foi aplicada
        const { error: rateTableErr } = await adminClient
          .from("registration_rate_limits")
          .select("id")
          .limit(1);

        if (rateTableErr) {
          console.log(
            `  ⚠️  MIGRAÇÃO 00011 PENDENTE NO SUPABASE CLOUD: ${rateTableErr.message}`
          );
          console.log(
            "     → Aplique 'supabase/migrations/00011_security_hardening.sql' no SQL Editor do Supabase para activar rate limit persistente, RBAC RLS e bloqueio anon da RPC."
          );
        } else {
          assert(true, "Tabela registration_rate_limits presente (Migração 00011)");
          const { error: anonRpcErr } = await anonClient.rpc(
            "submit_public_registration",
            {
              p_conference_id: conf.id,
              p_idempotency_key: `anon-blocked-${Date.now()}`,
              p_full_name: "Teste Bloqueio Anon",
              p_sex: "Feminino",
              p_phone: "+244923888777",
              p_email: "anon.blocked@cdjluanda.ao",
              p_marital_status: "Solteiro",
              p_birth_date: testBirthDate,
              p_age_group: "Adolescente",
              p_education_level: "11ª Classe",
              p_local_church: "Monte Sinai",
              p_ecclesiastical_district: "LC",
              p_municipality: "Belas",
              p_member_category: "À Prova",
              p_organizational_role: "Delegado(a)",
              p_custom_role: null,
              p_participant_category: "Convidado",
              p_delegation_responsible: null,
              p_organization_id: null,
            }
          );
          assert(
            Boolean(anonRpcErr),
            "Chamada directa anon à RPC submit_public_registration bloqueada (SEC-01)"
          );

          const { error: anonFnErr } = await anonClient.rpc("is_active_admin");
          assert(
            Boolean(anonFnErr),
            "Execução anon de is_active_admin bloqueada (SEC-03)"
          );

          const { error: anonDelErr } = await anonClient.rpc(
            "delete_registration_permanently",
            {
              p_registration_id: "00000000-0000-0000-0000-000000000000",
              p_reason: "Teste bloqueio anon",
            }
          );
          assert(
            Boolean(anonDelErr),
            "Execução anon de delete_registration_permanently bloqueada"
          );

          const { error: svcDelProbeErr } = await adminClient.rpc(
            "delete_registration_permanently",
            {
              p_registration_id: "00000000-0000-0000-0000-000000000000",
              p_reason: "Probe existência RPC 00019",
            }
          );
          if (
            svcDelProbeErr &&
            (String(svcDelProbeErr.message || "").includes("Could not find the function") ||
              String(svcDelProbeErr.code || "") === "PGRST202")
          ) {
            console.log(
              "  ⚠️  MIGRAÇÃO 00019 PENDENTE NO SUPABASE CLOUD: delete_registration_permanently ainda não aplicada."
            );
            console.log(
              "     → Aplique 'supabase/migrations/00019_delete_registration_rpc.sql' no SQL Editor do Supabase."
            );
          } else {
            assert(
              Boolean(
                svcDelProbeErr &&
                  String(svcDelProbeErr.message || "").includes(
                    "FORBIDDEN_INSUFFICIENT_PERMISSIONS"
                  )
              ),
              "RPC delete_registration_permanently activa no Supabase Cloud e protegida por current_user_has_role('super_admin')"
            );
          }
        }

        const { data: rpcRes, error: rpcErr } = await adminClient.rpc(
          "submit_public_registration",
          {
            p_conference_id: conf.id,
            p_idempotency_key: idempKey,
            p_full_name: "Teste Integração 00010",
            p_sex: "Feminino",
            p_phone: "+244923888777",
            p_email: "teste.00010@cdjluanda.ao",
            p_marital_status: "Solteiro",
            p_birth_date: testBirthDate,
            p_age_group: "Adolescente",
            p_education_level: "11ª Classe",
            p_local_church: "Monte Sinai",
            p_ecclesiastical_district: "LC",
            p_municipality: "Belas",
            p_member_category: "À Prova",
            p_organizational_role: "Delegado(a)",
            p_custom_role: null,
            p_participant_category: "Comissão Organizadora",
            p_delegation_responsible: null,
            p_organization_id: null,
          }
        );

        assert(
          !rpcErr && rpcRes?.status === "created",
          "Persistência completa via RPC com Categoria de Participação 'Comissão Organizadora'"
        );

        if (!rpcErr && rpcRes?.status === "created") {
          const { data: persisted } = await adminClient
            .from("registrations")
            .select(
              "id, marital_status, birth_date, age_group, education_level, member_category, local_church, ecclesiastical_district, organizational_role, participant_category"
            )
            .eq("idempotency_key", idempKey)
            .single();

          assert(
            Boolean(persisted?.id) &&
              persisted?.marital_status === "Solteiro" &&
              persisted?.birth_date === testBirthDate &&
              persisted?.age_group === "Adolescente" &&
              persisted?.education_level === "11ª Classe" &&
              persisted?.member_category === "À Prova" &&
              persisted?.local_church === "Monte Sinai" &&
              persisted?.ecclesiastical_district === "LC" &&
              persisted?.participant_category === "Comissão Organizadora",
            "Valores v2 persistidos integralmente na tabela registrations (com PK UUID preservada)"
          );

          await adminClient
            .from("registrations")
            .delete()
            .eq("idempotency_key", idempKey);
        }

        // Testa também persistência com 'Efectivo' + 'Delegado'
        const efectivoKey = `test-efectivo-${Date.now()}`;
        const { data: rpcEfectivo, error: rpcEfectivoErr } = await adminClient.rpc(
          "submit_public_registration",
          {
            p_conference_id: conf.id,
            p_idempotency_key: efectivoKey,
            p_full_name: "Teste Integração Efectivo",
            p_sex: "Masculino",
            p_phone: "+244923888778",
            p_email: "teste.efectivo@cdjluanda.ao",
            p_marital_status: "Casado",
            p_birth_date: birthDateForExactAge(24),
            p_age_group: "Jovem Regular",
            p_education_level: "Licenciado",
            p_local_church: "Jerusalém Viana",
            p_ecclesiastical_district: "VC",
            p_municipality: "Viana",
            p_member_category: "Efectivo",
            p_organizational_role: "Diretor(a) Local",
            p_custom_role: null,
            p_participant_category: "Delegado",
            p_delegation_responsible: "Pastor António Teste",
            p_organization_id: null,
          }
        );
        assert(
          !rpcEfectivoErr && rpcEfectivo?.status === "created",
          "Persistência via RPC com 'Efectivo' e Categoria de Participação 'Delegado'"
        );
        if (!rpcEfectivoErr) {
          await adminClient
            .from("registrations")
            .delete()
            .eq("idempotency_key", efectivoKey);
        }

        // Verifica bloqueio SQL da categoria removida 'Catecúmeno' (Migração 00013)
        const catKey = `test-catecumeno-blocked-${Date.now()}`;
        const { data: rpcCat, error: rpcCatErr } = await adminClient.rpc(
          "submit_public_registration",
          {
            p_conference_id: conf.id,
            p_idempotency_key: catKey,
            p_full_name: "Teste Bloqueio Catecúmeno",
            p_sex: "Feminino",
            p_phone: "+244923888779",
            p_email: "teste.cat@cdjluanda.ao",
            p_marital_status: "Solteiro",
            p_birth_date: testBirthDate,
            p_age_group: "Adolescente",
            p_education_level: "11ª Classe",
            p_local_church: "Monte Sinai",
            p_ecclesiastical_district: "LC",
            p_municipality: "Belas",
            p_member_category: "Catecúmeno",
            p_organizational_role: "Delegado(a)",
            p_custom_role: null,
            p_participant_category: "Comissão Organizadora",
            p_delegation_responsible: null,
            p_organization_id: null,
          }
        );
        if (rpcCatErr) {
          assert(true, "RPC Supabase bloqueia novas submissões com 'Catecúmeno' (Migração 00013)");
        } else {
          if (rpcCat?.registration_code) {
            await adminClient
              .from("registrations")
              .delete()
              .eq("registration_code", rpcCat.registration_code);
          }
          console.log(
            "  ⚠️  MIGRAÇÃO 00013 PENDENTE NO SUPABASE CLOUD: 'Catecúmeno' ainda aceite pela RPC SQL."
          );
          console.log(
            "     → Aplique 'supabase/migrations/00013_remove_catecumeno_member_category.sql' no SQL Editor do Supabase."
          );
        }

        // Verifica bloqueio SQL da categoria removida 'Convidado' (Migração 00014)
        const convKey = `test-convidado-blocked-${Date.now()}`;
        const { data: rpcConv, error: rpcConvErr } = await adminClient.rpc(
          "submit_public_registration",
          {
            p_conference_id: conf.id,
            p_idempotency_key: convKey,
            p_full_name: "Teste Bloqueio Convidado",
            p_sex: "Feminino",
            p_phone: "+244923888780",
            p_email: "teste.conv@cdjluanda.ao",
            p_marital_status: "Solteiro",
            p_birth_date: testBirthDate,
            p_age_group: "Adolescente",
            p_education_level: "11ª Classe",
            p_local_church: "Monte Sinai",
            p_ecclesiastical_district: "LC",
            p_municipality: "Belas",
            p_member_category: "À Prova",
            p_organizational_role: "Delegado(a)",
            p_custom_role: null,
            p_participant_category: "Convidado",
            p_delegation_responsible: null,
            p_organization_id: null,
          }
        );
        if (rpcConvErr) {
          assert(true, "RPC Supabase bloqueia novas submissões com 'Convidado' (Migração 00014)");
        } else {
          if (rpcConv?.registration_code) {
            await adminClient
              .from("registrations")
              .delete()
              .eq("registration_code", rpcConv.registration_code);
          }
          console.log(
            "  ⚠️  MIGRAÇÃO 00014 PENDENTE NO SUPABASE CLOUD: 'Convidado' ainda aceite pela RPC SQL."
          );
          console.log(
            "     → Aplique 'supabase/migrations/00014_remove_convidado_participant_category.sql' no SQL Editor do Supabase."
          );
        }

        // Verifica opcionalidade SQL de p_delegation_responsible com 'Delegado' (Migração 00015)
        const optDelegKey = `test-deleg-optional-${Date.now()}`;
        const { data: rpcOptDeleg, error: rpcOptDelegErr } = await adminClient.rpc(
          "submit_public_registration",
          {
            p_conference_id: conf.id,
            p_idempotency_key: optDelegKey,
            p_full_name: "Teste Delegado Sem Responsavel",
            p_sex: "Masculino",
            p_phone: "+244923888781",
            p_email: "teste.delegopt@cdjluanda.ao",
            p_marital_status: "Solteiro",
            p_birth_date: testBirthDate,
            p_age_group: "Adolescente",
            p_education_level: "11ª Classe",
            p_local_church: "Monte Sinai",
            p_ecclesiastical_district: "LC",
            p_municipality: "Belas",
            p_member_category: "À Prova",
            p_organizational_role: "Delegado(a)",
            p_custom_role: null,
            p_participant_category: "Delegado",
            p_delegation_responsible: null,
            p_organization_id: null,
          }
        );
        if (!rpcOptDelegErr) {
          const { data: persistedOpt } = await adminClient
            .from("registrations")
            .select("delegation_responsible")
            .eq("idempotency_key", optDelegKey)
            .single();
          assert(
            persistedOpt && persistedOpt.delegation_responsible === null,
            "RPC Supabase aceita 'Delegado' sem Responsável da Delegação e grava NULL (Migração 00015)"
          );
          await adminClient
            .from("registrations")
            .delete()
            .eq("idempotency_key", optDelegKey);
        } else if (
          rpcOptDelegErr &&
          String(rpcOptDelegErr.message || "").includes("MISSING_DELEGATION_RESPONSIBLE")
        ) {
          console.log(
            "  ⚠️  MIGRAÇÃO 00015 PENDENTE NO SUPABASE CLOUD: 'Delegado' sem Responsável da Delegação ainda rejeitado pela RPC SQL."
          );
          console.log(
            "     → Aplique 'supabase/migrations/00015_optional_delegation_responsible.sql' no SQL Editor do Supabase."
          );
        } else {
          assert(
            false,
            `Erro inesperado na RPC ao testar Responsável da Delegação opcional: ${rpcOptDelegErr?.message}`
          );
        }

        // Verifica remoção de p_organizational_role (00016) e não-geração de registration_code (00017)
        const noOrgRoleKey = `test-no-org-role-${Date.now()}`;
        const { data: rpcNoOrg, error: rpcNoOrgErr } = await adminClient.rpc(
          "submit_public_registration",
          {
            p_conference_id: conf.id,
            p_idempotency_key: noOrgRoleKey,
            p_full_name: "Teste Sem Funcao Organizacao",
            p_sex: "Masculino",
            p_phone: "+244923888782",
            p_email: "teste.noorgrole@cdjluanda.ao",
            p_marital_status: "Solteiro",
            p_birth_date: testBirthDate,
            p_age_group: "Adolescente",
            p_education_level: "11ª Classe",
            p_local_church: "Monte Sinai",
            p_ecclesiastical_district: "LC",
            p_municipality: "Belas",
            p_member_category: "À Prova",
            p_participant_category: "Delegado",
            p_delegation_responsible: null,
            p_organization_id: null,
          }
        );
        if (!rpcNoOrgErr) {
          const { data: persistedNoOrg } = await adminClient
            .from("registrations")
            .select("id, organizational_role, delegation_responsible, registration_code")
            .eq("idempotency_key", noOrgRoleKey)
            .single();
          assert(
            Boolean(persistedNoOrg?.id) &&
              persistedNoOrg.organizational_role === null &&
              persistedNoOrg.delegation_responsible === null,
            "RPC Supabase aceita nova inscrição sem organizational_role e sem delegation_responsible (Migração 00016)"
          );
          if (
            rpcNoOrg?.registration_code === undefined &&
            persistedNoOrg?.registration_code === null
          ) {
            assert(
              true,
              "RPC Supabase não gera nem expõe registration_code em novas inscrições (Migração 00017)"
            );
          } else {
            console.log(
              "  ⚠️  MIGRAÇÃO 00017 PENDENTE NO SUPABASE CLOUD: registration_code ainda gerado/retornado pela RPC SQL."
            );
            console.log(
              "     → Aplique 'supabase/migrations/00017_remove_registration_code_generation.sql' no SQL Editor do Supabase."
            );
          }
          await adminClient
            .from("registrations")
            .delete()
            .eq("idempotency_key", noOrgRoleKey);
        } else if (
          rpcNoOrgErr &&
          String(rpcNoOrgErr.message || "").includes("INVALID_ORGANIZATIONAL_ROLE")
        ) {
          console.log(
            "  ⚠️  MIGRAÇÃO 00016 PENDENTE NO SUPABASE CLOUD: submissão sem p_organizational_role ainda rejeitada pela RPC SQL."
          );
          console.log(
            "     → Aplique 'supabase/migrations/00016_remove_organizational_role.sql' no SQL Editor do Supabase."
          );
        } else {
          assert(
            false,
            `Erro inesperado na RPC ao testar submissão sem organizational_role: ${rpcNoOrgErr?.message}`
          );
        }

        // Verifica persistência de Restrições Alimentares (preenchido com acentos/quebra de linha e vazio -> Migração 00018)
        const dietFilledKey = `test-diet-filled-${Date.now()}`;
        const dietEmptyKey = `test-diet-empty-${Date.now()}`;
        const expectedDietText = "Alergia a marisco e amendoim;\nDieta sem lactose (Luanda).";
        const { error: rpcDietErr } = await adminClient.rpc(
          "submit_public_registration",
          {
            p_conference_id: conf.id,
            p_idempotency_key: dietFilledKey,
            p_full_name: "Teste Restricoes Preenchido",
            p_sex: "Feminino",
            p_phone: "+244923888783",
            p_email: "teste.diet@cdjluanda.ao",
            p_marital_status: "Solteiro",
            p_birth_date: testBirthDate,
            p_age_group: "Adolescente",
            p_education_level: "11ª Classe",
            p_local_church: "Monte Sinai",
            p_ecclesiastical_district: "LC",
            p_municipality: "Belas",
            p_member_category: "À Prova",
            p_participant_category: "Delegado",
            p_delegation_responsible: null,
            p_organization_id: null,
            p_dietary_restrictions: `  ${expectedDietText}  `,
          }
        );
        if (!rpcDietErr) {
          const { data: persistedDiet } = await adminClient
            .from("registrations")
            .select("dietary_restrictions")
            .eq("idempotency_key", dietFilledKey)
            .single();
          assert(
            persistedDiet?.dietary_restrictions === expectedDietText,
            "RPC Supabase persiste dietary_restrictions preservando acentos, pontuação e quebras de linha (Migração 00018)"
          );
          await adminClient.from("registrations").delete().eq("idempotency_key", dietFilledKey);

          const { error: rpcDietEmptyErr } = await adminClient.rpc(
            "submit_public_registration",
            {
              p_conference_id: conf.id,
              p_idempotency_key: dietEmptyKey,
              p_full_name: "Teste Restricoes Vazio",
              p_sex: "Masculino",
              p_phone: "+244923888784",
              p_email: "teste.dietempty@cdjluanda.ao",
              p_marital_status: "Solteiro",
              p_birth_date: testBirthDate,
              p_age_group: "Adolescente",
              p_education_level: "11ª Classe",
              p_local_church: "Monte Sinai",
              p_ecclesiastical_district: "LC",
              p_municipality: "Belas",
              p_member_category: "À Prova",
              p_participant_category: "Delegado",
              p_delegation_responsible: null,
              p_organization_id: null,
              p_dietary_restrictions: "   ",
            }
          );
          if (!rpcDietEmptyErr) {
            const { data: persistedEmptyDiet } = await adminClient
              .from("registrations")
              .select("dietary_restrictions")
              .eq("idempotency_key", dietEmptyKey)
              .single();
            assert(
              persistedEmptyDiet && persistedEmptyDiet.dietary_restrictions === null,
              "RPC Supabase aceita dietary_restrictions vazio e grava NULL (Migração 00018)"
            );
            await adminClient.from("registrations").delete().eq("idempotency_key", dietEmptyKey);
          } else {
            assert(false, `Erro ao testar dietary_restrictions vazio: ${rpcDietEmptyErr.message}`);
          }
        } else if (
          String(rpcDietErr.message || "").includes("p_dietary_restrictions") ||
          String(rpcDietErr.message || "").includes("Could not find the function") ||
          String(rpcDietErr.code || "") === "PGRST202"
        ) {
          console.log(
            "  ⚠️  MIGRAÇÃO 00018 PENDENTE NO SUPABASE CLOUD: parâmetro p_dietary_restrictions ainda não existe na RPC SQL."
          );
          console.log(
            "     → Aplique 'supabase/migrations/00018_add_dietary_restrictions.sql' no SQL Editor do Supabase."
          );
        } else {
          assert(
            false,
            `Erro inesperado na RPC ao testar dietary_restrictions: ${rpcDietErr.message}`
          );
        }

        // Confirma preservação de registos históricos com 'Convidado', 'Catecúmeno' e com/sem delegation_responsible
        const { data: histConv, error: histConvErr } = await adminClient
          .from("registrations")
          .select("id, participant_category, delegation_responsible")
          .eq("participant_category", "Convidado")
          .limit(5);
        assert(
          !histConvErr && Array.isArray(histConv),
          `Registos históricos com 'Convidado' permanecem intactos e consultáveis (${histConv?.length || 0} encontrados)`
        );

        // Confirma preservação de registos históricos com 'Catecúmeno'
        const { data: histCat, error: histCatErr } = await adminClient
          .from("registrations")
          .select("id, member_category")
          .eq("member_category", "Catecúmeno")
          .limit(5);
        assert(
          !histCatErr && Array.isArray(histCat),
          `Registos históricos com 'Catecúmeno' permanecem intactos e consultáveis (${histCat?.length || 0} encontrados)`
        );
      }
    }
  }

  // 10. Verificações de Segurança RBAC & Rate Limit Hashing (SEC-01, SEC-02)
  console.log("\n[10] Verificações de Segurança RBAC & Rate Limit:");
  const activeSuper = { isActive: true, isSuperAdmin: true, roles: ["super_admin"] };
  const regAdmin = { isActive: true, isSuperAdmin: false, roles: ["registration_admin"] };
  const validatorOp = { isActive: true, isSuperAdmin: false, roles: ["validator"] };
  const attendanceOp = { isActive: true, isSuperAdmin: false, roles: ["attendance_operator"] };
  const accreditationOp = { isActive: true, isSuperAdmin: false, roles: ["accreditation_operator"] };
  const inactiveSuper = { isActive: false, isSuperAdmin: true, roles: ["super_admin"] };

  assert(
    hasPermission(activeSuper, "registrationsDelete") &&
      !hasPermission(regAdmin, "registrationsDelete") &&
      !hasPermission(validatorOp, "registrationsDelete") &&
      !hasPermission(inactiveSuper, "registrationsDelete"),
    "Permissão registrationsDelete restrita exclusivamente a super_admin activo"
  );
  const approvalCardSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/components/forms/registration-approval-card.tsx"),
    "utf8"
  );
  const adminRegActionsSource = fs.readFileSync(
    path.join(ROOT_DIR, "src/features/registrations/actions/admin-registration-actions.ts"),
    "utf8"
  );
  assert(
    approvalCardSource.includes("Eliminar Inscrição") &&
      approvalCardSource.includes("Confirmar Eliminação Definitiva") &&
      adminRegActionsSource.includes("deleteRegistration") &&
      adminRegActionsSource.includes("registrationsDelete"),
    "Botão e modal de eliminação definitiva integrados com verificação RBAC super_admin"
  );

  assert(
    !hasPermission(attendanceOp, "registrationsRead") &&
      !hasPermission(attendanceOp, "reportsExport") &&
      hasPermission(attendanceOp, "attendanceRecord"),
    "attendance_operator não lê inscrições/relatórios e regista presenças"
  );
  assert(
    !hasPermission(accreditationOp, "registrationsRead") &&
      !hasPermission(accreditationOp, "attendanceRead") &&
      hasPermission(accreditationOp, "accreditationConfirm"),
    "accreditation_operator isolado ao credenciamento"
  );
  assert(
    !hasPermission(inactiveSuper, "usersManage"),
    "Conta desactivada perde todas as permissões mesmo com role super_admin"
  );
  const hashedIp = hashRateLimitIdentifier("ip", "192.0.2.10");
  assert(
    hashedIp.startsWith("ip:") && !hashedIp.includes("192.0.2.10") && hashedIp.length > 40,
    "Identificador de rate limit é anonimizado com hash SHA-256"
  );

  console.log("\n================================================================");
  console.log(`RESULTADO: ${passed} asserções aprovadas | ${failed} falhas`);
  console.log("================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error("❌ Erro fatal na suíte de testes:", err);
  process.exit(1);
});

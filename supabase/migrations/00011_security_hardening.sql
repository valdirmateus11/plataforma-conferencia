-- ==============================================================================
-- Migração 00011: Endurecimento de Segurança (SEC-01, SEC-02, SEC-03)
-- Plataforma da III Sessão Bienal da Conferência Distrital da Juventude de Luanda
--
-- OBJECTIVOS:
--   1. [SEC-01] Criar tabela interna `registration_rate_limits` (exclusiva service_role)
--      para rate limiting distribuído de submissões públicas.
--   2. [SEC-01] Restringir `submit_public_registration` exclusivamente a `service_role`
--      (bloqueia chamadas directas `anon` via Data API) e completar validações SQL
--      (município, sexo v2, tamanho/formato de nome, telefone, e-mail, idempotência).
--   3. [SEC-02] Alinhar políticas RLS por papel RBAC (registrations, accreditations,
--      attendance_records, sessions, conferences, audit_logs).
--   4. [SEC-03] Revogar `GRANT ALL` excessivos da migração 00007, aplicar privilégios
--      mínimos explícitos e proteger `audit_logs` contra `TRUNCATE`.
-- ==============================================================================

BEGIN;

-- -----------------------------------------------------------------------
-- 1. [SEC-01] Tabela interna para Rate Limiting de inscrições públicas
-- -----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.registration_rate_limits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reg_rate_limits_bucket_created
  ON public.registration_rate_limits(bucket_key, created_at DESC);

ALTER TABLE public.registration_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.registration_rate_limits FORCE ROW LEVEL SECURITY;

-- -----------------------------------------------------------------------
-- 2. [SEC-03] Trigger anti-TRUNCATE em audit_logs
-- -----------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_protect_audit_logs_truncate ON public.audit_logs;
CREATE TRIGGER trg_protect_audit_logs_truncate
BEFORE TRUNCATE ON public.audit_logs
FOR EACH STATEMENT EXECUTE FUNCTION public.protect_audit_logs();

-- -----------------------------------------------------------------------
-- 3. [SEC-01] Endurecer Stored Procedure `submit_public_registration`
--    Adiciona validação SQL de nome, sexo, telefone, e-mail, município e limites.
-- -----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_public_registration(
  p_conference_id UUID,
  p_idempotency_key TEXT,
  p_full_name TEXT,
  p_sex TEXT,
  p_phone TEXT,
  p_email TEXT DEFAULT NULL,
  p_marital_status TEXT DEFAULT NULL,
  p_birth_date DATE DEFAULT NULL,
  p_age_group TEXT DEFAULT NULL,
  p_education_level TEXT DEFAULT NULL,
  p_local_church TEXT DEFAULT NULL,
  p_ecclesiastical_district TEXT DEFAULT NULL,
  p_municipality TEXT DEFAULT NULL,
  p_member_category TEXT DEFAULT NULL,
  p_organizational_role TEXT DEFAULT NULL,
  p_custom_role TEXT DEFAULT NULL,
  p_participant_category TEXT DEFAULT NULL,
  p_delegation_responsible TEXT DEFAULT NULL,
  p_organization_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_capacity INT;
  v_is_open BOOLEAN;
  v_code_prefix TEXT;
  v_active_count INT;
  v_reg_code TEXT;
  v_existing_id UUID;
  v_existing_code TEXT;
  v_existing_submitted_at TIMESTAMPTZ;
  v_is_duplicate BOOLEAN := false;
  v_dup_id UUID := NULL;
  v_chars TEXT := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  v_rand_part TEXT := '';
  v_i INT;
  v_code_exists BOOLEAN := true;
  v_computed_age_group TEXT;
  v_clean_phone_digits TEXT;
  v_clean_email TEXT;
BEGIN
  IF p_idempotency_key IS NULL OR length(trim(p_idempotency_key)) < 8 OR length(trim(p_idempotency_key)) > 128 THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = 'P0014';
  END IF;

  -- A. Idempotência imediata de envio (rede / duplo clique)
  SELECT id, registration_code, submitted_at
  INTO v_existing_id, v_existing_code, v_existing_submitted_at
  FROM public.registrations
  WHERE conference_id = p_conference_id
    AND idempotency_key = p_idempotency_key;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'status', 'idempotent_success',
      'registration_code', v_existing_code,
      'submitted_at', v_existing_submitted_at,
      'message', 'Submissão já processada com sucesso anteriormente.'
    );
  END IF;

  -- B. Validação rigorosa server-side de todos os campos obrigatórios (anti-bypass)
  IF p_full_name IS NULL OR length(trim(p_full_name)) < 3 OR length(trim(p_full_name)) > 120 THEN
    RAISE EXCEPTION 'INVALID_FULL_NAME' USING ERRCODE = 'P0014';
  END IF;

  IF p_sex IS NULL OR trim(p_sex) NOT IN ('Masculino', 'Feminino') THEN
    RAISE EXCEPTION 'INVALID_SEX' USING ERRCODE = 'P0014';
  END IF;

  v_clean_phone_digits := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  IF NOT (length(v_clean_phone_digits) = 9 OR (length(v_clean_phone_digits) = 12 AND v_clean_phone_digits LIKE '2449%')) THEN
    RAISE EXCEPTION 'INVALID_PHONE' USING ERRCODE = 'P0014';
  END IF;

  v_clean_email := lower(trim(coalesce(p_email, '')));
  IF v_clean_email = '' OR length(v_clean_email) > 254 OR v_clean_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'INVALID_EMAIL' USING ERRCODE = 'P0014';
  END IF;

  IF p_marital_status IS NULL OR trim(p_marital_status) NOT IN ('Solteiro', 'Casado') THEN
    RAISE EXCEPTION 'INVALID_MARITAL_STATUS' USING ERRCODE = 'P0014';
  END IF;

  v_computed_age_group := public.calculate_age_group_luanda(p_birth_date);

  IF p_age_group IS NOT NULL AND trim(p_age_group) <> '' AND trim(p_age_group) <> v_computed_age_group THEN
    RAISE EXCEPTION 'AGE_GROUP_MISMATCH' USING ERRCODE = 'P0014';
  END IF;

  IF p_education_level IS NULL OR trim(p_education_level) NOT IN (
    '1ª Classe', '2ª Classe', '3ª Classe', '4ª Classe', '5ª Classe',
    '6ª Classe', '7ª Classe', '8ª Classe', '9ª Classe', '10ª Classe',
    '11ª Classe', '12ª Classe', '13ª Classe',
    '1º Ano', '2º Ano', '3º Ano', '4º Ano', '5º Ano', '6º Ano',
    'Licenciado', 'Pós-Graduando', 'Mestrando', 'Nenhum'
  ) THEN
    RAISE EXCEPTION 'INVALID_EDUCATION_LEVEL' USING ERRCODE = 'P0014';
  END IF;

  IF p_municipality IS NULL OR trim(p_municipality) NOT IN (
    'Belas', 'Cacuaco', 'Camama', 'Cazenga',
    'Hoji Ya Henda', 'Ingombota', 'Kilamba', 'Kilamba Kiaxi',
    'Maianga', 'Mulenvos', 'Mussulo', 'Rangel',
    'Samba', 'Sambizanga', 'Talatona', 'Viana'
  ) THEN
    RAISE EXCEPTION 'INVALID_MUNICIPALITY' USING ERRCODE = 'P0014';
  END IF;

  IF p_ecclesiastical_district IS NULL OR trim(p_ecclesiastical_district) NOT IN ('LC', 'VC', 'TBKK') THEN
    RAISE EXCEPTION 'INVALID_INTENDENCIA' USING ERRCODE = 'P0014';
  END IF;

  IF p_local_church IS NULL OR NOT public.is_valid_pastoral_charge_v2(trim(p_ecclesiastical_district), trim(p_local_church)) THEN
    RAISE EXCEPTION 'INVALID_PASTORAL_CHARGE' USING ERRCODE = 'P0014';
  END IF;

  IF p_member_category IS NULL OR trim(p_member_category) NOT IN ('Catecúmeno', 'À Prova', 'Efectivo') THEN
    RAISE EXCEPTION 'INVALID_MEMBER_CATEGORY' USING ERRCODE = 'P0014';
  END IF;

  IF p_organizational_role IS NULL OR trim(p_organizational_role) NOT IN (
    'Diretor(a) Local',
    'Delegado(a)',
    'Membro da Direção Distrital'
  ) THEN
    RAISE EXCEPTION 'INVALID_ORGANIZATIONAL_ROLE' USING ERRCODE = 'P0014';
  END IF;

  IF p_participant_category IS NULL OR trim(p_participant_category) NOT IN (
    'Delegado',
    'Comissão Organizadora',
    'Convidado'
  ) THEN
    RAISE EXCEPTION 'INVALID_PARTICIPANT_CATEGORY' USING ERRCODE = 'P0014';
  END IF;

  IF trim(p_participant_category) = 'Delegado' AND (p_delegation_responsible IS NULL OR trim(p_delegation_responsible) = '') THEN
    RAISE EXCEPTION 'MISSING_DELEGATION_RESPONSIBLE' USING ERRCODE = 'P0014';
  END IF;

  IF p_delegation_responsible IS NOT NULL AND length(trim(p_delegation_responsible)) > 120 THEN
    RAISE EXCEPTION 'INVALID_DELEGATION_RESPONSIBLE' USING ERRCODE = 'P0014';
  END IF;

  -- C. Bloqueio pessimista da linha da conferência (impede race condition de vagas)
  SELECT capacity, registration_open, code_prefix
  INTO v_capacity, v_is_open, v_code_prefix
  FROM public.conferences
  WHERE id = p_conference_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CONFERENCE_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF NOT v_is_open THEN
    RAISE EXCEPTION 'REGISTRATIONS_CLOSED' USING ERRCODE = 'P0003';
  END IF;

  -- D. Verificação atómica de capacidade (apenas pending e approved ocupam vaga)
  SELECT COUNT(*) INTO v_active_count
  FROM public.registrations
  WHERE conference_id = p_conference_id
    AND status IN ('pending', 'approved');

  IF v_active_count >= v_capacity THEN
    RAISE EXCEPTION 'CAPACITY_REACHED' USING ERRCODE = 'P0004';
  END IF;

  -- E. Deteção de suspeita de duplicados (mesmo telefone normalizado em inscrição ativa)
  SELECT id INTO v_dup_id
  FROM public.registrations
  WHERE conference_id = p_conference_id
    AND status IN ('pending', 'approved')
    AND regexp_replace(phone, '\D', '', 'g') = v_clean_phone_digits
  LIMIT 1;

  IF FOUND THEN
    v_is_duplicate := true;
  END IF;

  -- F. Geração de código legível, seguro e não sequencial (sem caracteres ambíguos)
  WHILE v_code_exists LOOP
    v_rand_part := '';
    FOR v_i IN 1..5 LOOP
      v_rand_part := v_rand_part || substr(v_chars, floor(random() * length(v_chars) + 1)::int, 1);
    END LOOP;
    v_reg_code := v_code_prefix || '-' || v_rand_part;

    SELECT EXISTS (
      SELECT 1 FROM public.registrations WHERE registration_code = v_reg_code
    ) INTO v_code_exists;
  END LOOP;

  -- G. Inserção persistente com todos os campos validados
  INSERT INTO public.registrations (
    conference_id,
    idempotency_key,
    registration_code,
    full_name,
    sex,
    phone,
    email,
    marital_status,
    birth_date,
    age_group,
    education_level,
    organization_id,
    local_church,
    ecclesiastical_district,
    municipality,
    member_category,
    organizational_role,
    custom_role,
    participant_category,
    delegation_responsible,
    status,
    is_suspected_duplicate,
    duplicate_metadata,
    submitted_at
  ) VALUES (
    p_conference_id,
    trim(p_idempotency_key),
    v_reg_code,
    trim(p_full_name),
    trim(p_sex),
    trim(p_phone),
    v_clean_email,
    trim(p_marital_status),
    p_birth_date,
    v_computed_age_group,
    trim(p_education_level),
    p_organization_id,
    trim(p_local_church),
    trim(p_ecclesiastical_district),
    trim(p_municipality),
    trim(p_member_category),
    trim(p_organizational_role),
    NULL,
    trim(p_participant_category),
    NULLIF(trim(p_delegation_responsible), ''),
    'pending',
    v_is_duplicate,
    CASE WHEN v_is_duplicate THEN jsonb_build_object('matched_registration_id', v_dup_id, 'reason', 'MATCHED_PHONE') ELSE NULL END,
    now()
  );

  RETURN jsonb_build_object(
    'status', 'created',
    'registration_code', v_reg_code,
    'age_group', v_computed_age_group,
    'is_duplicate_flagged', v_is_duplicate,
    'submitted_at', now()
  );
END;
$$;

-- -----------------------------------------------------------------------
-- 4. [SEC-02] Políticas RLS Granulares Alinhadas ao RBAC
-- -----------------------------------------------------------------------

-- 4.0 conferences e organizations para anon sem invocar is_active_admin()
DROP POLICY IF EXISTS "Public pode ler conferência aberta" ON public.conferences;
CREATE POLICY "Anon pode ler conferência aberta"
ON public.conferences FOR SELECT
TO anon
USING (registration_open = true);

CREATE POLICY "Autenticado pode ler conferência aberta ou admin"
ON public.conferences FOR SELECT
TO authenticated
USING (registration_open = true OR public.is_active_admin());

DROP POLICY IF EXISTS "Leitura de organizações ativas" ON public.organizations;
CREATE POLICY "Anon pode ler organizações ativas"
ON public.organizations FOR SELECT
TO anon
USING (is_active = true);

CREATE POLICY "Autenticado pode ler organizações ativas ou admin"
ON public.organizations FOR SELECT
TO authenticated
USING (is_active = true OR public.is_active_admin());

-- 4.1 registrations: leitura restrita por função (operadores só lêem registos necessários)
DROP POLICY IF EXISTS "Admins podem ler inscrições" ON public.registrations;
CREATE POLICY "Admins podem ler inscrições por papel"
ON public.registrations FOR SELECT
TO authenticated
USING (
  public.current_user_has_role('super_admin') OR
  public.current_user_has_role('registration_admin') OR
  public.current_user_has_role('validator') OR
  public.current_user_has_role('consultant') OR
  (
    public.current_user_has_role('accreditation_operator') AND
    status IN ('approved', 'pending')
  ) OR
  (
    public.current_user_has_role('attendance_operator') AND
    EXISTS (
      SELECT 1
      FROM public.accreditations a
      WHERE a.registration_id = registrations.id
        AND a.status = 'credentialed'
    )
  )
);

-- 4.2 accreditations: incluir registration_admin, validator e attendance_operator na leitura
DROP POLICY IF EXISTS "Operadores e superadmin leem credenciamento" ON public.accreditations;
CREATE POLICY "Operadores e superadmin leem credenciamento"
ON public.accreditations FOR SELECT
TO authenticated
USING (
  public.current_user_has_role('accreditation_operator') OR
  public.current_user_has_role('attendance_operator') OR
  public.current_user_has_role('registration_admin') OR
  public.current_user_has_role('validator') OR
  public.current_user_has_role('consultant') OR
  public.current_user_has_role('super_admin')
);

-- 4.3 attendance_records: incluir registration_admin na leitura para sessões/dashboard
DROP POLICY IF EXISTS "Operadores e superadmin leem presenças" ON public.attendance_records;
CREATE POLICY "Operadores e superadmin leem presenças"
ON public.attendance_records FOR SELECT
TO authenticated
USING (
  public.current_user_has_role('attendance_operator') OR
  public.current_user_has_role('registration_admin') OR
  public.current_user_has_role('consultant') OR
  public.current_user_has_role('super_admin')
);

-- 4.4 sessions & conferences: alinhar gestão com registration_admin
DROP POLICY IF EXISTS "Superadmin gere sessões" ON public.sessions;
CREATE POLICY "Admins autorizados gerem sessões"
ON public.sessions FOR ALL
TO authenticated
USING (
  public.current_user_has_role('super_admin') OR
  public.current_user_has_role('registration_admin')
)
WITH CHECK (
  public.current_user_has_role('super_admin') OR
  public.current_user_has_role('registration_admin')
);

DROP POLICY IF EXISTS "Superadmin pode gerir conferências" ON public.conferences;
CREATE POLICY "Admins autorizados gerem conferências"
ON public.conferences FOR ALL
TO authenticated
USING (
  public.current_user_has_role('super_admin') OR
  public.current_user_has_role('registration_admin')
)
WITH CHECK (
  public.current_user_has_role('super_admin') OR
  public.current_user_has_role('registration_admin')
);

-- 4.5 audit_logs: impedir falsificação de actor_user_id em inserções via API
DROP POLICY IF EXISTS "Inserção de auditoria permitida por administradores ativos" ON public.audit_logs;
CREATE POLICY "Inserção de auditoria autenticada pelo próprio actor"
ON public.audit_logs FOR INSERT
TO authenticated
WITH CHECK (
  public.is_active_admin() AND
  actor_user_id = auth.uid()
);

-- -----------------------------------------------------------------------
-- 5. [SEC-03] Privilégios Mínimos Explícitos (Revogar GRANT ALL da 00007)
-- -----------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- Tabelas públicas de leitura limitada
GRANT SELECT ON TABLE public.conferences, public.organizations TO anon;

-- Tabelas para utilizadores autenticados (sempre protegidas por RLS)
GRANT SELECT, INSERT, UPDATE ON TABLE
  public.conferences,
  public.organizations,
  public.sessions,
  public.event_settings
TO authenticated;

GRANT SELECT ON TABLE
  public.admin_profiles,
  public.admin_roles,
  public.admin_user_roles
TO authenticated;

GRANT SELECT, UPDATE ON TABLE
  public.registrations,
  public.accreditations,
  public.attendance_records
TO authenticated;

GRANT SELECT, INSERT ON TABLE public.audit_logs TO authenticated;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.audit_logs FROM PUBLIC, anon, authenticated;

-- Garantir service_role completo nas tabelas e sequências
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- Funções SQL: menor privilégio estrito
GRANT EXECUTE ON FUNCTION public.immutable_unaccent(TEXT) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.current_user_has_role(TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_active_admin() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.change_registration_status(UUID, TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.process_accreditation(UUID, UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_session_attendance(UUID, UUID, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_valid_pastoral_charge_v2(TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.calculate_age_group_luanda(DATE) TO authenticated, service_role;

-- RPC de submissão pública: exclusiva para service_role (invocada via Server Action após Turnstile/Rate Limit)
REVOKE EXECUTE ON FUNCTION public.submit_public_registration(
  UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_public_registration(
  UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID
) TO service_role;

COMMIT;

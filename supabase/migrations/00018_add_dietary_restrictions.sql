-- ==============================================================================
-- Migração 00018: Nova Secção Informações Complementares (Restrições Alimentares)
-- Plataforma da III Sessão Bienal da Conferência Distrital da Juventude de Luanda
--
-- ALTERAÇÕES (100% NÃO DESTRUTIVAS):
--   1. Adiciona a coluna anulável `dietary_restrictions TEXT` na tabela
--      `public.registrations`, preservando intactos todos os registos existentes
--      (que passam a ter `NULL` nesta coluna).
--   2. Substitui a RPC `submit_public_registration` (removendo a sobrecarga de
--      19 parâmetros antes de criar a de 20 parâmetros) para aceitar opcionalmente
--      `p_dietary_restrictions TEXT DEFAULT NULL`, validar o limite de 500
--      caracteres e persistir `NULLIF(trim(p_dietary_restrictions), '')` preservando
--      acentos, pontuação e quebras de linha.
--   3. Mantém integralmente todas as regras das migrações anteriores (00010–00017),
--      incluindo não-geração de `registration_code`, ausência de `organizational_role`,
--      opcionalidade de `delegation_responsible` e privilégios exclusivos `service_role`.
-- ==============================================================================

BEGIN;

ALTER TABLE public.registrations
  ADD COLUMN IF NOT EXISTS dietary_restrictions TEXT;

COMMENT ON COLUMN public.registrations.dietary_restrictions IS
  'Restrições alimentares informadas opcionalmente pelo participante (máx. 500 caracteres). NULL quando não informado.';

-- Remove assinatura anterior (19 parâmetros) para evitar sobrecargas ambíguas no PostgREST
DROP FUNCTION IF EXISTS public.submit_public_registration(
  UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID
);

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
  p_organization_id UUID DEFAULT NULL,
  p_dietary_restrictions TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_capacity INT;
  v_is_open BOOLEAN;
  v_active_count INT;
  v_existing_id UUID;
  v_existing_submitted_at TIMESTAMPTZ;
  v_is_duplicate BOOLEAN := false;
  v_dup_id UUID := NULL;
  v_computed_age_group TEXT;
  v_clean_phone_digits TEXT;
  v_clean_email TEXT;
BEGIN
  IF p_idempotency_key IS NULL OR length(trim(p_idempotency_key)) < 8 OR length(trim(p_idempotency_key)) > 128 THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = 'P0014';
  END IF;

  -- A. Idempotência imediata de envio (rede / duplo clique) baseada em conference_id + idempotency_key
  SELECT id, submitted_at
  INTO v_existing_id, v_existing_submitted_at
  FROM public.registrations
  WHERE conference_id = p_conference_id
    AND idempotency_key = p_idempotency_key;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'status', 'idempotent_success',
      'submitted_at', v_existing_submitted_at,
      'message', 'Submissão já processada com sucesso anteriormente.'
    );
  END IF;

  -- B. Validação rigorosa server-side de todos os campos activos (anti-bypass)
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

  IF p_member_category IS NULL OR trim(p_member_category) NOT IN ('À Prova', 'Efectivo') THEN
    RAISE EXCEPTION 'INVALID_MEMBER_CATEGORY' USING ERRCODE = 'P0014';
  END IF;

  IF p_participant_category IS NULL OR trim(p_participant_category) NOT IN (
    'Delegado',
    'Comissão Organizadora'
  ) THEN
    RAISE EXCEPTION 'INVALID_PARTICIPANT_CATEGORY' USING ERRCODE = 'P0014';
  END IF;

  -- Responsável da Delegação é opcional; valida apenas o tamanho máximo quando preenchido
  IF p_delegation_responsible IS NOT NULL AND length(trim(p_delegation_responsible)) > 120 THEN
    RAISE EXCEPTION 'INVALID_DELEGATION_RESPONSIBLE' USING ERRCODE = 'P0014';
  END IF;

  -- Restrições Alimentares é opcional; valida apenas o tamanho máximo quando preenchido
  IF p_dietary_restrictions IS NOT NULL AND length(trim(p_dietary_restrictions)) > 500 THEN
    RAISE EXCEPTION 'INVALID_DIETARY_RESTRICTIONS' USING ERRCODE = 'P0014';
  END IF;

  -- C. Bloqueio pessimista da linha da conferência (impede race condition de vagas)
  SELECT capacity, registration_open
  INTO v_capacity, v_is_open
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

  -- F. Inserção persistente incluindo restrições alimentares opcionais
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
    dietary_restrictions,
    status,
    is_suspected_duplicate,
    duplicate_metadata,
    submitted_at
  ) VALUES (
    p_conference_id,
    trim(p_idempotency_key),
    NULL,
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
    NULL,
    NULL,
    trim(p_participant_category),
    NULLIF(trim(p_delegation_responsible), ''),
    NULLIF(trim(p_dietary_restrictions), ''),
    'pending',
    v_is_duplicate,
    CASE WHEN v_is_duplicate THEN jsonb_build_object('matched_registration_id', v_dup_id, 'reason', 'MATCHED_PHONE') ELSE NULL END,
    now()
  );

  RETURN jsonb_build_object(
    'status', 'created',
    'age_group', v_computed_age_group,
    'is_duplicate_flagged', v_is_duplicate,
    'submitted_at', now()
  );
END;
$$;

-- Garantir permissões exclusivas para service_role na RPC (20 parâmetros)
REVOKE EXECUTE ON FUNCTION public.submit_public_registration(
  UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_public_registration(
  UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, TEXT
) TO service_role;

COMMIT;

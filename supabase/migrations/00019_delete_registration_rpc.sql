-- ==============================================================================
-- Migração 00019: RPC Atómica para Eliminação Controlada de Inscrição (Superadmin)
-- Plataforma da III Sessão Bienal da Conferência Distrital da Juventude de Luanda
--
-- OBJECTIVOS DE SEGURANÇA E INTEGRIDADE:
--   1. Cria `public.delete_registration_permanently(p_registration_id, p_reason)`
--      como `SECURITY DEFINER` com `search_path = public, pg_temp`.
--   2. Restringe a execução exclusivamente a utilizadores activos com papel
--      `super_admin` (`public.current_user_has_role('super_admin')`).
--   3. Exige motivo fundamentado (3 a 300 caracteres) e regista um snapshot JSONB
--      completo em `public.audit_logs` antes da remoção física.
--   4. Bloqueia a eliminação caso existam registos dependentes em `accreditations`
--      ou `attendance_records` (`REGISTRATION_HAS_ACTIVITY` / P0015), preservando
--      a integridade referencial do evento.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.delete_registration_permanently(
  p_registration_id UUID,
  p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id UUID;
  v_conf_id UUID;
  v_reg_data JSONB;
  v_clean_reason TEXT;
BEGIN
  v_actor_id := auth.uid();

  -- A. Autorização estrita: apenas super_admin activo
  IF v_actor_id IS NULL OR NOT public.current_user_has_role('super_admin') THEN
    RAISE EXCEPTION 'FORBIDDEN_INSUFFICIENT_PERMISSIONS' USING ERRCODE = '42501';
  END IF;

  -- B. Motivo obrigatório para auditoria
  v_clean_reason := trim(coalesce(p_reason, ''));
  IF length(v_clean_reason) < 3 OR length(v_clean_reason) > 300 THEN
    RAISE EXCEPTION 'DELETE_REASON_REQUIRED' USING ERRCODE = 'P0014';
  END IF;

  -- C. Bloqueio da linha da inscrição e captura de snapshot integral
  SELECT r.conference_id, to_jsonb(r.*)
  INTO v_conf_id, v_reg_data
  FROM public.registrations r
  WHERE r.id = p_registration_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REGISTRATION_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  -- D. Protecção de integridade: impedir eliminação se já existir credenciamento ou presença
  IF EXISTS (
    SELECT 1 FROM public.accreditations a WHERE a.registration_id = p_registration_id
  ) OR EXISTS (
    SELECT 1 FROM public.attendance_records ar WHERE ar.registration_id = p_registration_id
  ) THEN
    RAISE EXCEPTION 'REGISTRATION_HAS_ACTIVITY' USING ERRCODE = 'P0015';
  END IF;

  -- E. Registo imutável em audit_logs antes da remoção
  INSERT INTO public.audit_logs (
    actor_user_id,
    conference_id,
    action,
    entity_type,
    entity_id,
    before_data,
    after_data,
    reason
  ) VALUES (
    v_actor_id,
    v_conf_id,
    'DELETE_REGISTRATION',
    'registrations',
    p_registration_id::text,
    v_reg_data,
    NULL,
    v_clean_reason
  );

  -- F. Eliminação física definitiva da inscrição
  DELETE FROM public.registrations
  WHERE id = p_registration_id;

  RETURN jsonb_build_object(
    'success', true,
    'deleted_registration_id', p_registration_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_registration_permanently(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_registration_permanently(UUID, TEXT) TO authenticated, service_role;

COMMIT;

-- ==============================================================================
-- Migração 00012: Correcção das políticas SELECT anónimas em conferences e organizations
-- Evita que queries anónimas avaliem `public.is_active_admin()` (revogada para anon na 00011).
-- ==============================================================================

BEGIN;

DROP POLICY IF EXISTS "Public pode ler conferência aberta" ON public.conferences;
DROP POLICY IF EXISTS "Anon pode ler conferência aberta" ON public.conferences;
DROP POLICY IF EXISTS "Autenticado pode ler conferência aberta ou admin" ON public.conferences;

CREATE POLICY "Anon pode ler conferência aberta"
ON public.conferences FOR SELECT
TO anon
USING (registration_open = true);

CREATE POLICY "Autenticado pode ler conferência aberta ou admin"
ON public.conferences FOR SELECT
TO authenticated
USING (registration_open = true OR public.is_active_admin());

DROP POLICY IF EXISTS "Leitura de organizações ativas" ON public.organizations;
DROP POLICY IF EXISTS "Anon pode ler organizações ativas" ON public.organizations;
DROP POLICY IF EXISTS "Autenticado pode ler organizações ativas ou admin" ON public.organizations;

CREATE POLICY "Anon pode ler organizações ativas"
ON public.organizations FOR SELECT
TO anon
USING (is_active = true);

CREATE POLICY "Autenticado pode ler organizações ativas ou admin"
ON public.organizations FOR SELECT
TO authenticated
USING (is_active = true OR public.is_active_admin());

COMMIT;

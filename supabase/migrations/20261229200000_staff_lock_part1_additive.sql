-- 모바일진단서 잠그기 1단계 = 더하기만 (2026-12-29 준비, 아직 적용 안 함)
-- 지금 화면·환자 링크에 영향 없음: 허락 계정 표, 환자용 함수 2개, 트리거 search_path.
-- 이 뒤: 직원 계정 만들고 dental_staff 에 넣기 → 새 화면 배포 → 직원 로그인 확인 → 2단계.
begin;
-- 1) 허락된 직원 계정 표 (관리자=secret 키만 고친다. 가입이 열려 있어 「로그인했다」만으로는 통과시키지 않는다)
create table if not exists public.dental_staff (
  user_id uuid primary key references auth.users(id) on delete cascade,
  label text,
  created_at timestamptz not null default now()
);
alter table public.dental_staff enable row level security;
revoke all on public.dental_staff from anon, authenticated;
grant select, insert, update, delete on public.dental_staff to service_role;   -- 계정 등록 도구·덴트웹 함수용

create or replace function public.is_dental_staff()
returns boolean language sql stable security definer set search_path = ''
as $$ select exists (select 1 from public.dental_staff s where s.user_id = auth.uid()) $$;
revoke all on function public.is_dental_staff() from public, anon;
grant execute on function public.is_dental_staff() to authenticated;

-- 3) 환자 화면: 표 대신 함수 두 개 (만료 안 된 것, 환자에게 보이는 칸만)
create or replace function public.get_patient_report(p_id uuid)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  r record;
  v_cases jsonb;
  v_strengths jsonb;
begin
  select d.patient_name, d.consult_date, d.expires_at, d.sections, d.photos,
         coalesce(d.selected_case_ids, '[]'::jsonb) as case_ids,
         coalesce(d.selected_strength_ids, '[]'::jsonb) as strength_ids
    into r from public.dental_reports d where d.id = p_id;
  if not found then return null; end if;
  if r.expires_at is null or r.expires_at < pg_catalog.now() then return jsonb_build_object('expired', true); end if;

  -- 시트 도입 전 저장된 케이스(호환용)·장점 카드 중 이 진단서가 고른 것만
  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_cases
    from public.clinic_settings s, jsonb_array_elements(coalesce(s.value->'items', '[]'::jsonb)) e
   where s.id = 'treatment_cases' and r.case_ids ? (e->>'id');
  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_strengths
    from public.clinic_settings s, jsonb_array_elements(coalesce(s.value->'items', '[]'::jsonb)) e
   where s.id = 'strength_cards' and r.strength_ids ? (e->>'id');

  return jsonb_build_object(
    'expired', false,
    'patient_name', r.patient_name, 'consult_date', r.consult_date, 'expires_at', r.expires_at,
    'sections', r.sections, 'photos', r.photos,
    'selected_case_ids', r.case_ids, 'selected_strength_ids', r.strength_ids,
    'legacy_cases', v_cases, 'strengths', v_strengths);
end $$;

create or replace function public.resolve_short_code(p_code text)
returns uuid language sql stable security definer set search_path = ''
as $$ select d.id from public.dental_reports d where d.short_code = p_code and length(p_code) between 4 and 16 limit 1 $$;

revoke all on function public.get_patient_report(uuid) from public;
revoke all on function public.resolve_short_code(text) from public;
grant execute on function public.get_patient_report(uuid) to anon, authenticated;
grant execute on function public.resolve_short_code(text) to anon, authenticated;

-- 5) 트리거 함수 search_path 고정 (본문은 now() 뿐)
alter function public.dental_reports_touch_updated_at() set search_path = '';

commit;

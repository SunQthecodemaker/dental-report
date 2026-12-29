-- 모바일진단서 잠그기 2단계 = 잠그기 (1단계 + 새 화면 배포 + 직원 로그인 확인 뒤에)
-- 되돌리기 = NAS 프로젝트 .claude/memory/knowledge/supabase-보안-백업-20261229-원래정의.sql (아래 「되돌릴 때 추가」 먼저)
begin;
-- 2) 표 5개: 기존 정책 전부 지우고 「허락된 직원만」
drop policy if exists dental_reports_all on public.dental_reports;
drop policy if exists dental_reports_anon_insert on public.dental_reports;
drop policy if exists dental_reports_anon_update on public.dental_reports;
drop policy if exists dental_reports_public_read on public.dental_reports;
drop policy if exists "공개 리포트 읽기" on public.dental_reports;
drop policy if exists "리포트 삽입" on public.dental_reports;
drop policy if exists open_all on public.ai_jobs;
drop policy if exists ai_jobs_insert_anon on public.ai_jobs;
drop policy if exists ai_jobs_select_recent on public.ai_jobs;
drop policy if exists open_all on public.edit_learning_logs;
drop policy if exists edit_learning_logs_insert on public.edit_learning_logs;
drop policy if exists edit_learning_logs_select on public.edit_learning_logs;
drop policy if exists "교정사례 삽입" on public.charting_corrections;
drop policy if exists "교정사례 읽기" on public.charting_corrections;
drop policy if exists "설정 수정" on public.clinic_settings;
drop policy if exists "설정 쓰기" on public.clinic_settings;
drop policy if exists "설정 읽기" on public.clinic_settings;

alter table public.dental_reports enable row level security;
alter table public.ai_jobs enable row level security;
alter table public.edit_learning_logs enable row level security;
alter table public.charting_corrections enable row level security;
alter table public.clinic_settings enable row level security;

revoke all on public.dental_reports, public.ai_jobs, public.edit_learning_logs,
  public.charting_corrections, public.clinic_settings from anon, authenticated;

-- 앱이 실제로 하는 동작만 (2026-12-29 코드 전수 확인)
grant select, insert, update, delete on public.dental_reports to authenticated;      -- 목록 삭제 버튼 사용
grant select, insert on public.ai_jobs to authenticated;                             -- 고치기는 워커(secret)만
grant select, insert on public.edit_learning_logs to authenticated;
grant select, insert, update on public.charting_corrections to authenticated;
grant select, insert, update on public.clinic_settings to authenticated;             -- upsert = insert+update

create policy staff_all on public.dental_reports for all to authenticated
  using ((select public.is_dental_staff())) with check ((select public.is_dental_staff()));
create policy staff_select on public.ai_jobs for select to authenticated using ((select public.is_dental_staff()));
create policy staff_insert on public.ai_jobs for insert to authenticated with check ((select public.is_dental_staff()));
create policy staff_select on public.edit_learning_logs for select to authenticated using ((select public.is_dental_staff()));
create policy staff_insert on public.edit_learning_logs for insert to authenticated with check ((select public.is_dental_staff()));
create policy staff_all on public.charting_corrections for all to authenticated
  using ((select public.is_dental_staff())) with check ((select public.is_dental_staff()));
create policy staff_all on public.clinic_settings for all to authenticated
  using ((select public.is_dental_staff())) with check ((select public.is_dental_staff()));

-- 4) 보관함 dental-reports: 목록 보기 없앰, 올리기는 허락된 직원만. 공개 주소로 사진 보기는 그대로(버킷 public 유지)
drop policy if exists "dental-reports 공개 읽기" on storage.objects;
drop policy if exists "dental-reports 업로드" on storage.objects;
create policy "dental-reports 직원 업로드" on storage.objects for insert to authenticated
  with check (bucket_id = 'dental-reports' and (select public.is_dental_staff()));

-- 남은 다른 허용 정책이 있으면(OR 로 합쳐져 잠금이 풀림) 통째로 취소
do $$
declare n int;
begin
  select count(*) into n from pg_policies
   where schemaname = 'public'
     and tablename in ('dental_reports','ai_jobs','edit_learning_logs','charting_corrections','clinic_settings')
     and policyname not in ('staff_all','staff_select','staff_insert');
  if n > 0 then raise exception '모바일진단서 표에 예상 밖 정책 % 개 — 중단', n; end if;
  select count(*) into n from pg_policies
   where schemaname = 'storage' and tablename = 'objects'
     and (coalesce(qual,'') || coalesce(with_check,'')) like '%dental-reports%'
     and policyname <> 'dental-reports 직원 업로드';
  if n > 0 then raise exception 'dental-reports 보관함에 예상 밖 정책 % 개 — 중단', n; end if;
end $$;

commit;

-- 되돌릴 때 추가 (원래정의.sql 실행 전에):
--   drop policy if exists staff_all on public.dental_reports; drop policy if exists staff_select on public.ai_jobs;
--   drop policy if exists staff_insert on public.ai_jobs; drop policy if exists staff_select on public.edit_learning_logs;
--   drop policy if exists staff_insert on public.edit_learning_logs; drop policy if exists staff_all on public.charting_corrections;
--   drop policy if exists staff_all on public.clinic_settings; drop policy if exists "dental-reports 직원 업로드" on storage.objects;
--   (함수 get_patient_report·resolve_short_code·is_dental_staff 와 표 dental_staff 는 남겨도 해 없음)

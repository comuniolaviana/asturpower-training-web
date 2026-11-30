-- Separate backend for automatic Garmin uploads. Existing browser imports stay on Supabase.
alter table public.garmin_api_files add column storage_backend text not null default 'supabase' check(storage_backend in ('supabase','r2'));
alter table public.garmin_original_archives add column storage_backend text not null default 'supabase' check(storage_backend in ('supabase','r2'));
alter table public.garmin_activity_series add column storage_backend text not null default 'supabase' check(storage_backend in ('supabase','r2'));
create table public.activity_r2_objects (
 object_key text primary key, byte_size integer not null check(byte_size between 1 and 4194304), verified boolean not null default false
);
create table public.activity_r2_usage (
 month date primary key, reads bigint not null default 0, writes bigint not null default 0
);
alter table public.activity_r2_objects enable row level security;
alter table public.activity_r2_usage enable row level security;
revoke all on public.activity_r2_objects,public.activity_r2_usage from public,anon,authenticated;
grant select,insert,update on public.activity_r2_objects,public.activity_r2_usage to service_role;
-- Count uncertain writes conservatively and never release storage merely because a request failed.
create function public.reserve_activity_r2(p_operation text,p_key text,p_bytes integer) returns boolean language plpgsql security invoker set search_path='' as $$
declare m date:=date_trunc('month',now() at time zone 'UTC')::date; existing integer;
begin
 if p_operation not in ('read','write') or p_key !~ '^(originals|series)/[0-9a-f/-]+[.](bin|gz)$' or length(p_key)>250 then return false;end if;
 perform pg_catalog.pg_advisory_xact_lock(681026116);
 insert into public.activity_r2_usage(month) values(m) on conflict do nothing;
 select byte_size into existing from public.activity_r2_objects where object_key=p_key;
 if p_operation='read' then
  if existing is null then return false;end if;
  update public.activity_r2_usage set reads=reads+1 where month=m and reads<8000000;
  return found;
 end if;
 if p_bytes not between 1 and 4194304 or (existing is not null and existing<>p_bytes) then return false;end if;
 if existing is null and (select coalesce(sum(byte_size),0) from public.activity_r2_objects)+p_bytes>8000000000 then return false;end if;
 update public.activity_r2_usage set writes=writes+1 where month=m and writes<800000;
 if not found then return false;end if;
 insert into public.activity_r2_objects(object_key,byte_size) values(p_key,p_bytes) on conflict do nothing;
 return true;
end $$;
create function public.verify_activity_r2(p_key text,p_bytes integer) returns void language sql security invoker set search_path='' as $$
 update public.activity_r2_objects set verified=true where object_key=p_key and byte_size=p_bytes;
$$;
create function public.start_garmin_api_file_r2(p_owner uuid,p_user_id text,p_external_id text,p_callback_sha text,p_format text,p_received_at timestamptz,p_summary jsonb)
 returns jsonb language plpgsql security invoker set search_path='' as $$
declare job public.garmin_api_files;used bigint;
begin
 if not exists(select 1 from public.garmin_connections c where c.athlete_id=p_owner and c.garmin_user_id=p_user_id and c.connected_at<=p_received_at and 'ACTIVITY_EXPORT'=any(c.permissions)) then return jsonb_build_object('download',false,'status','disconnected');end if;
 perform pg_catalog.pg_advisory_xact_lock(681026116);
 select * into job from public.garmin_api_files where athlete_id=p_owner and external_id=p_external_id and (callback_sha=p_callback_sha or status in ('downloading','uploading','stored','processing','ready')) order by created_at limit 1;
 if found then return jsonb_build_object('download',false,'id',job.id,'status',job.status);end if;
 select coalesce(sum(byte_size),0) into used from public.activity_r2_objects;
 used:=used+coalesce((select sum(reserved_bytes) from public.garmin_api_files where storage_backend='r2' and status in ('downloading','uploading','stored','processing')),0);
 if used+56623104>8000000000 then raise exception 'api_file_storage_budget_exceeded';end if;
 if exists(select 1 from public.activity_r2_usage where month=date_trunc('month',now() at time zone 'UTC')::date and (writes>799960 or reads>7999960)) then raise exception 'api_file_storage_budget_exceeded';end if;
 insert into public.garmin_api_files(athlete_id,external_id,garmin_user_id,callback_sha,source_format,summary,received_at,status,storage_backend) values(p_owner,p_external_id,p_user_id,p_callback_sha,p_format,p_summary,p_received_at,'downloading','r2') returning * into job;
 return jsonb_build_object('download',true,'id',job.id,'status',job.status);
end $$;
-- Keep manifest validation from the existing RPC; mark only new R2 archives.
create function public.stage_garmin_api_original_r2(p_job uuid,p_manifest jsonb) returns void language plpgsql security invoker set search_path='' as $$
declare j public.garmin_api_files;a public.garmin_original_archives;
begin
 select * into strict j from public.garmin_api_files where id=p_job and storage_backend='r2' for update;
 select * into a from public.garmin_original_archives where owner_id=j.athlete_id and archive_id=p_manifest->>'archive_id';
 if found and a.storage_backend<>'r2' then raise exception 'archive_backend_conflict';end if;
 perform public.stage_garmin_api_original(p_job,p_manifest);
 update public.garmin_original_archives set storage_backend='r2' where owner_id=j.athlete_id and archive_id=p_manifest->>'archive_id';
end $$;
create or replace function public.finish_garmin_api_original(p_job uuid) returns void language plpgsql security invoker set search_path='' as $$
declare j public.garmin_api_files;a public.garmin_original_archives;
begin
 select * into strict j from public.garmin_api_files where id=p_job for update;
 if j.status<>'uploading' then return;end if;
 select * into strict a from public.garmin_original_archives where owner_id=j.athlete_id and archive_id=j.archive_id;
 if j.storage_backend<>a.storage_backend then raise exception 'archive_backend_conflict';end if;
 if j.storage_backend='r2' then
  if exists(select 1 from jsonb_array_elements(a.chunks) with ordinality c(value,n) where not exists(select 1 from public.activity_r2_objects o where o.object_key='originals/'||j.athlete_id::text||'/'||a.archive_id||'/'||lpad((c.n-1)::text,6,'0')||'-'||(c.value->>'sha256')||'.bin' and o.byte_size=(c.value->>'size')::integer and o.verified)) then raise exception 'original_upload_incomplete';end if;
 else
  if exists(select 1 from jsonb_array_elements(a.chunks) with ordinality c(value,n) where not exists(select 1 from storage.objects o where o.bucket_id='garmin-originals' and o.name=j.athlete_id::text||'/'||a.archive_id||'/'||lpad((c.n-1)::text,6,'0')||'-'||(c.value->>'sha256')||'.bin' and o.metadata->>'size'=c.value->>'size')) then raise exception 'original_upload_incomplete';end if;
 end if;
 update public.garmin_original_archives set status='ready',completed_at=now() where owner_id=j.athlete_id and archive_id=j.archive_id;
 update public.garmin_api_files set status='stored',updated_at=now() where id=j.id;
 perform public.dispatch_garmin_api_file(j.id);
end $$;
revoke all on function public.reserve_activity_r2(text,text,integer),public.verify_activity_r2(text,integer),public.start_garmin_api_file_r2(uuid,text,text,text,text,timestamptz,jsonb),public.stage_garmin_api_original_r2(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.reserve_activity_r2(text,text,integer),public.verify_activity_r2(text,integer),public.start_garmin_api_file_r2(uuid,text,text,text,text,timestamptz,jsonb),public.stage_garmin_api_original_r2(uuid,jsonb) to service_role;
grant select(storage_backend) on public.garmin_original_archives,public.garmin_activity_series to authenticated;

-- Manual imports reserve all bytes under the same R2 lock as automatic reception.
-- Existing Supabase originals/series remain readable; new reservations use R2.
CREATE OR REPLACE FUNCTION asturpower_private.reserve_garmin_original(p_archive_id text, p_filename text, p_byte_size bigint, p_chunks jsonb, p_consent boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare actor uuid:=auth.uid(); prior public.garmin_original_archives; total bigint; pieces integer;
begin
 if actor is null or not exists(select 1 from public.user_roles where user_id=actor and role='athlete') then
  raise exception 'athlete_required' using errcode='42501';
 end if;
 if p_consent is distinct from true then raise exception 'original_consent_required' using errcode='22023'; end if;
 if p_archive_id is null or p_archive_id !~ '^[a-f0-9]{64}$' or p_filename is null
  or char_length(p_filename) not between 1 and 255 or p_byte_size is null
  or p_byte_size not between 1 and 838860800 or p_chunks is null or jsonb_typeof(p_chunks)<>'array'
  or octet_length(p_chunks::text)>32768 then
  raise exception 'invalid_original_manifest' using errcode='22023';
 end if;
 pieces:=jsonb_array_length(p_chunks);
 if pieces not between 1 and 200 then raise exception 'invalid_original_manifest' using errcode='22023'; end if;
 if exists(select 1 from jsonb_array_elements(p_chunks) with ordinality c(value,n)
   where jsonb_typeof(value)<>'object' or value->>'sha256' is null or value->>'sha256' !~ '^[a-f0-9]{64}$'
    or jsonb_typeof(value->'size') is distinct from 'number'
    or coalesce(value->>'size','') !~ '^[0-9]{1,7}$') then
  raise exception 'invalid_original_manifest' using errcode='22023';
 end if;
 if exists(select 1 from jsonb_array_elements(p_chunks) with ordinality c(value,n)
   where (value->>'size')::bigint not between 1 and 4194304
    or (n<pieces and (value->>'size')::bigint<>4194304))
  or (select sum((value->>'size')::bigint) from jsonb_array_elements(p_chunks))<>p_byte_size then
  raise exception 'invalid_original_manifest' using errcode='22023';
 end if;
 perform pg_catalog.pg_advisory_xact_lock(681026116);
 select * into prior from public.garmin_original_archives where owner_id=actor and archive_id=p_archive_id;
 if found then
  if prior.byte_size<>p_byte_size or prior.chunks<>p_chunks then raise exception 'original_manifest_conflict' using errcode='22023'; end if;
  return jsonb_build_object('archive_id',prior.archive_id,'status',prior.status,'byte_size',prior.byte_size,'storage_backend',prior.storage_backend);
 end if;
 select coalesce(sum(byte_size),0) into total from public.activity_r2_objects;
 total:=total+coalesce((select sum(reserved_bytes) from public.garmin_api_files where storage_backend='r2' and status in ('downloading','uploading','stored','processing')),0);
 if total+p_byte_size>8000000000 then raise exception 'original_storage_budget_exceeded' using errcode='54000';end if;
 insert into public.garmin_original_archives(owner_id,archive_id,filename,byte_size,chunks,storage_backend)
 values(actor,p_archive_id,p_filename,p_byte_size,p_chunks,'r2');
 insert into public.activity_r2_objects(object_key,byte_size)
 select 'originals/'||actor::text||'/'||p_archive_id||'/'||lpad((n-1)::text,6,'0')||'-'||(value->>'sha256')||'.bin',(value->>'size')::integer
 from jsonb_array_elements(p_chunks) with ordinality c(value,n) on conflict do nothing;
 return jsonb_build_object('archive_id',p_archive_id,'status','uploading','byte_size',p_byte_size,'storage_backend','r2');
end; $function$;

CREATE OR REPLACE FUNCTION asturpower_private.reserve_activity_series(p_activity_id uuid, p_sha text, p_bytes integer)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare actor uuid:=auth.uid(); prior public.garmin_activity_series; total bigint;
begin
 if actor is null or not exists(select 1 from public.garmin_fit_analysis where athlete_id=actor and activity_id=p_activity_id) then raise exception 'owned_fit_required' using errcode='42501'; end if;
 if p_sha is null or p_sha !~ '^[a-f0-9]{64}$' or p_bytes is null or p_bytes not between 1 and 4194304 then raise exception 'invalid_series_manifest'; end if;
 perform pg_catalog.pg_advisory_xact_lock(681026116);
 select * into prior from public.garmin_activity_series where athlete_id=actor and activity_id=p_activity_id;
 if found then
  if prior.sha256<>p_sha or prior.byte_size<>p_bytes then raise exception 'series_manifest_conflict'; end if;
 else
  select coalesce(sum(byte_size),0) into total from public.activity_r2_objects;
  total:=total+coalesce((select sum(reserved_bytes) from public.garmin_api_files where storage_backend='r2' and status in ('downloading','uploading','stored','processing')),0);
  if total+p_bytes>8000000000 then raise exception 'series_storage_budget_exceeded' using errcode='54000';end if;
  insert into public.garmin_activity_series(athlete_id,activity_id,sha256,byte_size,storage_backend) values(actor,p_activity_id,p_sha,p_bytes,'r2') returning * into prior;
  insert into public.activity_r2_objects(object_key,byte_size) values('series/'||actor::text||'/'||p_activity_id::text||'/'||p_sha||'.gz',p_bytes) on conflict do nothing;
 end if;
 return (case when prior.storage_backend='r2' then 'r2:' else '' end)||actor::text||'/'||p_activity_id::text||'/'||p_sha||'.gz';
end; $function$;

CREATE OR REPLACE FUNCTION asturpower_private.complete_garmin_original(p_archive_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare actor uuid:=auth.uid(); item public.garmin_original_archives;
begin
 if actor is null then raise exception 'athlete_required' using errcode='42501'; end if;
 select * into item from public.garmin_original_archives where owner_id=actor and archive_id=p_archive_id for update;
 if not found then raise exception 'original_not_found' using errcode='42501'; end if;
 if item.storage_backend='r2' then
  if exists(select 1 from jsonb_array_elements(item.chunks) with ordinality c(value,n) where not exists(select 1 from public.activity_r2_objects o where o.object_key='originals/'||actor::text||'/'||item.archive_id||'/'||lpad((n-1)::text,6,'0')||'-'||(value->>'sha256')||'.bin' and o.byte_size=(value->>'size')::integer and o.verified)) then raise exception 'original_upload_incomplete';end if;
 else
 if exists(select 1 from jsonb_array_elements(item.chunks) with ordinality c(value,n)
  where not exists(select 1 from storage.objects o where o.bucket_id='garmin-originals'
   and o.name=actor::text||'/'||item.archive_id||'/'||lpad((n-1)::text,6,'0')||'-'||(value->>'sha256')||'.bin'
   and o.metadata->>'size'=(value->>'size'))) then
  raise exception 'original_upload_incomplete' using errcode='22023';
 end if;
 end if;
 update public.garmin_original_archives set status='ready',completed_at=coalesce(completed_at,now())
  where owner_id=actor and archive_id=p_archive_id;
 return jsonb_build_object('archive_id',p_archive_id,'status','ready','byte_size',item.byte_size);
end; $function$
;

CREATE OR REPLACE FUNCTION asturpower_private.complete_activity_series(p_activity_id uuid, p_sha text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare actor uuid:=auth.uid(); s public.garmin_activity_series;
begin
 if actor is null then raise exception 'owned_fit_required' using errcode='42501'; end if;
 select * into s from public.garmin_activity_series where athlete_id=actor and activity_id=p_activity_id and sha256=p_sha for update;
 if not found then raise exception 'series_not_found'; end if;
 if s.storage_backend='r2' then
  if not exists(select 1 from public.activity_r2_objects o where o.object_key='series/'||actor::text||'/'||p_activity_id::text||'/'||p_sha||'.gz' and o.byte_size=s.byte_size and o.verified) then raise exception 'series_upload_incomplete';end if;
 else
 if not exists(select 1 from storage.objects where bucket_id='garmin-sports-series' and name=actor::text||'/'||p_activity_id::text||'/'||p_sha||'.gz' and metadata->>'size'=s.byte_size::text) then raise exception 'series_upload_incomplete'; end if;
 end if;
 update public.garmin_activity_series set status='ready' where athlete_id=actor and activity_id=p_activity_id;
end; $function$
;

-- Stale browser clients must not accidentally upload an R2 reservation to the old bucket.
alter policy garmin_originals_reserved_insert on storage.objects with check(
 bucket_id='garmin-originals' and split_part(name,'/',1)=(select auth.uid())::text
 and exists(select 1 from public.garmin_original_archives a,jsonb_array_elements(a.chunks) with ordinality c(value,n)
 where a.owner_id=(select auth.uid()) and a.status='uploading' and a.storage_backend='supabase'
 and name=a.owner_id::text||'/'||a.archive_id||'/'||lpad((n-1)::text,6,'0')||'-'||(value->>'sha256')||'.bin'
 ));
alter policy sports_series_reserved_upload on storage.objects with check(
 bucket_id='garmin-sports-series' and exists(select 1 from public.garmin_activity_series s
 where s.athlete_id=(select auth.uid()) and s.status='uploading' and s.storage_backend='supabase' and name=s.athlete_id::text||'/'||s.activity_id::text||'/'||s.sha256||'.gz'));

-- Prevent a parallel manual import from taking space that a Garmin callback
-- has already reserved: account for all original chunks before reducing the job reservation.
create or replace function public.stage_garmin_api_original_r2(p_job uuid,p_manifest jsonb) returns void language plpgsql security invoker set search_path='' as $$
declare j public.garmin_api_files;a public.garmin_original_archives;
begin
 perform pg_catalog.pg_advisory_xact_lock(681026116);
 select * into strict j from public.garmin_api_files where id=p_job and storage_backend='r2' for update;
 select * into a from public.garmin_original_archives where owner_id=j.athlete_id and archive_id=p_manifest->>'archive_id';
 if found and (a.storage_backend<>'r2' or a.chunks<>p_manifest->'chunks' or a.byte_size<>(p_manifest->>'byte_size')::bigint) then raise exception 'archive_backend_conflict';end if;
 perform public.stage_garmin_api_original(p_job,p_manifest);
 update public.garmin_original_archives set storage_backend='r2' where owner_id=j.athlete_id and archive_id=p_manifest->>'archive_id';
 insert into public.activity_r2_objects(object_key,byte_size)
 select 'originals/'||j.athlete_id::text||'/'||(p_manifest->>'archive_id')||'/'||lpad((n-1)::text,6,'0')||'-'||(value->>'sha256')||'.bin',(value->>'size')::integer
 from jsonb_array_elements(p_manifest->'chunks') with ordinality c(value,n) on conflict do nothing;
end $$;

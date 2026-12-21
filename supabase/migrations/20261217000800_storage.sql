-- storage.rules ported to Supabase Storage. One private bucket, "uploads",
-- keeps Firebase's paths (serviceJobs/<id>/diagnosis/..., claims/<uid>/...),
-- so the pages and the stored links keep their shape.
-- Each path's rule is a SQL function, used by the policies on storage.objects:
--   app.storage_read(path)
--   app.storage_write(op, path, size, mime)   op: create | update | delete
-- The bucket also caps size (10 MB) and type (images, PDF) on its own, so
-- the limits hold even if Storage checks a policy before it knows the file's
-- size and type (metadata empty): the per-path checks below then pass, and
-- the bucket limits still apply.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('uploads', 'uploads', false, 10 * 1024 * 1024, array['image/*', 'application/pdf'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Field of a document, '' when the document or field is missing
-- (Firestore's data.get(field, '')).
create or replace function app.doc_field(collection text, doc_id text, field text) returns text
language sql stable as $$ select coalesce(app.doc(collection, doc_id) ->> field, '') $$;

create or replace function app.ok_image(size bigint, mime text) returns boolean
language sql immutable as $$ select coalesce(size < 10 * 1024 * 1024, true) and coalesce(mime like 'image/%', true) $$;

create or replace function app.ok_image_or_pdf(size bigint, mime text) returns boolean
language sql immutable as $$
  select coalesce(size < 10 * 1024 * 1024, true) and coalesce(mime like 'image/%' or mime = 'application/pdf', true)
$$;

create or replace function app.storage_read(path text) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare p text[] := string_to_array(path, '/'); n int := coalesce(array_length(p, 1), 0); me text := app.uid();
begin
  if n >= 4 and p[1] = 'serviceJobs' and p[3] = 'diagnosis' then
    return app.is_admin() or (app.is_signed_in() and (app.doc_field('serviceJobs', p[2], 'technicianUid') = me
                                                      or app.doc_field('serviceJobs', p[2], 'serviceCenterUid') = me));
  elsif n >= 3 and p[1] = 'products' then
    return true;
  elsif n >= 4 and p[1] = 'spareRequests' and p[3] = 'docket' then
    return app.is_admin() or (app.is_signed_in() and app.doc_field('spareRequests', p[2], 'requestedByUid') = me);
  elsif n >= 3 and p[1] = 'spareParts' then
    return app.is_staff();
  elsif n >= 4 and p[1] = 'centerRequests' and p[3] = 'attachments' then
    return app.is_admin() or (app.is_signed_in() and (app.doc_field('centerRequests', p[2], 'serviceCenterUid') = me
                                                      or app.doc_field('centerRequests', p[2], 'technicianUid') = me));
  elsif n = 4 and p[1] = 'closeSignatures' then
    return app.is_admin() or (app.is_signed_in() and p[2] in ('centerRequests', 'serviceJobs')
      and (app.doc_field(p[2], p[3], 'serviceCenterUid') = me or app.doc_field(p[2], p[3], 'technicianUid') = me));
  elsif n >= 4 and p[1] = 'serviceCenterProfiles' and p[3] = 'documents' then
    return app.is_admin() or (app.is_signed_in() and me = p[2]);
  elsif n >= 4 and p[1] = 'centerTechnicians' and p[3] = 'documents' then
    return app.is_admin() or (app.is_signed_in() and (app.doc('centerTechnicians', p[2]) ->> 'serviceCenterUid' = me
                                                      or app.doc('centerTechnicians', p[2]) ->> 'technicianUid' = me));
  elsif n >= 3 and p[1] = 'claims' then
    return app.is_admin() or (app.is_signed_in() and me = p[2]);
  end if;
  return false;
end $$;

create or replace function app.storage_write(op text, path text, size bigint, mime text) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare p text[] := string_to_array(path, '/'); n int := coalesce(array_length(p, 1), 0); me text := app.uid();
begin
  if n >= 4 and p[1] = 'serviceJobs' and p[3] = 'diagnosis' then
    -- Photos are added, never overwritten.
    if op = 'create' then
      return (app.is_admin() or (app.is_signed_in() and app.doc('serviceJobs', p[2]) ->> 'technicianUid' = me)) and app.ok_image(size, mime);
    end if;
    return op = 'delete' and app.is_admin();
  elsif n >= 3 and p[1] = 'products' then
    return app.is_admin() and (op = 'delete' or app.ok_image(size, mime));
  elsif n >= 4 and p[1] = 'spareRequests' and p[3] = 'docket' then
    return app.is_admin() and (op = 'delete' or app.ok_image_or_pdf(size, mime));
  elsif n >= 3 and p[1] = 'spareParts' then
    return app.is_admin() and (op = 'delete' or app.ok_image(size, mime));
  elsif n >= 4 and p[1] = 'centerRequests' and p[3] = 'attachments' then
    if op = 'create' then
      -- The ticket may not exist yet for its first attachment.
      return app.is_staff() and app.ok_image_or_pdf(size, mime)
        and (app.is_admin() or not app.doc_exists('centerRequests', p[2])
             or app.doc_field('centerRequests', p[2], 'serviceCenterUid') = me
             or app.doc_field('centerRequests', p[2], 'technicianUid') = me);
    end if;
    return op = 'delete' and app.is_admin();
  elsif n = 4 and p[1] = 'closeSignatures' then
    if op = 'create' then
      return app.is_signed_in() and p[2] in ('centerRequests', 'serviceJobs')
        and coalesce(size < 512 * 1024, true) and coalesce(mime = 'image/png', true)
        and (app.doc_field(p[2], p[3], 'serviceCenterUid') = me or app.doc_field(p[2], p[3], 'technicianUid') = me);
    end if;
    return op = 'delete' and app.is_admin();
  elsif n >= 4 and p[1] = 'serviceCenterProfiles' and p[3] = 'documents' then
    if op = 'create' then
      return (app.is_admin() or (app.is_signed_in() and me = p[2])) and app.ok_image_or_pdf(size, mime);
    end if;
    return op = 'delete' and app.is_admin();
  elsif n >= 4 and p[1] = 'centerTechnicians' and p[3] = 'documents' then
    if op = 'create' then
      return (app.is_admin() or (app.is_signed_in() and (app.doc('centerTechnicians', p[2]) ->> 'serviceCenterUid' = me
                                                       or app.doc('centerTechnicians', p[2]) ->> 'technicianUid' = me)))
        and app.ok_image_or_pdf(size, mime);
    end if;
    return op = 'delete' and app.is_admin();
  elsif n >= 3 and p[1] = 'claims' then
    return op = 'create' and app.is_signed_in() and me = p[2] and app.ok_image_or_pdf(size, mime);
  end if;
  return false;
end $$;

grant execute on function app.storage_read(text), app.storage_write(text, text, bigint, text) to anon, authenticated;

drop policy if exists crm_uploads_read on storage.objects;
drop policy if exists crm_uploads_create on storage.objects;
drop policy if exists crm_uploads_update on storage.objects;
drop policy if exists crm_uploads_delete on storage.objects;

create policy crm_uploads_read on storage.objects for select to anon, authenticated
  using (bucket_id = 'uploads' and app.storage_read(name));
create policy crm_uploads_create on storage.objects for insert to anon, authenticated
  with check (bucket_id = 'uploads' and app.storage_write('create', name,
    nullif(metadata ->> 'size', '')::bigint, metadata ->> 'mimetype'));
-- Overwrite: only where storage.rules allowed "write" (not create-only paths).
create policy crm_uploads_update on storage.objects for update to anon, authenticated
  using (bucket_id = 'uploads' and app.storage_write('update', name, null, 'image/x'))
  with check (bucket_id = 'uploads' and app.storage_write('update', name,
    nullif(metadata ->> 'size', '')::bigint, coalesce(metadata ->> 'mimetype', 'image/x')));
create policy crm_uploads_delete on storage.objects for delete to anon, authenticated
  using (bucket_id = 'uploads' and app.storage_write('delete', name, null, null));

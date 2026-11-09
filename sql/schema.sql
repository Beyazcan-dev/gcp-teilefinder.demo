-- ============================================================================
-- GCP Teilefinder – Datenbank-Grundlagen für Anfragen, Chats, Kunden, Fahrzeuge
--
-- Ausführung: Supabase-Dashboard -> SQL Editor -> dieses Skript einfügen und
-- ausführen. Das Skript ist mehrfach ausführbar (idempotent).
--
-- Voraussetzung: public.profiles existiert bereits (siehe Auftrag) und RLS ist
-- dort aktiv. Für public.profiles wird hier lediglich eine zusätzliche
-- SELECT-Policy für Mitarbeiter ergänzt.
--
-- Hinweis: Der Express-Server arbeitet mit dem Service-Role-Key und umgeht RLS.
-- Die Policies hier schützen den direkten Zugriff über anon/authenticated
-- (z. B. falls später ein Client direkt mit Supabase spricht).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Rollenhilfe (SECURITY DEFINER, damit keine rekursive RLS-Prüfung entsteht)
-- ---------------------------------------------------------------------------
create or replace function public.ist_staff()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'staff'
  );
$$;

grant execute on function public.ist_staff() to authenticated;

-- ---------------------------------------------------------------------------
-- 2) profiles: Mitarbeiter dürfen alle Profile lesen (zusätzliche Policy)
-- ---------------------------------------------------------------------------
alter table public.profiles enable row level security;

drop policy if exists "profiles_select_self_or_staff" on public.profiles;
create policy "profiles_select_self_or_staff" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.ist_staff());

-- ---------------------------------------------------------------------------
-- 3) requests – Teileanfragen
-- ---------------------------------------------------------------------------
create table if not exists public.requests (
  id           uuid primary key default gen_random_uuid(),
  customer_id  uuid not null references public.profiles(id) on delete cascade,
  staff_id     uuid references public.profiles(id) on delete set null,
  status       text not null default 'neu'
               check (status in ('neu','in_bearbeitung','wartet_auf_kunde','abgeschlossen','abgebrochen')),
  title        text not null default '',
  vehicle_data jsonb not null default '{}'::jsonb,
  part_request jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists requests_customer_idx on public.requests (customer_id);
create index if not exists requests_staff_idx    on public.requests (staff_id);
create index if not exists requests_status_idx   on public.requests (status);
create index if not exists requests_created_idx  on public.requests (created_at desc);

-- ---------------------------------------------------------------------------
-- 4) messages – Nachrichten innerhalb einer Anfrage
-- ---------------------------------------------------------------------------
create table if not exists public.messages (
  id          uuid primary key default gen_random_uuid(),
  request_id  uuid not null references public.requests(id) on delete cascade,
  sender_role text not null check (sender_role in ('customer','staff')),
  sender_id   uuid references public.profiles(id) on delete set null,
  content     text not null default '',
  created_at  timestamptz not null default now()
);

create index if not exists messages_request_idx on public.messages (request_id, created_at);

-- ---------------------------------------------------------------------------
-- 5) request_events – Historie (Statuswechsel, Bearbeitung, Notizen)
--    request_id ist optional, damit auch kundenbezogene Ereignisse (z. B.
--    "Notiz hinzugefügt" oder "Fahrzeugdaten geändert") erfasst werden können.
-- ---------------------------------------------------------------------------
create table if not exists public.request_events (
  id          uuid primary key default gen_random_uuid(),
  request_id  uuid references public.requests(id) on delete cascade,
  customer_id uuid references public.profiles(id) on delete cascade,
  event_type  text not null,
  actor_id    uuid references public.profiles(id) on delete set null,
  details     jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  constraint request_events_bezug_check check (request_id is not null or customer_id is not null)
);

create index if not exists request_events_request_idx  on public.request_events (request_id, created_at desc);
create index if not exists request_events_customer_idx on public.request_events (customer_id, created_at desc);

-- Event-Typen (verbindliche Bezeichner):
--   anfrage_erstellt, fahrzeugdaten_geaendert, chat_nachricht,
--   status_geaendert, mitarbeiter_zugewiesen, notiz_hinzugefuegt

-- ---------------------------------------------------------------------------
-- 6) vehicles – Fahrzeuge eines Kunden
-- ---------------------------------------------------------------------------
create table if not exists public.vehicles (
  id                 uuid primary key default gen_random_uuid(),
  customer_id        uuid not null references public.profiles(id) on delete cascade,
  fin                text,
  hsn                text,
  tsn                text,
  make               text,
  model              text,
  variant            text,
  first_registration date,
  fuel_type          text,
  engine_power       text,
  engine_displacement text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create index if not exists vehicles_customer_idx on public.vehicles (customer_id);

-- ---------------------------------------------------------------------------
-- 7) customer_notes – interne Notizen zu einem Kunden
-- ---------------------------------------------------------------------------
create table if not exists public.customer_notes (
  id          uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.profiles(id) on delete cascade,
  author_id   uuid references public.profiles(id) on delete set null,
  content     text not null check (char_length(content) between 1 and 2000),
  created_at  timestamptz not null default now()
);

create index if not exists customer_notes_customer_idx on public.customer_notes (customer_id, created_at desc);

-- ---------------------------------------------------------------------------
-- 8) Trigger-Funktionen
-- ---------------------------------------------------------------------------

-- updated_at automatisch pflegen
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- Status darf nur von Mitarbeitern geändert werden (Kunden nicht).
create or replace function public.schuetze_statuswechsel()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status is distinct from old.status and not public.ist_staff() then
    raise exception 'Nur Mitarbeiter dürfen den Status einer Anfrage ändern.';
  end if;
  if new.staff_id is distinct from old.staff_id and not public.ist_staff() then
    raise exception 'Nur Mitarbeiter dürfen eine Anfrage zuweisen.';
  end if;
  return new;
end;
$$;

-- Historie: Anfrage erstellt
create or replace function public.log_request_created()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.request_events (request_id, customer_id, event_type, actor_id, details)
  values (new.id, new.customer_id, 'anfrage_erstellt', auth.uid(), jsonb_build_object('status', new.status));
  return new;
end;
$$;

-- Historie: Status geändert / Mitarbeiter zugewiesen
create or replace function public.log_request_updated()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status is distinct from old.status then
    insert into public.request_events (request_id, customer_id, event_type, actor_id, details)
    values (new.id, new.customer_id, 'status_geaendert', auth.uid(),
            jsonb_build_object('von', old.status, 'nach', new.status));
  end if;
  if new.staff_id is distinct from old.staff_id then
    insert into public.request_events (request_id, customer_id, event_type, actor_id, details)
    values (new.id, new.customer_id, 'mitarbeiter_zugewiesen', auth.uid(),
            jsonb_build_object('vorher', old.staff_id, 'nachher', new.staff_id));
  end if;
  return new;
end;
$$;

-- Historie: Chat-Nachricht gesendet
create or replace function public.log_message_created()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  kunde uuid;
begin
  select customer_id into kunde from public.requests where id = new.request_id;
  insert into public.request_events (request_id, customer_id, event_type, actor_id, details)
  values (new.request_id, kunde, 'chat_nachricht', new.sender_id,
          jsonb_build_object('sender_role', new.sender_role));
  return new;
end;
$$;

-- Historie: Fahrzeugdaten hinzugefügt oder geändert
-- Es wird bewusst KEINE FIN/VIN in die Historie geschrieben.
create or replace function public.log_vehicle_changed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  aktion text := case when tg_op = 'INSERT' then 'hinzugefuegt' else 'geaendert' end;
begin
  insert into public.request_events (request_id, customer_id, event_type, actor_id, details)
  values (null, new.customer_id, 'fahrzeugdaten_geaendert', auth.uid(),
          jsonb_build_object('vehicle_id', new.id, 'aktion', aktion));
  return new;
end;
$$;

-- Historie: Notiz hinzugefügt
create or replace function public.log_customer_note()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.request_events (request_id, customer_id, event_type, actor_id, details)
  values (null, new.customer_id, 'notiz_hinzugefuegt', new.author_id,
          jsonb_build_object('note_id', new.id));
  return new;
end;
$$;

-- profile automatisch anlegen, wenn im Auth-System ein Nutzer entsteht.
-- (Konten werden über das Supabase-Dashboard oder serverseitig angelegt; das
-- Frontend legt KEINE Nutzer an.) Bestehende Profile bleiben unverändert.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, username, display_name, role)
  values (
    new.id,
    nullif(new.raw_user_meta_data->>'username', ''),
    coalesce(nullif(new.raw_user_meta_data->>'display_name', ''),
             nullif(new.raw_user_meta_data->>'full_name', ''),
             new.email),
    'customer'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 9) Trigger anlegen
-- ---------------------------------------------------------------------------
drop trigger if exists trg_requests_updated on public.requests;
create trigger trg_requests_updated
  before update on public.requests
  for each row execute function public.set_updated_at();

drop trigger if exists trg_requests_status on public.requests;
create trigger trg_requests_status
  before update on public.requests
  for each row execute function public.schuetze_statuswechsel();

drop trigger if exists trg_requests_created on public.requests;
create trigger trg_requests_created
  after insert on public.requests
  for each row execute function public.log_request_created();

drop trigger if exists trg_requests_updated_log on public.requests;
create trigger trg_requests_updated_log
  after update on public.requests
  for each row execute function public.log_request_updated();

drop trigger if exists trg_vehicles_updated on public.vehicles;
create trigger trg_vehicles_updated
  before update on public.vehicles
  for each row execute function public.set_updated_at();

drop trigger if exists trg_messages_log on public.messages;
create trigger trg_messages_log
  after insert on public.messages
  for each row execute function public.log_message_created();

drop trigger if exists trg_vehicles_log on public.vehicles;
create trigger trg_vehicles_log
  after insert or update on public.vehicles
  for each row execute function public.log_vehicle_changed();

drop trigger if exists trg_customer_notes_log on public.customer_notes;
create trigger trg_customer_notes_log
  after insert on public.customer_notes
  for each row execute function public.log_customer_note();

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------------
-- 10) Row Level Security aktivieren
-- ---------------------------------------------------------------------------
alter table public.requests        enable row level security;
alter table public.messages        enable row level security;
alter table public.request_events  enable row level security;
alter table public.vehicles        enable row level security;
alter table public.customer_notes  enable row level security;

-- ---------------------------------------------------------------------------
-- 11) Policies: requests
--     Kunden sehen/ändern nur ihre eigenen Anfragen; Mitarbeiter alles.
--     Den Statuswechsel blockiert zusätzlich der Trigger oben.
-- ---------------------------------------------------------------------------
drop policy if exists "requests_select_own_or_staff" on public.requests;
create policy "requests_select_own_or_staff" on public.requests
  for select to authenticated
  using (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "requests_insert_own_or_staff" on public.requests;
create policy "requests_insert_own_or_staff" on public.requests
  for insert to authenticated
  with check (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "requests_update_own_or_staff" on public.requests;
create policy "requests_update_own_or_staff" on public.requests
  for update to authenticated
  using (customer_id = auth.uid() or public.ist_staff())
  with check (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "requests_delete_staff" on public.requests;
create policy "requests_delete_staff" on public.requests
  for delete to authenticated
  using (public.ist_staff());

-- ---------------------------------------------------------------------------
-- 12) Policies: messages
-- ---------------------------------------------------------------------------
drop policy if exists "messages_select_own_or_staff" on public.messages;
create policy "messages_select_own_or_staff" on public.messages
  for select to authenticated
  using (
    public.ist_staff()
    or exists (
      select 1 from public.requests r
      where r.id = messages.request_id and r.customer_id = auth.uid()
    )
  );

drop policy if exists "messages_insert_own_or_staff" on public.messages;
create policy "messages_insert_own_or_staff" on public.messages
  for insert to authenticated
  with check (
    sender_id = auth.uid()
    and (
      public.ist_staff()
      or exists (
        select 1 from public.requests r
        where r.id = messages.request_id and r.customer_id = auth.uid()
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 13) Policies: request_events
--     Kunden lesen nur Events ihrer Anfragen bzw. ihrer Kundenzuordnung.
--     Neue Events schreibt der Server bzw. die Trigger (SECURITY DEFINER);
--     direkt schreiben darf nur der Mitarbeiter.
-- ---------------------------------------------------------------------------
drop policy if exists "events_select_own_or_staff" on public.request_events;
create policy "events_select_own_or_staff" on public.request_events
  for select to authenticated
  using (
    public.ist_staff()
    or customer_id = auth.uid()
    or exists (
      select 1 from public.requests r
      where r.id = request_events.request_id and r.customer_id = auth.uid()
    )
  );

drop policy if exists "events_insert_staff" on public.request_events;
create policy "events_insert_staff" on public.request_events
  for insert to authenticated
  with check (public.ist_staff());

-- ---------------------------------------------------------------------------
-- 14) Policies: vehicles
-- ---------------------------------------------------------------------------
drop policy if exists "vehicles_select_own_or_staff" on public.vehicles;
create policy "vehicles_select_own_or_staff" on public.vehicles
  for select to authenticated
  using (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "vehicles_insert_own_or_staff" on public.vehicles;
create policy "vehicles_insert_own_or_staff" on public.vehicles
  for insert to authenticated
  with check (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "vehicles_update_own_or_staff" on public.vehicles;
create policy "vehicles_update_own_or_staff" on public.vehicles
  for update to authenticated
  using (customer_id = auth.uid() or public.ist_staff())
  with check (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "vehicles_delete_own_or_staff" on public.vehicles;
create policy "vehicles_delete_own_or_staff" on public.vehicles
  for delete to authenticated
  using (customer_id = auth.uid() or public.ist_staff());

-- ---------------------------------------------------------------------------
-- 15) Policies: customer_notes (interne Notizen -> nur Mitarbeiter)
-- ---------------------------------------------------------------------------
drop policy if exists "notes_all_staff" on public.customer_notes;
create policy "notes_all_staff" on public.customer_notes
  for all to authenticated
  using (public.ist_staff())
  with check (public.ist_staff() and author_id = auth.uid());

-- ===========================================================================
-- KI-CHAT (Schritt 1)
--
-- Die bestehenden Tabellen requests, messages und request_events bleiben
-- UNVERÄNDERT. Hier entstehen drei zusätzliche Tabellen für den KI-Chat:
--   chat_sessions  – ein Chat/eine Anfrage eines Kunden zu einem Fahrzeug
--   chat_messages  – Nachrichtenverlauf innerhalb einer Session
--   part_requests  – strukturierte Teileanfrage (Verknüpfung über chat_session_id)
--
-- Statuswerte sind bewusst identisch zu public.requests
-- (neu, in_bearbeitung, wartet_auf_kunde, abgeschlossen, abgebrochen), damit
-- Statuslogik, Statusschutz und die bestehende Dashboard-Anzeige einheitlich
-- bleiben. Der von der KI gelieferte Tri-State (ready_for_review / need_more_info
-- / unclear) wird in part_requests.details (JSONB) gespeichert und auf den
-- Workflow-Status abgebildet.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 16) chat_sessions – Chat-Session (Kunde + Fahrzeug), optionalem Mitarbeiter
-- ---------------------------------------------------------------------------
create table if not exists public.chat_sessions (
  id          uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.profiles(id) on delete cascade,
  vehicle_id  uuid references public.vehicles(id) on delete set null,
  staff_id    uuid references public.profiles(id) on delete set null,
  title       text not null default '',
  status      text not null default 'neu'
              check (status in ('neu','in_bearbeitung','wartet_auf_kunde','abgeschlossen','abgebrochen')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists chat_sessions_customer_idx on public.chat_sessions (customer_id, updated_at desc);
create index if not exists chat_sessions_staff_idx    on public.chat_sessions (staff_id);
create index if not exists chat_sessions_status_idx   on public.chat_sessions (status);
create index if not exists chat_sessions_vehicle_idx  on public.chat_sessions (vehicle_id);

-- ---------------------------------------------------------------------------
-- 17) chat_messages – Nachrichtenverlauf (Kunde, Assistent, Mitarbeiter, System)
-- ---------------------------------------------------------------------------
create table if not exists public.chat_messages (
  id              uuid primary key default gen_random_uuid(),
  chat_session_id uuid not null references public.chat_sessions(id) on delete cascade,
  sender_role     text not null check (sender_role in ('customer','assistant','staff','system')),
  sender_id       uuid references public.profiles(id) on delete set null,
  content         text not null default '',
  created_at      timestamptz not null default now()
);

create index if not exists chat_messages_session_idx on public.chat_messages (chat_session_id, created_at);

-- ---------------------------------------------------------------------------
-- 18) part_requests – strukturierte Teileanfrage, verknüpft mit der Session
--     details:      validierte KI-Ausgabe (vehicle/part/status/missingInfo)
--     source_result: Rechercheergebnis – in dieser Version leer bzw.
--                    "manuelle Recherche erforderlich" (keine Auto-Recherche)
-- ---------------------------------------------------------------------------
create table if not exists public.part_requests (
  id              uuid primary key default gen_random_uuid(),
  chat_session_id uuid not null references public.chat_sessions(id) on delete cascade,
  customer_id     uuid not null references public.profiles(id) on delete cascade,
  vehicle_id      uuid references public.vehicles(id) on delete set null,
  staff_id        uuid references public.profiles(id) on delete set null,
  category        text,
  position        text,
  side            text,
  quantity        integer,
  customer_note   text,
  status          text not null default 'neu'
                  check (status in ('neu','in_bearbeitung','wartet_auf_kunde','abgeschlossen','abgebrochen')),
  details         jsonb not null default '{}'::jsonb,
  source_result   jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists part_requests_session_idx  on public.part_requests (chat_session_id);
create index if not exists part_requests_customer_idx on public.part_requests (customer_id, created_at desc);
create index if not exists part_requests_staff_idx    on public.part_requests (staff_id);
create index if not exists part_requests_status_idx   on public.part_requests (status);
create index if not exists part_requests_vehicle_idx  on public.part_requests (vehicle_id);

-- ---------------------------------------------------------------------------
-- 19) Trigger: updated_at automatisch pflegen + Statusschutz
--     (es werden die vorhandenen Funktionen set_updated_at und
--      schuetze_statuswechsel wiederverwendet – Kunden dürfen den Status bzw.
--      die Mitarbeiter-Zuordnung nicht selbst ändern)
-- ---------------------------------------------------------------------------
drop trigger if exists trg_chat_sessions_updated on public.chat_sessions;
create trigger trg_chat_sessions_updated
  before update on public.chat_sessions
  for each row execute function public.set_updated_at();

drop trigger if exists trg_chat_sessions_status on public.chat_sessions;
create trigger trg_chat_sessions_status
  before update on public.chat_sessions
  for each row execute function public.schuetze_statuswechsel();

drop trigger if exists trg_part_requests_updated on public.part_requests;
create trigger trg_part_requests_updated
  before update on public.part_requests
  for each row execute function public.set_updated_at();

drop trigger if exists trg_part_requests_status on public.part_requests;
create trigger trg_part_requests_status
  before update on public.part_requests
  for each row execute function public.schuetze_statuswechsel();

-- ---------------------------------------------------------------------------
-- 20) Row Level Security aktivieren
-- ---------------------------------------------------------------------------
alter table public.chat_sessions  enable row level security;
alter table public.chat_messages  enable row level security;
alter table public.part_requests  enable row level security;

-- ---------------------------------------------------------------------------
-- 21) Policies: chat_sessions
--     Kunden nur ihre eigenen Sessions; Mitarbeiter alle.
-- ---------------------------------------------------------------------------
drop policy if exists "chat_sessions_select_own_or_staff" on public.chat_sessions;
create policy "chat_sessions_select_own_or_staff" on public.chat_sessions
  for select to authenticated
  using (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "chat_sessions_insert_own_or_staff" on public.chat_sessions;
create policy "chat_sessions_insert_own_or_staff" on public.chat_sessions
  for insert to authenticated
  with check (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "chat_sessions_update_own_or_staff" on public.chat_sessions;
create policy "chat_sessions_update_own_or_staff" on public.chat_sessions
  for update to authenticated
  using (customer_id = auth.uid() or public.ist_staff())
  with check (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "chat_sessions_delete_staff" on public.chat_sessions;
create policy "chat_sessions_delete_staff" on public.chat_sessions
  for delete to authenticated
  using (public.ist_staff());

-- ---------------------------------------------------------------------------
-- 22) Policies: chat_messages
--     Kunden lesen nur Nachrichten ihrer eigenen Sessions; Mitarbeiter alle.
--     Schreiben darf nur, wer als Absender hinterlegt ist (sender_id).
-- ---------------------------------------------------------------------------
drop policy if exists "chat_messages_select_own_or_staff" on public.chat_messages;
create policy "chat_messages_select_own_or_staff" on public.chat_messages
  for select to authenticated
  using (
    public.ist_staff()
    or exists (
      select 1 from public.chat_sessions s
      where s.id = chat_messages.chat_session_id and s.customer_id = auth.uid()
    )
  );

drop policy if exists "chat_messages_insert_own_or_staff" on public.chat_messages;
create policy "chat_messages_insert_own_or_staff" on public.chat_messages
  for insert to authenticated
  with check (
    sender_id = auth.uid()
    and (
      public.ist_staff()
      or exists (
        select 1 from public.chat_sessions s
        where s.id = chat_messages.chat_session_id and s.customer_id = auth.uid()
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 23) Policies: part_requests
--     Kunden nur ihre eigenen Anfragen; Mitarbeiter alle.
--     Den Statuswechsel blockiert zusätzlich der Trigger (nur Mitarbeiter).
-- ---------------------------------------------------------------------------
drop policy if exists "part_requests_select_own_or_staff" on public.part_requests;
create policy "part_requests_select_own_or_staff" on public.part_requests
  for select to authenticated
  using (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "part_requests_insert_own_or_staff" on public.part_requests;
create policy "part_requests_insert_own_or_staff" on public.part_requests
  for insert to authenticated
  with check (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "part_requests_update_own_or_staff" on public.part_requests;
create policy "part_requests_update_own_or_staff" on public.part_requests
  for update to authenticated
  using (customer_id = auth.uid() or public.ist_staff())
  with check (customer_id = auth.uid() or public.ist_staff());

drop policy if exists "part_requests_delete_staff" on public.part_requests;
create policy "part_requests_delete_staff" on public.part_requests
  for delete to authenticated
  using (public.ist_staff());

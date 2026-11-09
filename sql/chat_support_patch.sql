-- ===========================================================================
-- GCP Teilefinder – Patch: Live-Support-Chat
--
-- Dieser Patch ist IDEMPOTENT und NICHT-DESTRUKTIV: er kann beliebig oft im
-- Supabase-SQL-Editor ausgeführt werden. Es werden keine Tabellen gelöscht und
-- keine Daten entfernt – nur fehlende Spalten, Statuswerte und die
-- Realtime-Publication ergänzt.
--
-- Vorgehen: Inhalt vollständig in den Supabase-SQL-Editor kopieren und "Run".
--
-- Ergänzt:
--   1. Statuswert 'wartet_auf_mitarbeiter' (chat_sessions, part_requests)
--   2. Zeitspalten für den Live-Support (chat_sessions / chat_messages / part_requests)
--   3. Statusschutz-Trigger: Service-Role (Server) darf Status/Zuordnung setzen
--   4. Realtime-Publication für die drei Chat-Tabellen (+ REPLICA IDENTITY FULL)
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1) Statuswerte erweitern: 'wartet_auf_mitarbeiter' ergänzen.
--    Der bestehende CHECK wird (falls vorhanden) entfernt und identisch
--    aufgebaut neu angelegt – nur um den neuen Wert erweitert.
-- ---------------------------------------------------------------------------
do $$
declare c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.chat_sessions'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%status%'
  loop
    execute format('alter table public.chat_sessions drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.chat_sessions
  add constraint chat_sessions_status_check
  check (status in ('neu','wartet_auf_mitarbeiter','in_bearbeitung','wartet_auf_kunde','abgeschlossen','abgebrochen'));

do $$
declare c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.part_requests'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%status%'
  loop
    execute format('alter table public.part_requests drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.part_requests
  add constraint part_requests_status_check
  check (status in ('neu','wartet_auf_mitarbeiter','in_bearbeitung','wartet_auf_kunde','abgeschlossen','abgebrochen'));

-- ---------------------------------------------------------------------------
-- 2) Fehlende Zeitspalten für den Live-Support ergänzen.
--    Hinweis: Die Mitarbeiter-Zuordnung nutzt die bereits vorhandenen
--    Spalten chat_sessions.staff_id bzw. part_requests.staff_id – sie werden
--    NICHT doppelt als "assigned_staff_id" angelegt.
-- ---------------------------------------------------------------------------
alter table public.chat_sessions add column if not exists staff_joined_at   timestamptz;
alter table public.chat_sessions add column if not exists ai_phase_ended_at timestamptz;
alter table public.chat_sessions add column if not exists last_message_at   timestamptz;

alter table public.chat_messages add column if not exists read_by_customer boolean not null default false;
alter table public.chat_messages add column if not exists read_by_staff    boolean not null default false;

alter table public.part_requests add column if not exists accepted_at  timestamptz;
alter table public.part_requests add column if not exists completed_at timestamptz;

-- ---------------------------------------------------------------------------
-- 3) Statusschutz-Trigger aktualisieren.
--    Bisher: Status/Zuordnung nur durch echte Mitarbeiter (auth.uid()).
--    Neu: zusätzlich durch die Service-Role (ausschließlich serverseitig).
--    Damit kann der Server Phasenwechsel (z. B. nach KI-Bestätigung auf
--    'wartet_auf_mitarbeiter') und die Übernahme zuverlässig ausführen,
--    ohne die Kundensperre aufzuweichen. Kunden bleiben weiterhin gesperrt.
-- ---------------------------------------------------------------------------
create or replace function public.schuetze_statuswechsel()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status is distinct from old.status
     and not public.ist_staff()
     and auth.role() is distinct from 'service_role' then
    raise exception 'Nur Mitarbeiter dürfen den Status einer Anfrage ändern.';
  end if;
  if new.staff_id is distinct from old.staff_id
     and not public.ist_staff()
     and auth.role() is distinct from 'service_role' then
    raise exception 'Nur Mitarbeiter dürfen eine Anfrage zuweisen.';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4) Realtime aktivieren.
--    - REPLICA IDENTITY FULL: der vollständige Datensatz wird übertragen,
--      damit die RLS-Policies bei Änderungen ausgewertet werden können.
--    - Aufnahme in die Publication supabase_realtime (nur falls nicht schon
--      vorhanden – so bleibt der Patch idempotent).
-- ---------------------------------------------------------------------------
alter table public.chat_sessions replica identity full;
alter table public.chat_messages replica identity full;
alter table public.part_requests replica identity full;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'chat_sessions'
  ) then
    alter publication supabase_realtime add table public.chat_sessions;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'chat_messages'
  ) then
    alter publication supabase_realtime add table public.chat_messages;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'part_requests'
  ) then
    alter publication supabase_realtime add table public.part_requests;
  end if;
end $$;

-- ===========================================================================
-- Ende des Patches.
-- ===========================================================================

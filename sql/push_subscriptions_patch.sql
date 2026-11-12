-- ===========================================================================
-- GCP Teilefinder – Patch: Web-Push-Subscriptions
--
-- Dieser Patch ist IDEMPOTENT und NICHT-DESTRUKTIV: er kann beliebig oft im
-- Supabase-SQL-Editor ausgeführt werden. Es werden keine Tabellen gelöscht und
-- keine Daten entfernt – nur die fehlende Tabelle wird ergänzt.
--
-- Vorgehen: Inhalt vollständig in den Supabase-SQL-Editor kopieren und "Run".
--
-- Zweck:
--   Speichert je Konto (Kunde/Mitarbeiter) die Web-Push-Subscription des
--   Browsers. Es werden KEINE Geheimnisse gespeichert – nur der vom Browser
--   erzeugte Endpunkt samt der beiden öffentlichen Schlüssel (p256dh/auth),
--   die ausschließlich zum Verschlüsseln der Benachrichtigung dienen.
--
--   Der Zugriff erfolgt ausschließlich serverseitig über die Service-Role.
--   Der Browser erhält KEINEN Supabase-Schlüssel, daher genügen RLS ohne
--   Policies (Anon/Authenticated haben damit keinen Zugriff).
-- ===========================================================================

create table if not exists public.push_subscriptions (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles(id) on delete cascade,
  role         text,                       -- 'customer' | 'staff' (nur Komfort)
  endpoint     text not null unique,        -- vom Browser erzeugter Push-Endpunkt
  p256dh       text not null,               -- öffentlicher Schlüssel (Verschlüsselung)
  auth         text not null,               -- Auth-Secret der Subscription
  user_agent   text,                        -- grober Gerätehinweis (nur Diagnose)
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  last_seen_at timestamptz
);

create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);

alter table public.push_subscriptions enable row level security;

-- ===========================================================================
-- Ende des Patches.
-- ===========================================================================

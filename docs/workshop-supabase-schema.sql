-- ============================================================================
-- PrintShelf 打印工坊 · 免费 Supabase 云端广场建表与安全策略脚本（v2.1）
--
-- 部署步骤（仅开发者执行一次，0 元免绑卡）：
--   1. 登录 https://supabase.com 创建免费项目。
--   2. 打开左侧 SQL Editor → 粘贴本脚本。
--   3. ★ 务必把下方 'CHANGE_ME_TO_YOUR_PRIVATE_ADMIN_PASSWORD' 改成只有你
--      自己知道的管理员口令（切勿提交到 GitHub 或分享给他人！）。
--   4. 点击 Run 执行，自动建表、索引、列级权限隔离、限流上传 RPC、投票防重、双安全桶与管理员删卡。
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. 玩家工坊 ID 身份表（支持中文 / 英文 / 数字 / _ / -，2~20 位，绑定设备凭证）
-- ----------------------------------------------------------------------------
create table if not exists public.workshop_identities (
  player_id text primary key,
  device_token text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 2. 创意工坊卡片主表
-- ----------------------------------------------------------------------------
create table if not exists public.workshop_cards (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('filament', 'preset', 'benchmark')),
  name text not null check (char_length(name) between 1 and 80),
  author text not null check (char_length(author) between 2 and 24),
  device_token text not null default '',
  tags text[] not null default '{}',
  payload jsonb not null default '{}'::jsonb,
  search_text text not null default '',
  cover_url text,
  compare_url text,
  model_url text,
  likes integer not null default 0,
  dislikes integer not null default 0,
  downloads integer not null default 0,
  status text not null default 'published' check (status in ('published', 'pending', 'hidden')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 幂等升级旧版表结构
alter table public.workshop_cards add column if not exists tags text[] not null default '{}';
alter table public.workshop_cards add column if not exists dislikes integer not null default 0;
alter table public.workshop_cards add column if not exists updated_at timestamptz not null default now();

create index if not exists idx_workshop_cards_kind_created
  on public.workshop_cards (kind, created_at desc) where status = 'published';
create index if not exists idx_workshop_cards_downloads
  on public.workshop_cards (downloads desc, created_at desc) where status = 'published';
create index if not exists idx_workshop_cards_likes
  on public.workshop_cards (likes desc, created_at desc) where status = 'published';
create index if not exists idx_workshop_cards_tags
  on public.workshop_cards using gin (tags) where status = 'published';
create index if not exists idx_workshop_cards_device_created
  on public.workshop_cards (device_token, created_at desc);

-- ----------------------------------------------------------------------------
-- 3. 点赞 / 点踩防重表（每人每卡严格一票：1 = 赞，-1 = 踩）
-- ----------------------------------------------------------------------------
create table if not exists public.workshop_votes (
  card_id uuid not null references public.workshop_cards(id) on delete cascade,
  voter_token text not null check (char_length(voter_token) between 8 and 80),
  vote smallint not null check (vote in (-1, 1)),
  updated_at timestamptz not null default now(),
  primary key (card_id, voter_token)
);

-- ----------------------------------------------------------------------------
-- 4. 举报记录表
-- ----------------------------------------------------------------------------
create table if not exists public.workshop_reports (
  id bigint generated always as identity primary key,
  card_id uuid not null references public.workshop_cards(id) on delete cascade,
  reason text not null default '' check (char_length(reason) <= 300),
  reporter_token text not null default '',
  created_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 5. 开发者私有管理员配置表（RLS 全锁，匿名 Key 绝对不可读写）
-- ----------------------------------------------------------------------------
create table if not exists public.workshop_admin_config (
  id integer primary key default 1 check (id = 1),
  secret_hash text not null,
  updated_at timestamptz not null default now()
);

-- ★ 首次运行前请把下方口令替换成你自己的私密密码（不要提交到 GitHub！）
insert into public.workshop_admin_config (id, secret_hash)
values (1, crypt('CHANGE_ME_TO_YOUR_PRIVATE_ADMIN_PASSWORD', gen_salt('bf', 10)))
on conflict (id) do nothing;

-- 如需事后修改管理员口令，在 SQL Editor 单独执行下面一句即可：
-- update public.workshop_admin_config set secret_hash = crypt('你的新密码', gen_salt('bf', 10)), updated_at = now() where id = 1;

-- ----------------------------------------------------------------------------
-- 6. 校验 / 认领工匠ID RPC（不填 ID 或被他人占用时返回明确中文提示；原子改名防并发丢失）
-- ----------------------------------------------------------------------------
create or replace function public.claim_workshop_identity(
  p_player_id text,
  p_device_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id text := btrim(coalesce(p_player_id, ''));
  v_tok text := btrim(coalesce(p_device_token, ''));
  v_owner text;
  v_updated integer;
begin
  if char_length(v_tok) < 16 or char_length(v_tok) > 80 then
    return jsonb_build_object('ok', false, 'error', '客户端设备凭证无效，请使用最新版 PrintShelf');
  end if;
  if char_length(v_id) < 2 or char_length(v_id) > 20 then
    return jsonb_build_object('ok', false, 'error', '工匠ID 长度需为 2~20 个字符');
  end if;
  if v_id !~ U&'^[\4e00-\9fff0-9A-Za-z_-]{2,20}$' then
    return jsonb_build_object('ok', false, 'error', '工匠ID 仅支持中文、英文字母、数字、下划线或短横线');
  end if;

  select device_token into v_owner from public.workshop_identities where player_id = v_id;
  if v_owner is not null and v_owner <> v_tok then
    return jsonb_build_object('ok', false, 'error', '该工匠ID 已被其他工匠占用，请换一个');
  end if;

  -- 先原地更新同设备已有记录（若新 ID 并发撞车则抛 unique_violation 并自动回滚，绝不丢失旧 ID）
  begin
    update public.workshop_identities
       set player_id = v_id,
           updated_at = now()
     where device_token = v_tok;
    get diagnostics v_updated = row_count;

    if v_updated = 0 then
      insert into public.workshop_identities (player_id, device_token, updated_at)
      values (v_id, v_tok, now());
    end if;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'error', '该工匠ID 已被其他工匠占用，请换一个');
  end;

  update public.workshop_cards
     set author = v_id,
         updated_at = now()
   where device_token = v_tok
     and author <> v_id;

  return jsonb_build_object('ok', true, 'player_id', v_id);
end;
$$;

-- ----------------------------------------------------------------------------
-- 7. 客户端安全发布 / 更新卡片 RPC（强制校验身份、频控、体积与白名单地址）
-- ----------------------------------------------------------------------------
create or replace function public.publish_workshop_card(
  p_client_tag text,
  p_player_id text,
  p_device_token text,
  p_kind text,
  p_name text,
  p_tags text[],
  p_payload jsonb,
  p_search_text text,
  p_cover_url text default null,
  p_compare_url text default null,
  p_model_url text default null,
  p_card_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id_res jsonb;
  v_player text := btrim(coalesce(p_player_id, ''));
  v_tok text := btrim(coalesce(p_device_token, ''));
  v_name text := btrim(coalesce(p_name, ''));
  v_tags text[] := coalesce(p_tags, '{}');
  v_hour_cnt integer;
  v_day_cnt integer;
  v_new_id uuid;
  v_updated integer;
begin
  -- 1) 必须来自 PrintShelf 客户端
  if coalesce(p_client_tag, '') not like 'PrintShelf/%' then
    raise exception '请使用 PrintShelf 客户端上传卡片';
  end if;

  -- 2) 强制校验并认领玩家工坊 ID
  v_id_res := public.claim_workshop_identity(v_player, v_tok);
  if coalesce((v_id_res->>'ok')::boolean, false) = false then
    raise exception '%', coalesce(v_id_res->>'error', '请先设置有效的工坊 ID');
  end if;

  -- 3) 基础字段与载荷体积硬限制（防垃圾与超大 JSON）
  if p_kind not in ('filament', 'preset', 'benchmark') then
    raise exception '不支持的卡片类型';
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 80 then
    raise exception '卡片名称长度需在 1~80 字之间';
  end if;
  if coalesce(array_length(v_tags, 1), 0) < 1 or coalesce(array_length(v_tags, 1), 0) > 6 then
    raise exception '请至少选择 1 个、最多 6 个标签（TAG）';
  end if;
  if octet_length(coalesce(p_payload, '{}'::jsonb)::text) > 32768 then
    raise exception '卡片参数数据超过 32KB 安全上限';
  end if;

  -- 4) 附件地址严格白名单校验（仅允许 HTTPS Storage 桶路径或相对桶路径，禁止 .. 与查询串/片段注入）
  if p_cover_url is not null and p_cover_url <> '' then
    if position('..' in p_cover_url) > 0
       or (p_cover_url !~ '^https://[^/\s?#]+/storage/v1/object/public/workshop-img/[A-Za-z0-9._/-]+$'
           and p_cover_url !~ '^workshop-img/[A-Za-z0-9._/-]+$') then
      raise exception '封面图地址不在允许的存储桶白名单内';
    end if;
  end if;
  if p_compare_url is not null and p_compare_url <> '' then
    if position('..' in p_compare_url) > 0
       or (p_compare_url !~ '^https://[^/\s?#]+/storage/v1/object/public/workshop-img/[A-Za-z0-9._/-]+$'
           and p_compare_url !~ '^workshop-img/[A-Za-z0-9._/-]+$') then
      raise exception '对比图地址不在允许的存储桶白名单内';
    end if;
  end if;
  if p_model_url is not null and p_model_url <> '' then
    if position('..' in p_model_url) > 0
       or (p_model_url !~ '^https://[^/\s?#]+/storage/v1/object/public/workshop-3mf/[A-Za-z0-9._/-]+$'
           and p_model_url !~ '^workshop-3mf/[A-Za-z0-9._/-]+$') then
      raise exception '模型文件地址不在允许的存储桶白名单内';
    end if;
  end if;

  -- 5) 若传了 p_card_id，则尝试原地更新本人卡片
  if p_card_id is not null then
    update public.workshop_cards
       set name = v_name,
           author = v_player,
           tags = v_tags,
           payload = coalesce(p_payload, '{}'::jsonb),
           search_text = left(coalesce(p_search_text, ''), 1200),
           cover_url = coalesce(nullif(p_cover_url, ''), cover_url),
           compare_url = coalesce(nullif(p_compare_url, ''), compare_url),
           model_url = coalesce(nullif(p_model_url, ''), model_url),
           updated_at = now()
     where id = p_card_id
       and device_token = v_tok;
    get diagnostics v_updated = row_count;
    if v_updated > 0 then
      return jsonb_build_object('ok', true, 'cloud_id', p_card_id, 'updated', true);
    end if;
    raise exception '未找到本人名下的云端卡片，无法覆盖更新';
  end if;

  -- 6) 频控：同设备每小时最多 5 张、每天最多 15 张
  select count(*) into v_hour_cnt
    from public.workshop_cards
   where device_token = v_tok and created_at > now() - interval '1 hour';
  if v_hour_cnt >= 5 then
    raise exception '上传过于频繁：每小时最多发布 5 张卡片，请稍后再试';
  end if;

  select count(*) into v_day_cnt
    from public.workshop_cards
   where device_token = v_tok and created_at > now() - interval '24 hours';
  if v_day_cnt >= 15 then
    raise exception '今日上传已达上限（15 张/天），请明天再来';
  end if;

  insert into public.workshop_cards (
    kind, name, author, device_token, tags, payload, search_text,
    cover_url, compare_url, model_url, status
  ) values (
    p_kind, v_name, v_player, v_tok, v_tags, coalesce(p_payload, '{}'::jsonb),
    left(coalesce(p_search_text, ''), 1200),
    nullif(p_cover_url, ''), nullif(p_compare_url, ''), nullif(p_model_url, ''),
    'published'
  ) returning id into v_new_id;

  return jsonb_build_object('ok', true, 'cloud_id', v_new_id, 'updated', false);
end;
$$;

-- ----------------------------------------------------------------------------
-- 8. 点赞 / 点踩 / 取消投票 RPC（网页与客户端共用，一人一票原子计票）
-- ----------------------------------------------------------------------------
create or replace function public.vote_workshop_card(
  p_card_id uuid,
  p_voter_token text,
  p_vote smallint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok text := btrim(coalesce(p_voter_token, ''));
  v_likes integer;
  v_dislikes integer;
  v_final smallint := 0;
begin
  if char_length(v_tok) < 8 or char_length(v_tok) > 80 then
    raise exception '投票凭证无效';
  end if;
  if p_vote not in (-1, 0, 1) then
    raise exception '无效的投票类型';
  end if;
  -- 行级锁防止并发投票导致 likes/dislikes 计数漂移
  perform 1 from public.workshop_cards where id = p_card_id and status = 'published' for update;
  if not found then
    raise exception '卡片不存在或已下架';
  end if;

  if p_vote = 0 then
    delete from public.workshop_votes where card_id = p_card_id and voter_token = v_tok;
    v_final := 0;
  else
    insert into public.workshop_votes (card_id, voter_token, vote, updated_at)
    values (p_card_id, v_tok, p_vote, now())
    on conflict (card_id, voter_token)
    do update set vote = excluded.vote, updated_at = now();
    v_final := p_vote;
  end if;

  select
    count(*) filter (where vote = 1),
    count(*) filter (where vote = -1)
    into v_likes, v_dislikes
    from public.workshop_votes
   where card_id = p_card_id;

  update public.workshop_cards
     set likes = coalesce(v_likes, 0),
         dislikes = coalesce(v_dislikes, 0)
   where id = p_card_id;

  return jsonb_build_object(
    'ok', true,
    'likes', coalesce(v_likes, 0),
    'dislikes', coalesce(v_dislikes, 0),
    'my_vote', v_final
  );
end;
$$;

-- 保留下载计数原子递增 RPC（供客户端下载完成后调用；不再允许绕过 vote_workshop_card 刷赞）
create or replace function public.increment_workshop_counter(card_id uuid, field_name text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if field_name = 'downloads' then
    update public.workshop_cards set downloads = downloads + 1 where id = card_id and status = 'published';
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 9. 开发者管理员口令校验与删卡 / 下架 RPC（口令仅存在本库，绝不进代码）
-- ----------------------------------------------------------------------------
create or replace function public.admin_verify(p_secret text)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_hash text;
begin
  select secret_hash into v_hash from public.workshop_admin_config where id = 1;
  if v_hash is null or coalesce(p_secret, '') = '' then
    return false;
  end if;
  return crypt(p_secret, v_hash) = v_hash;
end;
$$;

create or replace function public.admin_manage_card(
  p_card_id uuid,
  p_action text,
  p_secret text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_rows integer;
begin
  if not public.admin_verify(p_secret) then
    raise exception '管理员口令错误';
  end if;

  if p_action = 'delete' then
    delete from public.workshop_cards where id = p_card_id;
    get diagnostics v_rows = row_count;
  elsif p_action = 'hide' then
    update public.workshop_cards set status = 'hidden', updated_at = now() where id = p_card_id;
    get diagnostics v_rows = row_count;
  elsif p_action = 'publish' then
    update public.workshop_cards set status = 'published', updated_at = now() where id = p_card_id;
    get diagnostics v_rows = row_count;
  else
    raise exception '不支持的管理操作';
  end if;

  return jsonb_build_object('ok', v_rows > 0, 'affected', v_rows, 'action', p_action);
end;
$$;

-- ----------------------------------------------------------------------------
-- 9b. 普通玩家查询「我的上传」& 自助删除自己上传的预设（强校验 device_token）
-- ----------------------------------------------------------------------------
create or replace function public.list_my_workshop_cards(
  p_device_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok text := btrim(coalesce(p_device_token, ''));
  v_res jsonb;
begin
  if char_length(v_tok) < 16 or char_length(v_tok) > 80 then
    return '[]'::jsonb;
  end if;
  select coalesce(jsonb_agg(to_jsonb(t) order by t.created_at desc), '[]'::jsonb)
    into v_res
    from (
      select id, kind, name, author, tags, payload, cover_url, compare_url, model_url,
             likes, dislikes, downloads, status, created_at, updated_at
        from public.workshop_cards
       where device_token = v_tok
       order by created_at desc
       limit 200
    ) t;
  return v_res;
end;
$$;

create or replace function public.delete_own_workshop_card(
  p_card_id uuid,
  p_device_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok text := btrim(coalesce(p_device_token, ''));
  v_rows integer;
begin
  if char_length(v_tok) < 16 or char_length(v_tok) > 80 then
    raise exception '设备凭证无效，无法删除';
  end if;
  delete from public.workshop_cards
   where id = p_card_id
     and device_token <> ''
     and device_token = v_tok;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    return jsonb_build_object('ok', false, 'deleted', false, 'error', '只能删除你自己上传的卡片，或卡片已不存在');
  end if;
  return jsonb_build_object('ok', true, 'deleted', true, 'affected', v_rows);
end;
$$;

-- ----------------------------------------------------------------------------
-- 10. 行级安全策略（RLS）：仅开放已发布卡片只读 + 举报写入；禁止裸 INSERT / UPDATE / DELETE
-- ----------------------------------------------------------------------------
alter table public.workshop_cards enable row level security;
alter table public.workshop_identities enable row level security;
alter table public.workshop_votes enable row level security;
alter table public.workshop_reports enable row level security;
alter table public.workshop_admin_config enable row level security;

drop policy if exists "workshop_cards_read_published" on public.workshop_cards;
create policy "workshop_cards_read_published"
  on public.workshop_cards for select
  using (status = 'published');

-- 撤销旧版公开直插策略，强制走 publish_workshop_card 限流校验 RPC
drop policy if exists "workshop_cards_insert_public" on public.workshop_cards;

drop policy if exists "workshop_reports_insert_public" on public.workshop_reports;
create policy "workshop_reports_insert_public"
  on public.workshop_reports for insert
  with check (char_length(reason) <= 300);

-- 显式授予 anon / authenticated 最小必要权限（列级授权，严格隐藏 device_token 防止凭证泄露）
grant usage on schema public to anon, authenticated;
revoke select on public.workshop_cards from anon, authenticated;
grant select (
  id, kind, name, author, tags, payload, search_text,
  cover_url, compare_url, model_url,
  likes, dislikes, downloads, status, created_at, updated_at
) on public.workshop_cards to anon, authenticated;
grant insert on public.workshop_reports to anon, authenticated;
grant execute on function public.claim_workshop_identity(text, text) to anon, authenticated;
grant execute on function public.publish_workshop_card(text, text, text, text, text, text[], jsonb, text, text, text, text, uuid) to anon, authenticated;
grant execute on function public.vote_workshop_card(uuid, text, smallint) to anon, authenticated;
grant execute on function public.increment_workshop_counter(uuid, text) to anon, authenticated;
grant execute on function public.admin_verify(text) to anon, authenticated;
grant execute on function public.admin_manage_card(uuid, text, text) to anon, authenticated;
grant execute on function public.list_my_workshop_cards(text) to anon, authenticated;
grant execute on function public.delete_own_workshop_card(uuid, text) to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 11. 双安全存储桶（严格 MIME 白名单 + 体积硬锁，彻底拒绝 .exe / .svg / .html）
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'workshop-img',
  'workshop-img',
  true,
  1048576, -- 硬上限 1 MB（客户端已自动压缩为 ~150KB JPEG/WebP）
  array['image/webp', 'image/jpeg', 'image/png']
)
on conflict (id) do update
  set file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types,
      public = true;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'workshop-3mf',
  'workshop-3mf',
  true,
  15728640, -- 硬上限 15 MB（仅允许标准 3MF MIME，拒绝 application/octet-stream）
  array['application/vnd.ms-package.3dmanufacturing-3dmodel+xml']
)
on conflict (id) do update
  set file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types,
      public = true;

drop policy if exists "workshop_img_public_read" on storage.objects;
create policy "workshop_img_public_read"
  on storage.objects for select
  using (bucket_id in ('workshop-img', 'workshop-3mf'));

drop policy if exists "workshop_img_public_upload" on storage.objects;
create policy "workshop_img_public_upload"
  on storage.objects for insert
  with check (bucket_id in ('workshop-img', 'workshop-3mf'));

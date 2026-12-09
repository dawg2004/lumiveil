-- 管理画面「生成履歴」のコスト（USD）表示用（任意）。
-- 実行しなくてもアプリは動きます（コストは settings jsonb に保存されます）。
-- 実行すると専用カラムにもコストとモデル ID が保存されます。

alter table public.generation_history
  add column if not exists cost_usd numeric(12, 6),
  add column if not exists model_id text;

comment on column public.generation_history.cost_usd is '生成1回あたりのAPI実費（USD）。不明な場合は NULL';
comment on column public.generation_history.model_id is '生成に使ったモデルID（例: xai/grok-imagine-image/v2.0/edit）';

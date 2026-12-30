-- HMS 增量同步迁移脚本（E02 · 仅提供迁移文件与本地验证，禁止未经授权在生产执行！）
--
-- 与现有整库快照表 snapshots 保持 100% 兼容：
-- 未启用增量协议（客户端 INCREMENTAL_SYNC_ENABLED=false）时，旧接口完全不受影响。

CREATE TABLE IF NOT EXISTS sync_changes (
  seq         BIGSERIAL   PRIMARY KEY,
  user_id     INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  op_id       TEXT        NOT NULL,
  store_name  TEXT        NOT NULL,
  record_key  TEXT        NOT NULL,
  payload     JSONB       NOT NULL,
  updated_at  BIGINT      NOT NULL,
  deleted_at  BIGINT,
  device_id   TEXT        NOT NULL DEFAULT 'unknown',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, op_id)
);

CREATE INDEX IF NOT EXISTS sync_changes_user_seq_idx
  ON sync_changes (user_id, seq);

CREATE INDEX IF NOT EXISTS sync_changes_user_key_idx
  ON sync_changes (user_id, store_name, record_key);

-- 冲突副本存档（可选审计）
CREATE TABLE IF NOT EXISTS sync_conflicts (
  id          BIGSERIAL   PRIMARY KEY,
  user_id     INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  record_key  TEXT        NOT NULL,
  winner      JSONB       NOT NULL,
  loser       JSONB       NOT NULL,
  resolved_at BIGINT      NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

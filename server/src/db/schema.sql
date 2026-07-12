-- 서버 단일 진실원 스키마. 확장의 스토어 shape를 feature로 구분되는 queue_item으로 통합.
-- (reply_store_v1 / visitback_store_v1 / neighbor_store_v1 / friend_feed_store_v1 → queue_item)
-- updated_at이 동기화 last-write-wins 기준.

CREATE TABLE IF NOT EXISTS queue_item (
  id            TEXT PRIMARY KEY,   -- feature-scoped: friend:{blogId}:{logNo} / reply:{logNo}:{commentNo} / visit:{blogId} / neighbor:{blogId_logNo}
  feature       TEXT NOT NULL,      -- friendfeed | reply | visitback | neighbor | draft
  blog_id       TEXT,
  log_no        TEXT,
  comment_no    TEXT,
  target_url    TEXT,
  user_name     TEXT,               -- 상대 닉네임/작성자
  title         TEXT,
  brief         TEXT,               -- RSS description 등 짧은 발췌
  source_json   TEXT,               -- feature별 원본 페이로드(JSON)
  draft         TEXT,               -- Gemini 초안
  edited        TEXT,               -- 하레 수정본(모바일 승인 단계)
  draft_type    TEXT,               -- custom | generic
  status        TEXT NOT NULL,      -- new | drafted | approved | submitting | done | skipped | excluded | failed
  last_reason   TEXT,
  limited       INTEGER DEFAULT 0,
  submitted_at  INTEGER,
  submitted_text TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_queue_status  ON queue_item(status);
CREATE INDEX IF NOT EXISTS idx_queue_feature ON queue_item(feature);
CREATE INDEX IF NOT EXISTS idx_queue_updated ON queue_item(updated_at);

CREATE TABLE IF NOT EXISTS friends (
  blog_id   TEXT PRIMARY KEY,
  nickname  TEXT,
  memo      TEXT,
  added_at  INTEGER NOT NULL
);

-- 스타일 학습 샘플(초안 톤용). Phase1 friendfeed엔 미사용(방문 댓글엔 1인칭 샘플 금지).
CREATE TABLE IF NOT EXISTS style_sample (
  blog_id  TEXT,
  log_no   TEXT,
  title    TEXT,
  body     TEXT,
  url      TEXT,
  saved_at INTEGER,
  PRIMARY KEY (blog_id, log_no)
);

-- 설정/쿠키메타 등 범용 키밸류.
CREATE TABLE IF NOT EXISTS kv (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at INTEGER
);

-- 동기화 범용 미러 — 확장 chrome.storage.local의 top-level 키 하나 = 레코드 하나.
-- updated_at이 last-write-wins 기준. 서버는 이걸 정본으로 삼고, 알려진 store는 typed 테이블로 투영.
CREATE TABLE IF NOT EXISTS sync_record (
  store      TEXT PRIMARY KEY,   -- chrome.storage 키명 (friends_v1, visitback_store_v1, ...)
  value_json TEXT,
  updated_at INTEGER NOT NULL,
  origin     TEXT                 -- 'ext' | 'server' (에코 판단 보조)
);
CREATE INDEX IF NOT EXISTS idx_sync_updated ON sync_record(updated_at);

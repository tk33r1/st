-- まだだれのアカウントにも付いていない投げ銭。key は、支払いのメールアドレスか GitHub の番号を、IP_SALT で元に戻しにくくした値。
-- 名前、金額、メッセージは置かない。付けたらすぐ消し、付かないまま1年たったものは毎日の片付けで消す
CREATE TABLE IF NOT EXISTS tips (
  key        TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL                  -- 最後に知らせが来た時刻
);

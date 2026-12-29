export const boardCallSchema = `
CREATE TABLE board_calls(
  session TEXT NOT NULL, call TEXT NOT NULL, action TEXT NOT NULL, member TEXT NOT NULL,
  postId INTEGER, PRIMARY KEY(session,call));
CREATE TABLE IF NOT EXISTS board_post_ranges(
  session TEXT NOT NULL, board TEXT NOT NULL, newest INTEGER,
  PRIMARY KEY(session,board)) WITHOUT ROWID;
INSERT OR IGNORE INTO board_post_ranges(session,board,newest)
  SELECT m.session,m.board,CASE WHEN max(m.active)=1 OR (m.session=b.owner AND b.closed=1) THEN b.newest END
  FROM board_members m LEFT JOIN boards b ON b.id=m.board GROUP BY m.session,m.board;
INSERT OR IGNORE INTO board_post_ranges(session,board)
  SELECT session,board FROM board_children;
CREATE TRIGGER IF NOT EXISTS board_range_grant AFTER INSERT ON board_members WHEN NEW.active=1 BEGIN
  INSERT INTO board_post_ranges(session,board,newest)
    SELECT NEW.session,id,newest FROM boards WHERE id=NEW.board
    ON CONFLICT(session,board) DO UPDATE SET newest=excluded.newest;
END;
CREATE TRIGGER IF NOT EXISTS board_range_post AFTER UPDATE OF newest ON boards WHEN NEW.newest>OLD.newest BEGIN
  UPDATE board_post_ranges SET newest=NEW.newest WHERE board=NEW.id AND session IN
    (SELECT session FROM board_members WHERE board=NEW.id AND active=1);
END;`;

export const boardSchema = `
CREATE TABLE boards(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, pool TEXT UNIQUE,
  closed INTEGER NOT NULL DEFAULT 0, newest INTEGER NOT NULL DEFAULT 0, ownerRevision INTEGER NOT NULL DEFAULT 0);
CREATE INDEX board_owner ON boards(owner);
CREATE TABLE board_children(session TEXT PRIMARY KEY, board TEXT NOT NULL);
CREATE TABLE board_members(
  id TEXT PRIMARY KEY, board TEXT NOT NULL, session TEXT NOT NULL, task TEXT, attempt INTEGER, fence TEXT,
  active INTEGER NOT NULL DEFAULT 1, UNIQUE(board, fence));
CREATE UNIQUE INDEX board_active_member ON board_members(session,board) WHERE active=1;
CREATE INDEX board_roster ON board_members(board,active,id);
CREATE TABLE board_channels(board TEXT NOT NULL, channel TEXT NOT NULL, description TEXT NOT NULL, PRIMARY KEY(board,channel));
CREATE TABLE board_posts(
  board TEXT NOT NULL, postId INTEGER NOT NULL, threadId INTEGER NOT NULL, channel TEXT NOT NULL, title TEXT NOT NULL,
  author TEXT NOT NULL, createdAt INTEGER NOT NULL, body TEXT NOT NULL, replyTo INTEGER, quote INTEGER, corrects INTEGER,
  requestId TEXT NOT NULL, mentions TEXT NOT NULL, PRIMARY KEY(board,postId), UNIQUE(author,requestId));
CREATE INDEX board_thread ON board_posts(board,threadId,postId);
CREATE TABLE board_topics(board TEXT NOT NULL, threadId INTEGER NOT NULL, latest INTEGER NOT NULL, PRIMARY KEY(board,threadId));
CREATE INDEX board_activity ON board_topics(board,latest);
CREATE TABLE board_subscriptions(member TEXT NOT NULL, target TEXT NOT NULL, enabled INTEGER NOT NULL, PRIMARY KEY(member,target));
CREATE TABLE board_pending(
  member TEXT NOT NULL, postId INTEGER NOT NULL, mention INTEGER NOT NULL, batch TEXT,
  PRIMARY KEY(member,postId));
CREATE INDEX board_batches ON board_pending(member,batch,postId);
CREATE TRIGGER board_retire AFTER UPDATE OF active ON board_members WHEN NEW.active=0 BEGIN
  DELETE FROM board_pending WHERE member=OLD.id;
  DELETE FROM board_subscriptions WHERE member=OLD.id;
END;
CREATE TRIGGER board_close AFTER UPDATE OF closed ON boards WHEN NEW.closed=1 BEGIN
  UPDATE board_members SET active=0 WHERE board=OLD.id AND active=1;
END;
CREATE TRIGGER board_remove BEFORE DELETE ON boards BEGIN
  UPDATE board_members SET active=0 WHERE board=OLD.id AND active=1;
  DELETE FROM board_members WHERE board=OLD.id;
  DELETE FROM board_topics WHERE board=OLD.id;
  DELETE FROM board_posts WHERE board=OLD.id;
  DELETE FROM board_channels WHERE board=OLD.id;
END;
CREATE TRIGGER board_pool_cleanup AFTER DELETE ON pools BEGIN
  DELETE FROM boards WHERE pool=OLD.id;
END;`;

export const groupSchema = `
CREATE TABLE board_groups(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, mark INTEGER NOT NULL, request TEXT NOT NULL, title TEXT NOT NULL,
  board TEXT UNIQUE, ended INTEGER NOT NULL DEFAULT 0, UNIQUE(owner,mark,request));
CREATE INDEX board_group_owner ON board_groups(owner,mark);
CREATE TABLE board_reviewers(session TEXT PRIMARY KEY);
CREATE TRIGGER board_group_end AFTER UPDATE OF closed ON boards WHEN NEW.closed=1 BEGIN
  UPDATE board_groups SET ended=1 WHERE board=NEW.id;
END;`;

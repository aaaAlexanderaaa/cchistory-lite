-- agy's summary is metadata for the same conversation, not another transcript.
CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, agent_name TEXT);
INSERT INTO conversation_summaries VALUES ('12345678-1111-4111-8111-123456789abc','Agy fixture','["file:///workspace/agy-fixture"]','2026-11-30T12:00:02.000Z',NULL,0,NULL);

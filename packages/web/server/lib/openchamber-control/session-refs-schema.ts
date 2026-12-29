export const localRefSchema = `
  CREATE TABLE local_refs(
    caller TEXT NOT NULL,
    kind TEXT NOT NULL,
    ref INTEGER NOT NULL CHECK(ref BETWEEN 1 AND 9007199254740991),
    scope TEXT NOT NULL,
    id TEXT NOT NULL,
    PRIMARY KEY(caller, kind, ref),
    UNIQUE(caller, kind, scope, id)
  ) WITHOUT ROWID;
`;

export const protectedActions: readonly string[] = ['board.post', 'board.reply', 'session.create', 'session.send', 'session.fork'];

export const operationAssignment = `CASE WHEN json_valid(receipt) THEN json_extract(receipt,'$.assignmentId') END`;
export const operationAssignmentIndex = `CREATE INDEX IF NOT EXISTS control_operation_assignment ON control_operations(caller,${operationAssignment})`;

export const operationSchema = `
  CREATE TABLE control_operations(
    caller TEXT NOT NULL,
    number INTEGER NOT NULL,
    message TEXT NOT NULL,
    call TEXT NOT NULL,
    action TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    started INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('unknown','completed','failed')),
    binding TEXT,
    receipt TEXT,
    PRIMARY KEY(caller, number),
    UNIQUE(caller, message, call)
  ) WITHOUT ROWID;
  CREATE INDEX control_operations_action ON control_operations(caller, action, number);
  CREATE INDEX control_operations_state ON control_operations(caller, state, number);
`;

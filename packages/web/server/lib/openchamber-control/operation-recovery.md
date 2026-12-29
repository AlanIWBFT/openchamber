# Recover a managed write

`operation.list` and `operation.read` cover this session's managed `board.post`, `board.reply`, `session.create`, `session.send` and `session.fork` calls.
Use them when the connection drops or a dispatch stops before returning its receipt.

```json
{"action":"operation.list","parameters":{"filterAction":"session.send","state":"unknown","limit":10}}
```

The list gives each call a session-local `operation` number, action, start time in Unix milliseconds and state.
Keep the same filters and pass the returned `before` for older calls. `limit` defaults to 10 and accepts 1 through 50.

```json
{"action":"operation.read","parameters":{"operation":3,"raw":true}}
```

| State | How to proceed |
| --- | --- |
| `completed` | Use the receipt. A board receipt identifies the board, author, post and thread. A dispatch receipt identifies the session and whether a prompt was dispatched. It includes the assignment and delivery status when available. |
| `failed` | The call was rejected. Check the original request before making a corrected call. |
| `unknown` | The call may still be running, or the service may have lost the acknowledgement. Follow `verify`. Check the board, `session.list` or `session.messages` before deciding whether to start new work. |

An `unknown` dispatch can have a receipt. For example, the prompt can land before Lead records the assignment.
`assignmentIndex: "failed"` means the indexing call threw. `"unconfirmed"` means the service saved the receipt and lost confirmation of the remaining work.
Keep the assignment ID for verification. Sending the prompt again could duplicate work.

### Dispatch facts

New managed dispatch receipts keep `promptDispatched` and `resultDelivery.status` for compatibility. `atDispatch` records three separate outcomes:

| Field | Meaning at dispatch |
| --- | --- |
| `prompt` | `dispatched`, `not-dispatched` or `unknown` when a prompt error leaves execution uncertain. |
| `registration` | `registered` confirms the registration call succeeded. `not-scheduled` means dispatch was unconfirmed, `failed` means the registration call threw, and `not-requested` means no new registration was requested. Missing confirmation, including an inconclusive remote response, gives `unknown`. |
| `direction` | `linked` confirms the assignment call returned for `directionId`. `failed` means it threw, `unknown` means confirmation is absent, and `not-requested` means no direction was specified. A linked numeric request also returns `direction`. |

`resultDelivery.registered:true` accompanies confirmed `pending` responses. A call can throw after writing. Check `session.messages` if registration failed; do not resend or rely on a wake.
History and automatic replay describe the original call. They cannot confirm current registration or delivery. Earlier receipts without `atDispatch` retain their original fields.

If a local create or fork succeeds but the initial prompt fails, the operation stays `unknown`.
`operation.read` returns `partial: true`, `partialAction: "session-created"` or `"fork-created"` and the new `sessionId` after checking access.
Use `session.messages` to check whether the prompt arrived. A retry of the same call returns the partial outcome and leaves the session in place.

## Identity and recovery

Both the managed plugin and the local external bridge send the OpenCode tool context's session ID, message ID and `id` to the authenticated callback.
`agent-tool/call-context.ts` puts these values in `ControlOptions`. A Code Mode `execute` gives each nested call its own `id` in `core/src/codemode/tool.ts`.
The callback can identify a retry only when OpenCode or the transport preserves all three IDs.
The managed plugin retries a lost response once when the server enables recovery. The dynamic bridge can change destinations, so it leaves retries to the caller.

`createControlEntry` runs the worker policy before `createOperations().run`. The orchestrator migration installs `operationSchema` from `operation-schema.ts`.
Before routing, `operation-store.ts` claims the three IDs in a transaction. A digest of the input and claim fence detects changes to a previously claimed call.
Reordering object properties preserves the digest. A new call ID permits the same input again. An explicit board `requestId` still has its own board-level semantics.

The claimant alone can execute. Concurrent retries in one runtime await it. Another runtime sees the durable state.
An interrupted claim stays `unknown` until there is evidence of completion. There is no timeout that permits a second dispatch.
`boards.lookupPostReceipt` can recover a post committed before the operation record was updated. It checks the original author and current membership.
The machine router decides where to send an exact session ID. Its local callback runs `bindTarget` before dispatch; a remote send skips this local lookup.
If the local metadata read fails transiently, the service retries that read once. An unverifiable target stops the send with `operation_target_unavailable`.
For a local send, the binding includes a digest of the session's live directory before dispatch. The session service can return a canonical path for an alias.
Keep the original digest so a later move blocks recovery even when the prompt acknowledgement was lost.
The local ID check compares the session ID and original directory before selection and submission. A pending move also stops the send.
For `goal:true`, `bindTarget` also pins the initial owner or absence of one for the duration of the send. A takeover during configuration loading stops the send before selection.
An explicit control refusal can record `failed`, including a verified failure to resolve a reference or check a target (503) before the first selection write.
An internal exception during submission stays `unknown` even when it carries a 400 status. Wrapping the exception for transport preserves its origin.
The check reports its phase through the active claim. A failed check after switching starts or a 503 during submission leaves the outcome `unknown`.
Neither state allows another dispatch with the same request ID.
`prepareSend` records a Lead child's first automatic membership when `grantBoard` returns, before the prompt.
For a directed dispatch, `withAssignment` saves the Lead mark from `checkDirection` before routing, session creation or prompt submission.
An interrupted send or partial fork keeps that original mark. Reading or replaying the operation requires the same Lead generation, even when there is no board grant or final receipt.
`withAssignment` saves the dispatch receipt before `lead.assign` and reports an indexing error separately.
Reading history never sends a prompt, publishes a post or runs a requested action.

## Access and original fields

The tool gate, local session visibility and current agent permissions apply to history. Every lookup uses the authenticated caller.
Board reads require the original active author membership. Dispatch reads verify the destination, ownership, membership and directory.
For `to` they resolve the original selector again and recheck it. An implicit board stays implicit, so adding a second board can make the selection ambiguous.
The service refuses a receipt if it cannot confirm current access, including for a destination on another machine.

`board.read` with `fromOperation` accepts only a completed post or reply from the caller. `completedPost` verifies the original receipt and returns the original call key for the board's final checks.
`assignmentReceipts` checks the Lead and its mark before and after a page, including an empty page. One indexed query looks up the caller's assignment IDs. The service shares target and policy checks within that page.
Each result requires matching local identities, directory, owner and active membership where applicable. The original direction check pins the Lead mark. An older binding requires the same automatic board member and mark.
A former child can read its own current direction after takeover as a parentless Lead. Its retired binding must still match. Missing operations stay restricted and the former board remains inaccessible.
An independent review requires the original supervised create, the same Lead mark and direct owner, and the reviewer's persistent identity without board history. The receipt grants no contact number, board access or directory.
While a receipt check is running, the local board runtime invalidates affected session IDs on ownership or Lead changes, archive and deletion.
The page withholds affected targets and rejects a changed caller. Direct reads and replay also reject invalidated checks. These notifications cover changes observed by this runtime; SDK reads across processes remain independent.
A `to:{peer}` binding stays unavailable here because a title search would require listing sessions. Neither adapter reads messages, retries work or repairs history.

The operation table stores identifiers, state, digests and selected receipt fields. Prompts, peer titles, paths, post text, errors, scripts and assistant messages stay out of the table.
`raw:true` requests a redacted view of original fields from OpenCode's `session.message.get`. It uses the recorded message and direct tool ID or a single nested row with `metadata.openchamber.callID`.
The view admits action names, matching IDs, numeric references and selected flags. A direct original receipt must agree with the stored receipt.
OpenCode's Code Mode rows have a display budget and omit individual outputs. The script controls the outer result.
`original.unavailable` identifies missing, truncated or ambiguous evidence. `receiptUnavailable` means the original tool output could not be verified. The independently verified operation receipt remains separate.

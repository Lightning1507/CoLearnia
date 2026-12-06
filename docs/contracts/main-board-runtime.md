# MAIN board runtime — SCRUM-134

`source-s2-m5-02` · [SCRUM-134](https://faker1652005.atlassian.net/browse/SCRUM-134) · FR-06-01/03/04

## Providers

| Dependency | Evidence on main                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S2-M5-01   | [PR #200](https://github.com/Lightning1507/CoLearnia/pull/200) supplies stage geometry, normalized canvas points, SCREEN source revision and the group FRAME port. |
| S2-M4-01   | [PR #169](https://github.com/Lightning1507/CoLearnia/pull/169) implements direct transfer in the MAIN registry.                                                    |
| S2-M4-02   | [PR #174](https://github.com/Lightning1507/CoLearnia/pull/174) implements temporary election and restoration in the same registry.                                 |

The production MAIN composition attaches `board.main.command` and emits
`board.main.changed`. Import the command, ACK and delivery schemas from
`@colearnia/contracts`. The server resolves the authenticated socket and
current access from the MAIN registry. Writes require the current host in
MAIN during GUIDANCE. The live SCREEN comes from media signaling. The host
can annotate a member's screen. A member in MAIN can read the shared overlay.
The browser uses the existing stage renderer and media tracks.

## Command and delivery

- A request carries the session epoch, call generation, audience epoch, policy
  revision and UUID request ID. Snapshot additionally identifies the source.
  Mutations carry the board context and `baseVersion`. The server assigns
  the author, version and sequence. The initiating client can apply the event
  from its ACK. Other MAIN viewers receive separately fenced delivery.
- Retry with the original ID and payload after a lost ACK. A duplicate receipt
  preserves the original version. Once the bounded receipt leaves the cache,
  its stale base version still prevents a second commit. Undo removes the
  most recent remaining stroke by the current actor. Clear retains the
  board identity and advances the sequence.
- The client filters late packets by source and call/audience stamps, applies
  consecutive events and recovers gaps through a filtered snapshot. A
  visible overlay periodically snapshots to recover a dropped terminal
  event. Clear uses a confirmation dialog. The server rechecks host and
  context stamps for the confirmed command.
- Committed-event fanout uses a bounded, lossy transport and does not
  disconnect media when a peer is backpressured. Fanout uses the Workspace
  gate and the registry's current MAIN audience. Preview admits at most four
  in-flight requests process-wide and uses cached authority checked by the
  same revocation fence under that gate. Preview traffic performs no DB
  refresh and is kept outside committed stroke history.

## Lifecycle and limits

The closer is called by the MAIN cleanup consumer. Participant and host-role
cleanup preserve shared strokes. The M4 fence retires their command and
delivery rights. A MAIN scope close discards strokes and receipts for the
matching session epoch. Existing asynchronous artifact cleanup continues to
control when its ACK is complete. The media source-ended callback retires
the matching publication. An old callback cannot erase a replacement
source. A server restart discards runtime boards.

Budgets are 16 active boards per process, 16 authority operations in flight
(one per socket), 128 committed strokes and cached receipts per board,
256 KiB of stroke data per board, and at most 512 points and 16 KiB per stroke.
Preview batches are bounded at 32 points and one batch per 50 ms per board.
`MAIN_BOARD_ENABLED=false` disables server board use independently of media.
The environment setting is applied at server startup. Combined pool, queue
and media capacity still needs testing against the capacity profiles.

M3 reviews stage/source/media behavior. M4 reviews the host and audience
fence and close semantics. S2-M5-03 can reuse the stroke and sequence
primitives, alongside the group FRAME port from SCRUM-133. Temporary
committed strokes require the product decision for duration and fade.

# Bootstrap và query metadata phiên — SCRUM-80

Source: `apps/server/src/live/session-manager/session-bootstrap.ts`, `session-metadata-query.ts`; schema chia sẻ tại `packages/contracts/src/session-metadata.ts`. Dùng [model/repository SCRUM-79](../database/session-models.md), [context M1–M4](session-context.md) và [coordination chung](../runbooks/operation-coordination.md).

## Bootstrap trước readiness

`main.ts` mở HTTP health trước khi kết nối MongoDB/chạy bootstrap. Trong lúc đối soát, liveness trả `200`, readiness trả `503` và chưa tạo media runtime. Readiness chỉ đạt khi bootstrap READY cùng các điều kiện DB/media/auth hiện có. Không tạo Router, participant runtime, ticket, grant, nhóm hoặc board từ metadata cũ.

`createSessionBootstrap(database,{isOffline,prepareStaleSession,...})` có state IDLE/RUNNING/READY/FAILED, `run()`, `isReady()` và `stats()` chỉ chứa state/số phiên đã kết thúc. Run single-flight, một attempt/process; lỗi/timeout không khởi động chồng callback cleanup khác. Worker chết khi server đang chạy dùng SCRUM-91, không gọi cold bootstrap này.

1. DB chưa có cả liveSessions/sessionParticipants thì không có metadata cũ; bootstrap đạt mà không tự tạo collection/index. Nếu chỉ có một collection hoặc manifest index không khớp thì giữ lỗi, không tự migration.
2. Đọc ACTIVE/ENDING theo `_id`, từng lô 25; pageSize cấu hình nội bộ tối đa 100, maxTimeMS 5 giây. Không tải cả lịch sử hoặc mảng participant vào RAM.
3. ACTIVE chuyển ENDING bằng repository CAS. ENDING tiếp tục bước đối soát, không nhận join mới. Kiểm server vẫn offline sau await và trước mutation tiếp theo.
4. Gọi prepareStaleSession với `{sessionId,epoch,workspaceId,channelId}`. Kết quả phải echo đúng session/epoch, permissionRevoked=true và pendingInvalidated=true. cleanupPending=true được phép vì byte/ref có thể dọn sau. Không giữ transaction DB khi chờ adapter.
5. Chỉ sau xác nhận, completeEnding commit ENDED, hostUserId=null và leftAt của participation chưa rời trong một transaction. LastScope lịch sử vẫn là metadata, không phục hồi quyền nhóm/host.

Toàn lượt bootstrap có deadline monotonic mặc định **30 giây**, gồm preflight, đọc từng lô, cleanup và chờ DB. Mỗi callback cleanup vẫn tối đa 10 giây nhưng không vượt thời gian còn lại của lượt. Quá hạn tổng thì chuyển FAILED, báo lỗi cho startup và abort tín hiệu provider; không tự retry hoặc chuyển READY khi I/O đến muộn. Các điểm tiếp tục sau await kiểm deadline/abort trước mutation tiếp theo. DB transaction đã gửi đi có thể vẫn commit: không suy timeout là rollback, restart phải đọc lại state.

Một run xử lý tối đa 10.000 phiên; vượt số lượng hoặc thời gian thì giữ FAILED để đối soát phần còn lại, không báo READY với dữ liệu dở. Healthcheck staging vẫn interval 10 giây/retries 6, thêm start_period 60 giây cho thời gian kết nối/auth preflight, bootstrap 30 giây và khởi động native media. Hết budget không tự mở readiness hoặc tăng timeout theo số phiên; staging cần kiểm log và xử lý backlog/provider trước lần restart sau. Start period chỉ miễn đếm failure khởi động, không biến 503 thành healthy hoặc cho web vượt điều kiện service_healthy.

### Phối hợp M2/M5

Main inject `createStaleSessionArtifactReconciler`. Reconciler ghi marker trước rồi gọi `createColdSessionArtifactGuard` để xác minh:

- Không còn conversation SESSION/GROUP/HOST_PRIVATE của session có closedAt hoặc purgeAt thiếu, sai kiểu Date đơn, hoặc purgeAt sớm hơn closedAt.
- FRAME cùng session có state đúng chuỗi DELETE_PENDING hoặc cleanupAfter là Date đơn; mảng chứa Date, field thiếu/sai kiểu chưa được coi là đã xử lý. Guard dùng `$expr`/`$type` để kiểm kiểu chính trường, không dùng predicate `$type` khớp phần tử mảng.

Còn artifact chưa xử lý thì trả chưa xác nhận, phiên giữ ENDING và readiness `503`. Guard giữ cleanupPending=true vì không chứng minh dọn byte đã hoàn tất. Recording/file finalization thuộc miền phụ trách, không đánh READY video từ bootstrap metadata.

### Đối soát metadata của SCRUM-109

Entry `main.ts` gọi provider M2 sau khi phiên cũ chuyển ENDING và khi LIVE vẫn offline. Provider đóng conversation SESSION/GROUP/HOST_PRIVATE đúng Workspace, kênh và session, giữ mốc đóng đã ghi và đặt purge sau 24 giờ theo vòng đời cuộc họp. Nếu đã đóng mà purgeAt thiếu hoặc null, lấy closedAt gốc cộng 24 giờ. Lịch hợp lệ đã ghi được giữ qua các lần restart. FRAME đúng Workspace, session và epoch được đánh dấu DELETE_PENDING khi chưa có lịch dọn. Provider chỉ cập nhật metadata, giữ nguyên ref, storage key và quota để phần dọn byte có thể chạy sau.

Mỗi loại artifact xử lý tối đa tám batch, mỗi batch 32 hàng và truy vấn tối đa 1,5 giây. Batch ghi majority theo đúng filter và ID đã chọn. Nếu lỗi sau một batch, lần boot sau tiếp tục từ các hàng chưa đánh dấu. Guard chỉ đọc xác nhận kết quả sau batch. Nếu còn metadata chưa xử lý hoặc scope không xác minh được, phiên giữ ENDING và readiness vẫn đóng. CHANNEL, DIRECT và recording nằm ngoài phạm vi đóng này.

### Dọn byte và tham chiếu sau khi phiên kết thúc

Runtime upload dùng cùng lịch sweep và cùng bucket private đã preflight. Mỗi lượt kiểm tối đa 4 frame đến hạn và 2 cuộc hội thoại đã đóng, mỗi hội thoại xử lý tối đa một file hoặc 16 message. Frame phải khớp Workspace, session và epoch. Với phiên còn ACTIVE, frame chỉ được dọn nếu có marker groupClosedAt do closer ghi vào đúng group, đã DELETE_PENDING và tới hạn. Hội thoại GROUP đóng được purge khi tới hạn kể cả lúc phiên vẫn ACTIVE. SESSION và HOST_PRIVATE chỉ purge sau khi phiên ENDED. Job giới hạn ở dữ liệu cuộc họp.

File giữ nguyên binding và storage key trong lúc DELETE_PENDING. Job giữ lại file nếu có document khác dùng cùng bucket/key hoặc có tin ngoài hội thoại tham chiếu tới nó. Marker ghi dưới Workspace gate, HEAD/DELETE của kho chạy ngoài gate. Khi mất ACK DELETE, lượt sau thử lại từ marker. Job bỏ metadata file sau khi xác nhận dọn byte, rồi mới xóa message và conversation theo thứ tự. File WRITING chỉ được xử lý khi kho đã xác nhận đúng ID/kích thước theo [contract upload](attachment-upload.md#giới-hạn-thu-quyền-và-dọn-byte).

Provision các index dưới đây trên DB được chỉ định sau khi DBA review. Nếu `files` đã có `ix_frame_pending_cleanup` với cùng key theo đúng thứ tự và cùng options (non-unique, không sparse/partial/TTL/hidden), giữ index hiện có và bỏ qua lệnh `ix_board_frame_cleanup`. Hai tên cùng đại diện cho một index. Runtime preflight chấp nhận tên cũ khi tên chuẩn chưa có, và cả hai sweeper dùng hint theo key. Startup không tạo index. Thiếu index khiến job giữ nguyên dữ liệu và log cần cleanup. Các lượt attachment upload thường vẫn dùng preflight hiện hành.

```js
db.files.createIndex(
  { purpose: 1, storageBucket: 1, cleanupAfter: 1, _id: 1 },
  { name: 'ix_board_frame_cleanup' },
);
db.files.createIndex(
  { 'scope.sessionId': 1, 'scope.epoch': 1, purpose: 1, 'scope.groupId': 1 },
  { name: 'ix_frame_group_close' },
);
db.conversations.createIndex(
  { 'scope.sessionId': 1, kind: 1, 'scope.groupId': 1 },
  { name: 'ix_meeting_group_close' },
);
db.files.createIndex({ 'scope.conversationId': 1 }, { name: 'ix_file_conversation' });
db.files.createIndex({ storageBucket: 1, storageKey: 1 }, { name: 'ix_file_bucket_key' });
db.conversations.createIndex({ purgeAt: 1, _id: 1 }, { name: 'ix_meeting_purge' });
db.messages.createIndex({ attachmentIds: 1 }, { name: 'ix_message_attachment_reference' });
```

Trước rollout, kiểm query plan theo session của hướng cold bootstrap và xác nhận các index sweep trên build tích hợp. Transition SCOPE của DISCUSSION/ACTIVITY thu quyền runtime trước khi gọi closer. Closer đánh dấu từng nhóm theo Workspace/session/epoch, giữ lịch purge 24 giờ của chat, và chia batch 32. Rời phạm vi theo từng participant dùng hàng rào quyền và thu stream của participant đó. Khi M5 mount board thật, provider phải thu intent/ref runtime trước khi cho phép đánh dấu frame. Ca nghiệm thu với kho private và writer/reader frame/chat thật vẫn cần chạy trên bucket test riêng.

Đây là kiểm cold startup của baseline một process. Trước khi bật runtime/join, composition phải giữ điều kiện isOffline, bootstrap xong và providers đúng miền; không chạy cùng một instance app khác còn giữ các phiên này.

## Query metadata có kiểm quyền

`createSessionMetadataQuery(database,{coordinator,isReady,authorize,now?})` trả hàm:

```ts
query(auth, { workspaceId, channelId }, { limit?, cursor? })
```

Đây là service nội bộ cho M2/M4, chưa mount endpoint hoặc thêm UI lịch sử cuộc họp. Actor lấy từ auth M1 trên server. authorize phải kiểm lại auth, Workspace/channel, membership/private grant và deny barrier dưới context User → Workspace gate được truyền vào; không nhận access stamp của client. isReady phải bao gồm bootstrap/index readiness và trạng thái dừng server.

| Dữ liệu | Nội dung                                                                  |
| ------- | ------------------------------------------------------------------------- |
| Target  | workspaceId/channelId ObjectId hex                                        |
| Limit   | Mặc định 20, số nguyên 1–50, không tự coerce string                       |
| Cursor  | workspaceId/channelId/startedAt/sessionId; chỉ dùng lại trong đúng target |
| Item    | sessionId, epoch, status, startedAt, endedAt                              |
| Page    | `{items,nextCursor}`, nextCursor=null khi hết                             |

Query buộc cả Workspace và kênh, chỉ kênh LIVE với canReadContent=true; canManageChannel/OWNER/ADMIN không bỏ qua PRIVATE. Dùng index `ix_live_channel_metadata = {workspaceId:1,channelId:1,startedAt:-1,_id:-1}`, hint đúng index, primary/majority, maxTimeMS 5 giây. Đọc tối đa limit+1; sort startedAt rồi `_id` giảm dần để cursor ổn định khi trùng timestamp, không dùng ObjectId để suy thời gian nghiệp vụ. Metadata thay đổi giữa hai trang không là snapshot lịch sử toàn kênh.

Sau DB await, authorize lại. Auth hết hạn, quyền bị thu, membership incarnation/revision hoặc channel revision đổi đều không trả dữ liệu vừa đọc. DTO strict không có hostUserId, user/participant roster, lastScope, auth/access stamp hoặc token. Không dùng metadata làm LiveContext hoặc quyền xem nội dung nhóm cũ.

| Điều kiện                                      | Xử lý                                              |
| ---------------------------------------------- | -------------------------------------------------- |
| Input/cursor sai shape                         | Zod ở biên, adapter map VALIDATION_ERROR           |
| Cursor thuộc target khác hoặc stamp đổi        | CONFLICT                                           |
| Auth thiếu/hết hạn                             | AUTH_REQUIRED                                      |
| Thiếu quyền đọc hoặc sai loại kênh             | FORBIDDEN; M1 có thể trả NOT_FOUND để che đích     |
| Bootstrap/index chưa sẵn sàng, lỗi DB/provider | DEPENDENCY_UNAVAILABLE, không trả query/stack/data |

## Index và vận hành

Manifest session có thêm ix_live_channel_metadata, không thêm collection hoặc TTL. Không auto provision: DB có hai collection metadata phải có đủ index qua migration được review trước khi chạy bản mới. Thiếu index giữ `503`, không syncIndexes/drop dữ liệu để ép khớp. Test chỉ provision DB cô lập.

Với DB đã provision đủ SCRUM-79, bước bổ sung index này sau review là:

```js
db.liveSessions.createIndex(
  { workspaceId: 1, channelId: 1, startedAt: -1, _id: -1 },
  { name: 'ix_live_channel_metadata' },
);
```

Đối chiếu options/index hiện có và preflight trước khi áp dụng; lệnh này không thay validator hoặc tạo đủ schema cho DB mới. Không tự chạy từ startup.

Chẩn đoán readiness: kiểm kết nối/replica set → manifest session index → ACTIVE/ENDING chưa đối soát → provider M2/M5 cho conversation/frame. Sau khi xử lý đúng miền, restart để chạy lại cold bootstrap. Giữ các phiên đã ENDED khi rollback code, không phục hồi grant/host/nhóm từ backup metadata chỉ để làm readiness xanh.

## Kiểm chứng

[Integration test](../../apps/server/test/session-bootstrap-query.integration.ts) dùng MongoDB replica set riêng: xử lý ACTIVE/ENDING, single-flight/idempotency, readiness HTTP, lỗi index/offline/cleanup/unknown commit, artifact liên miền, pagination và ACL trước/sau await. M1 authority là fixture; DB/CAS/query/index/transaction thật. [Bằng chứng startup](../test-evidence/2026-11-10-scrum-80-bootstrap.md) kiểm entrypoint main thật và native media trên port/DB test riêng.

Contract test: `pnpm exec vitest run packages/contracts/src/session-metadata.test.ts`. DB test: `pnpm exec vitest run --config vitest.database.config.ts apps/server/test/session-bootstrap-query.integration.ts`. Các kiểm tra này không chứng minh ACL M1 production, recording/file cleanup đầy đủ hoặc browser/TURN.

Test timeout tách hai lịch sử có điều khiển: cleanup bị giữ tới sau deadline thì không được gọi completeEnding và phiên giữ ENDING; transaction completeEnding đã thực hiện ghi trước deadline nhưng bị giữ tại commit thì có thể commit sau deadline, song bootstrap vẫn FAILED/readiness 503. Ca nhiều phiên chỉ kiểm budget/readiness, không đòi tổng số ENDED đứng yên khi còn transaction đã gửi. Test commit muộn dùng MongoDB thật, chỉ trì hoãn lời gọi commit ở biên driver, không mô phỏng failover mạng.

Bootstrap truyền guard `offline` vào `completeEnding(input, assertCurrent?)`. Repository kiểm guard trước transaction, mỗi lượt callback retry, sau CAS LiveSession và sau updateMany participant trước khi trả callback cho commit. Nếu CAS đầu trả sau deadline thì không gửi lệnh ghi participant; callback ném lỗi, transaction abort, cả revision/status đầu được rollback. Ca regression giữ response của CAS sau khi ghi thật trong transaction, chờ hết deadline rồi thả, kiểm updateMany chưa từng gọi và DB vẫn ENDING/participant chưa leftAt. Guard không hủy hoặc suy rollback đối với commit đã bắt đầu gửi trước deadline.

Nhánh ACTIVE → ENDING cũng truyền `offline` vào `beginEnding(input, assertCurrent?)`, kiểm trước transaction, đầu mỗi lượt callback và sau CAS. Hai ca regression giữ response CAS tới sau deadline: lỗi `TransientTransactionError` không được gửi CAS lần hai; kết quả thành công không được gọi commit. Cả hai dùng transaction MongoDB thật, xác nhận rollback giữ ACTIVE/revision cũ, participation chưa leftAt và readiness 503.

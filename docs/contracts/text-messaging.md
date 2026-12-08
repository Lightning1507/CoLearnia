# Gửi tin, lịch sử và subscribe kênh TEXT (SCRUM-40)

PR #117 bàn giao history-only ở thời điểm đó. Phần [runtime SCRUM-113](#runtime-thread-text-scrum-113) mô tả backend thread và các điều kiện mở admission hiện hành. History đọc ACL bằng snapshot session trên pool chung, dưới gate User/Workspace hiện hành.

Contract dùng chung cho Web và API, ưu tiên tin văn bản trong kênh TEXT. Timeline và thread một cấp có cùng quy tắc quyền nhưng tải lịch sử riêng. DM, chat cuộc họp, đính kèm, avatar và recording có contract riêng. M2 cung cấp schema cho SCRUM-41/42/43/46 và M1 review cùng consumer trước khi tích hợp. Phạm vi truy vết CHAT-01 và phần văn bản của FR-13-01/02. [Nghiệp vụ](../product/messaging.md) · [FR](../product/functional-requirements.md) · [Schema](../../packages/contracts/src/text-messaging.ts)

| Transport                                                         | Dữ liệu vào                                                                    | Kết quả                                                                                                  |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/channels/:channelId/messages`                       | Params `channelId`, body `clientMessageId, text, rootMessageId?`               | HTTP 201 với `outcome: created` hoặc 200 với `outcome: existing`. Cả hai trả `message`.                  |
| Socket `message.send`                                             | `{ requestId, payload: { channelId, clientMessageId, text, rootMessageId? } }` | Ack cùng DTO với REST.                                                                                   |
| `GET /api/v1/channels/:channelId/messages`                        | Params `channelId`, query theo chế độ bên dưới                                 | Trang tin gốc với `scope.rootMessageId: null`.                                                           |
| `GET /api/v1/channels/:channelId/messages/:rootMessageId/replies` | Params `channelId, rootMessageId`, query theo chế độ bên dưới                  | Trang reply của đúng root.                                                                               |
| Socket `conversation.subscribe`                                   | `{ requestId, payload: { channelId, rootMessageId, afterCheckpoint? } }`       | Ack trả `scope, subscriptionId, syncToken, throughCheckpoint`.                                           |
| Socket `conversation.unsubscribe`                                 | `{ requestId, payload: { subscriptionId } }`                                   | Ack `data: null`. Đóng lặp trên cùng kết nối an toàn.                                                    |
| Socket `message.created`                                          | Server phát `{ subscriptionId, message }`                                      | Gộp theo ID và chỉ áp dụng cho subscription/phạm vi đang mở.                                             |
| Socket `conversation.invalidated`                                 | Server phát `{ subscriptionId, reason }`                                       | `ACCESS_REVOKED` thu quyền và xóa cache liên quan. `RESYNC_REQUIRED` yêu cầu lượt mới nếu vẫn còn quyền. |

Body gửi tin văn bản giữ nguyên khoảng trắng quanh nội dung, từ chối chuỗi chỉ có khoảng trắng hoặc chứa surrogate đứng một mình, và giới hạn 4.000 Unicode code point. Bỏ `rootMessageId` khi gửi tin gốc. Server gán `senderId` từ session. Body gửi chuẩn hóa UUID `clientMessageId` về chữ thường trước khi tra khóa retry và lưu. Gửi lại cùng `clientMessageId` trong cùng hội thoại và người gửi, với cùng text và root, trả tin cũ sau khi kiểm quyền hiện tại. Cùng khóa nhưng khác text hoặc root trả `CONFLICT`. Khi ACK mất hoặc commit chưa rõ, giữ nguyên khóa và payload khi thử lại. `requestId` dùng để tra lần gọi. [Quy ước API](api-conventions.md)

Ví dụ body gửi tin gốc.

```json
{
  "clientMessageId": "10000000-0000-4000-8000-000000000002",
  "text": "Chào nhóm 👋"
}
```

## Đính kèm tệp vào tin gốc TEXT (S2-M2-02)

REST POST và socket `message.send` nhận thêm `attachmentIds` tùy chọn. Khi có trường này, gửi từ một đến bốn `fileId` STAGED khác nhau theo thứ tự hiển thị và giữ phần text hợp lệ hiện có. ID file hex được chuẩn hóa chữ thường. Client giữ nguyên thứ tự, text và `clientMessageId` khi đối soát. Đổi thứ tự, thay file hoặc bỏ file khi dùng lại ID tin là `CONFLICT`. Dedupe trả tin cũ trước khi kiểm lại STAGED của file đã bind.

Server kiểm quyền kênh và hội thoại hiện hành dưới gate User/Workspace. Provider bind dùng cùng MongoDB transaction với ledger, commit sequence và message insert. CAS kiểm đúng uploader, auth session, Workspace/kênh/conversation, stamp membership và channel, hạn STAGED, bộ lưu trữ và object STORED. Mỗi file sang READY với binding MESSAGE và bỏ lịch cleanup STAGED. Hỏng một CAS thì rollback cả batch. Reply, DM và chat họp cần consumer và authority riêng, với luật chỉ ảnh của chat họp theo nguồn product.

ACK gửi có attachment trả `message.attachments` theo đúng thứ tự. Mỗi item chỉ có `fileId`, `originalName`, `mimeType` và `byteSize`, được chụp từ file đã bind trong transaction. History/snapshot/catch-up dùng `X-CoLearnia-Text-Attachments: 1` và socket `message.created` dùng handshake `textAttachments: true` để nhận cùng metadata. Tin cũ và client chưa opt in giữ DTO trước đây. Metadata tin nhắn không cấp quyền tải. S2-M2-03 đọc file READY đã bind và kiểm quyền hiện hành trước khi phát byte.

UI kiểm readiness trước khi cho chọn tệp. Khi upload chưa khả dụng, vẫn gửi được tin văn bản. Bản nháp giữ `uploadId` và receipt STAGED trong RAM theo scope kênh. Đóng panel hủy request đang chạy và bỏ tham chiếu byte local. Mở lại có thể tra cùng `uploadId`. Nếu server chưa có tệp và byte local đã bỏ, người dùng cần bỏ mục đó và chọn lại. Thu quyền dọn cả bản nháp tệp cùng bản nháp text. Mất ACK tin nhắn giữ payload gốc trong outbox, đối soát qua event/lịch sử hoặc thử lại đúng ID. Tệp stale cần chọn lại cho intent mới.

Admission vẫn dùng các cổng TEXT send và [upload private](attachment-upload.md), gồm ledger/preflight, quota, validator/index và bucket private. Không thêm env hoặc migration. Mỗi tin giữ tối đa bốn snapshot metadata nhỏ. History opt-in dự trù thêm tối đa `4 × 1280` byte mỗi tin trong budget hiện hành.

## Lịch sử, dữ liệu cũ và tải bù

Trang trả `{ mode, scope, items, nextCursor }`. `nextCursor: null` đánh dấu hết trang. `limit` mặc định 30, nhận số nguyên từ 1 đến 50. Cursor, checkpoint và sync token là chuỗi opaque tối đa 2.048 ký tự URL-safe. Client lưu và gửi lại nguyên giá trị. Server xác minh tính hợp lệ và ràng chúng với scope, hướng đọc và lượt tương ứng. Cách ký hoặc lưu token thuộc triển khai SCRUM-43.

- **`history`** là mặc định. Đọc từ mới tới cũ theo `(createdAt, id)` với `cursor` tùy chọn. Timeline lọc tin gốc, thread lọc theo root. DTO có thể thiếu `commitSeq` khi đọc dữ liệu cũ. Server dựng DTO từ dữ liệu đã lưu, lấy số reply hợp lệ cho tin gốc và bỏ `replyCount` ở reply.
- **`snapshot`** dùng ở lần mở đầu hoặc khi cần tạo lại baseline. Query có `syncToken` và `throughCheckpoint` từ ACK, trả trang mới nhất tới mốc cố định `H` cùng `throughCheckpoint`. Trang cũ hơn dùng `nextCursor` của snapshot với chế độ `history`. Server giữ hàng cũ chưa có `commitSeq` trong baseline và lịch sử thông thường. Nếu dữ liệu hoặc epoch không còn tương thích với checkpoint, mở snapshot mới theo quyền hiện hành.
- **`catch-up`** đọc tăng dần theo commit trong khoảng `L < commitSeq <= H`. Gửi `syncToken`, `afterCheckpoint` (`L` đã hoàn tất), `throughCheckpoint` (`H` từ ACK) và `cursor` nếu có. Giữ nguyên `L/H` và token qua từng trang. Mỗi tin trong catch-up có `commitSeq` dương trong miền số nguyên an toàn. Một trang có thể rỗng vì không có tin của scope đó.

Ví dụ query tải bù. Các giá trị dưới đây minh họa hình dạng, token thật do server cấp.

```text
?mode=catch-up&afterCheckpoint=checkpoint.L&throughCheckpoint=checkpoint.H&syncToken=sync.token&limit=30
```

Gắn listener trước subscribe và giữ event trong bộ đệm có giới hạn. Đối chiếu `subscriptionId` khi có ACK, bỏ event của lượt cũ, gộp tin theo ID. Chỉ lưu checkpoint mới sau khi hoàn tất snapshot hoặc tải đủ các trang tới `H`. Event có `commitSeq` cao hơn hoặc khoảng trống do timeline và thread dùng chung bộ đếm không đổi checkpoint. SCRUM-43 nối tín hiệu `RESYNC_REQUIRED` và lượt đối soát định kỳ theo SCRUM-38. Tin vừa tạo và event mới mang `commitSeq`; ACK trả tin đã có có thể mang DTO cũ thiếu trường này. [Bằng chứng SCRUM-38](../test-evidence/2026-11-09-scrum-38-history-sync.md)

## Runtime thread TEXT (SCRUM-113)

Các endpoint `messages`, `messages/:rootMessageId/replies` và `thread-reply-counts` dùng quyền kênh TEXT cùng admission hiện hành. Reply dùng cùng ledger, transaction và schema attachment với timeline. Transaction cập nhật `replyCount`, `replyCountRevision` và bind file cùng khi ghi reply. Hai index phân trang và tải bù hiện tại đã có `rootMessageId`; không cần tạo index mới. Root cũ thiếu `replyCountRevision` trả revision 0. Gửi file trong reply dùng luồng upload/download TEXT hiện hành.

- History thường và đối soát count cần auth/Workspace/TEXT preflight và budget `history` trong `MESSAGING_BUDGET_JSON`.
- Subscribe, snapshot/catch-up và event cần `TEXT_SYNC_LIMITS_JSON`, index commit-order và đúng messaging revocation port đã bind vào coordinator cùng adapter LIVE. Subscribe/fanout còn cần budget `subscription`; các trang đọc vẫn dùng budget `history`.
- REST POST và socket `message.send` cần budget `text`, `TEXT_SEND_RECOVERY_JSON`, ledger đã qua preflight và cổng sync sẵn sàng. Bind/tải tệp reply cần cả upload/download private tương ứng.

SCRUM-105 ghép panel theo các API này. Trạng thái cấu hình và nghiệm thu browser/R2 trên staging cần xác nhận riêng.

## Đồng bộ số reply trên timeline

- Khi một reply mới commit, server phát `thread.reply-count.updated` đến subscription **timeline** còn quyền của kênh. Payload gồm `subscriptionId, channelId, conversationId, rootMessageId, replyCount, revision`. `replyCount` là số tuyệt đối sau commit, và `revision` là `commitSeq` của reply đó. Server lấy số đếm nhất quán với revision từ lần commit. Retry cùng `clientMessageId` trả tin đã có và không tạo mutation số đếm mới. `message.created` của reply vẫn đi theo scope thread.
- Để đối soát, `POST /api/v1/channels/:channelId/thread-reply-counts` nhận `{ rootMessageIds }` gồm 1–50 ID khác nhau và trả `{ channelId, conversationId, counts: [{ rootMessageId, replyCount, revision }] }`. Server kiểm quyền nội dung như đọc timeline và chỉ chấp nhận root thuộc đúng hội thoại. Response thành công có đúng một kết quả cho mỗi ID yêu cầu. Đọc count và revision từ cùng trạng thái đã commit. Revision là commitSeq mới nhất đã làm đổi count của root, hoặc 0 nếu root chỉ có dữ liệu baseline chưa được đánh số. Count baseline vẫn bao gồm reply hợp lệ cũ. Mọi thay đổi count sau baseline phải tiến revision.
- Client kiểm scope, subscription hoặc lượt tải hiện hành và chỉ áp dụng revision lớn hơn revision đang giữ cho từng root. Count từ DTO lịch sử chưa có revision chỉ dùng để khởi tạo khi chưa có count đã đối soát. Client đối soát các root đang hiển thị sau khi tải timeline, sau reconnect/`RESYNC_REQUIRED` và theo lượt đối soát định kỳ của SCRUM-38. Chia nhóm tối đa 50 ID, gộp lượt đang chạy và bỏ response của lượt cũ hoặc sau khi thu quyền. Cơ chế này đọc lại được root cũ nằm trước checkpoint. Event count và lượt đọc count không nâng checkpoint lịch sử.

## Quyền và lỗi

Server lấy actor từ session và tra hội thoại bằng channelId, sau đó kiểm membership và quyền nội dung kênh TEXT mỗi lần gửi, đọc, subscribe và trước fanout. Với PRIVATE cần có grant còn hiệu lực. Root phải là tin gốc cùng hội thoại và còn truy cập được. Khi thu quyền, server dừng history/fanout, thu subscription và hủy lượt đang tải. [Contract quyền M1/M2](messaging-access.md)

- ID, payload hoặc cursor sai định dạng dùng `VALIDATION_ERROR`. Cursor khác kênh, root, chế độ hoặc lượt bị từ chối khi kiểm quan hệ.
- Thiếu session dùng `AUTH_REQUIRED`. Thiếu quyền dùng `FORBIDDEN` hoặc `NOT_FOUND` theo quy tắc che giấu tài nguyên.
- Lượt cũ hết hạn hoặc mất hiệu lực trả `CONFLICT` khi actor vẫn có quyền biết scope. Client mở lượt mới từ checkpoint hoàn tất hoặc snapshot nếu checkpoint cũ hết hiệu lực.

Ví dụ ACK từ chối. Fixture kiểm hình dạng lỗi, dữ liệu cũ và phân trang. Kiểm ACL, xác minh chữ ký token, migration và đường gửi thật thuộc các task tích hợp.

```json
{
  "error": { "code": "FORBIDDEN", "message": "Bạn không có quyền đọc kênh này." },
  "requestId": "10000000-0000-4000-8000-000000000001"
}
```

[Bảng lỗi](error-codes.md) · [Fixture kiểm schema](../../packages/contracts/src/text-messaging.test.ts)

## Triển khai SCRUM-43 và điều kiện bật

Backend đã có adapter `conversation.subscribe/unsubscribe`, snapshot/catch-up cho **tin gốc kênh TEXT** và fanout có kiểm quyền. [Service](../../apps/server/src/messaging/text-service.ts) dùng cùng Database/pool, admission và User/Workspace coordinator với history. H được đọc majority và registry được cài trong cùng đoạn giữ gate; writer dùng chung gate không thể commit vào khoảng giữa hai bước. Catch-up đọc majority theo `commitSeq`, giữ nguyên L/H qua mọi trang. Snapshot giữ cả dữ liệu baseline chưa có sequence; cursor đọc lịch sử cũ từ snapshot tiếp tục giữ giới hạn H.

Checkpoint ký HMAC với miền riêng, gồm incarnation registry, kênh, hội thoại và sequence; không dùng timestamp hoặc ID làm checkpoint. Incarnation này không phải epoch của cuộc gọi LIVE. Token ngẫu nhiên tra trong registry, ràng phiên auth, lease/connection, scope và snapshot membership/incarnation/revision/kênh. Mỗi trang vẫn kiểm ACL thật dưới gate. Lease đóng, hết hạn, registry restart hoặc thay revision thì token cũ không cho hoàn tất lượt. Cursor catch-up ký và ràng đúng subscription; token/cursor không cấp quyền đọc. Format opaque là chi tiết implementation để M1 review, không phải API cho client giải mã.

[Controller client](../../apps/web/src/features/text/text-sync.ts) gắn listener trước subscribe, giữ buffer có giới hạn event/byte, tải hết các trang catch-up, gộp theo ID và chỉ công bố checkpoint H sau khi toàn lượt thành công. Snapshot đầu chỉ mở cửa sổ tin mới nhất; `olderCursor` dùng cho cuộn đọc lịch sử, không buộc tải toàn bộ lịch sử cũ để mở timeline. Event sau H không tiến checkpoint. Web hiện tại đối soát khi mở kênh, kết nối lại, gửi thành công, thử lại thủ công hoặc nhận `RESYNC_REQUIRED` khi đang live. Web không đối soát định kỳ. Tin có event bị mất mà không có tín hiệu sẽ xuất hiện sau lượt đồng bộ kế tiếp. ACCESS_REVOKED và lỗi auth/quyền xóa cache/checkpoint; timeout, overflow, disconnect, token hết hiệu lực hoặc trang sai scope không công bố trạng thái live của lượt đó. Nếu checkpoint không còn dùng được hoặc catch-up vượt trần projection/page, controller bỏ checkpoint và thử một snapshot hữu hạn. Consumer phải `stop()` khi đổi danh tính/phạm vi/logout; cache chỉ nằm trong bộ nhớ.

Web khai báo `textPersistentSubscription: true` trong handshake để duy trì nhận tin theo vòng đời socket và phiên đăng nhập. `leaseMs` vẫn giới hạn thời gian dùng sync token cho snapshot/catch-up. Việc hết hạn token không tự hủy subscription đã đăng ký theo tùy chọn này. Server vẫn kiểm quyền khi phát từng tin và thu subscription khi socket ngắt, phiên hết hạn hoặc quyền bị thu. Client cũ giữ vòng đời lease trước đây.

Trong cùng Workspace và phiên đăng nhập, Web giữ tối đa hai kênh TEXT đã mở gần nhất trong RAM, mỗi kênh có controller và subscription riêng. Đổi kênh chỉ hiện panel được chọn. Các subscription vẫn tính vào giới hạn runtime hiện hành. Nếu subscribe của kênh đang xem trả `SERVER_BUSY` khi còn kênh ẩn, Web đóng kênh ẩn và thử lại tối đa ba lần trong lượt đang chạy. Nếu đổi kênh trong lúc đợi, kênh cũ không thử tiếp. Kênh rời nhóm hai kênh gần nhất, kênh bị thu quyền hoặc thiếu trong danh sách kênh hiện hành sẽ được đóng và dọn dữ liệu. Đổi Workspace hoặc đăng xuất dọn cả hai.

Registry cung cấp `MessagingRevocationPort` với fence đồng bộ và watermark generation, cleanup idempotent chỉ thu resource cũ. **Main chỉ cho subscribe khi chính port này đã được bind cùng adapter LIVE thật vào coordinator thu quyền**, có index sync, cấu hình resource và budget history/subscription. Không bind LIVE giả để mở tính năng. Ở snapshot SCRUM-43, composition LIVE còn chờ các port SCRUM-88. Điều kiện admission hiện hành được ghi tại [runtime SCRUM-113](#runtime-thread-text-scrum-113).

Trong snapshot history-only của PR #117, REST POST và `message.send` còn bị vô hiệu hóa. Hook fanout chỉ được gọi sau kết quả commit xác định; commit chưa rõ hoặc event bị mất cần lượt đối soát, không tự suy rollback hoặc nâng checkpoint. Bản sửa này không đóng P2/recovery của đường gửi.

SCRUM-47 nối controller vào [TextChannel](../../apps/web/src/features/text/TextChannel.tsx) ở luồng đăng nhập `/workspaces/:workspaceId`, dùng [adapter REST/Socket.IO](../../apps/web/src/features/text/text-api.ts). UI nhận dạng từ session, gửi CSRF cho REST POST và handshake, giữ nguyên clientMessageId khi retry. Projection mặc định 500 tin/2 MB, buffer 128 event, tối đa 64 trang/lượt, trang 30 tin và deadline lượt 12 giây. Trang 30 tin tách khỏi trần projection để phù hợp budget response của history. Controller cũ giữ hành vi khi không truyền tùy chọn `pageSize`. Thu quyền xóa projection/checkpoint, unmount composer/outbox/draft và reset cache danh sách kênh của Workspace đang mở. Đổi danh tính/kênh hoặc logout dừng controller/socket và hủy request cũ. ACK subscribe đến sau abort phải trả lease lại bằng unsubscribe.

Ở snapshot SCRUM-47, route `/workspace` là fixture SCRUM-46. Đợt đó bàn giao timeline TEXT, trước khi có runtime thread/reply-count SCRUM-113. Bằng chứng SCRUM-47 dùng hai tài khoản đăng ký thật, Mongo/HTTP/Socket.IO và adapter messaging/LIVE thật trong harness dùng database riêng. Điều kiện admission hiện hành xem tại [runtime SCRUM-113](#runtime-thread-text-scrum-113). [Bằng chứng SCRUM-47 và điều kiện bàn giao](../test-evidence/2026-11-19-scrum-47-text-chat.md) · [Bàn giao SCRUM-43](../test-evidence/2026-11-18-scrum-43-text-sync.md)

### Projection nhỏ và ngân sách byte của controller

Kích thước trang không vượt `limits.messages` hoặc giới hạn contract. Snapshot chưa vừa budget được đọc lại với limit nhỏ hơn trong cùng lease/H; không lấy cursor từ trang đã bị bỏ. Nếu một tin tối thiểu vẫn vượt trần, controller trả `blocked` cùng `PROJECTION_CAPACITY`, hủy lease và dừng tự resync; cần cấu hình/controller mới. Byte budget không mã hóa được `[]` bị từ chối trước I/O. Đây là trạng thái chưa đồng bộ, không có checkpoint hoàn tất. Consumer SCRUM-47 cần hiển thị lỗi cấu hình/tài nguyên này; không tự tăng trần để giấu lỗi. Xem regression P2 trong evidence SCRUM-43.

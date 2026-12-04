# SCRUM-120 — UI DISCUSSION, host và slot cộng tác

## Snapshot và môi trường

Ngày 03/12/2026, 13:19–13:35 Asia/Bangkok (UTC+7). Nhánh feat/SCRUM-120-discussion-host-ui, HEAD nền 790b152 cộng working-tree delta SCRUM-120; chưa có commit triển khai/image deploy. Windows, PowerShell, Node v26.13.1, pnpm 11.5.2. Không reset/seed/migrate DB người dùng; GR2 không bị sửa hoặc stage.

## Kiểm tra đã chạy

- Frozen install đồng bộ với main đạt. Build contracts và typecheck web đã chạy; typecheck từng phát hiện gọi sai method shutdown trong fixture và đã sửa.
- Vitest gần thay đổi chạy bốn file discussionRuntime.test.ts, RoomManagementPanel.test.ts, RoomCollaborationSlots.test.ts và MainCallProvider.test.ts: 19/19 đạt, exit 0. Test sử dụng protocol/provider stub, không phải ACL hay chat/media thật.
- Native media smoke đạt, exit 0: worker/Router Opus/VP8. Không suy ra browser media hoặc TURN.
- pnpm check đạt, exit 0: harness/format/lint/typecheck/test/build; 115 file, 1454 test. Build web còn cảnh báo chunk lớn hơn 500 kB như nền hiện hành; không tăng giới hạn để giấu cảnh báo. Lượt trước dừng ở lint fixture thiếu export; đã sửa, không thêm ignore hoặc giảm check.
- git diff --check đạt.

Các ca regression gồm: eligibility xuyên scope; response trễ sau đổi audience/abort; revision danh sách stale; lost ACK/pending/completed+cleanupPending giữ đúng identity; đóng projection bỏ command/ACK cũ; chọn host trong DISCUSSION và chờ projection cấp role; reset target trước confirm khi policy/host đổi; tạo roster/join/leave/close/closeAll; nhóm bị bỏ khỏi projection mất nút join; hai cặp Host khác nhau có lifetime riêng, không tự đổi đích; abort khi mất context/unmount; StrictMode không giữ signal đã abort hoặc đọc eligibility hai lần; board không mount khi thiếu readBoard; entry MainCallProvider đổi panel giữ nguyên owner và srcObject/video stage.

## Browser UI fixture

In-app Chromium, viewport hiển thị 1280×720, Vite local 127.0.0.1:5197. Mở /test/browser/room-management/index.html với RoomShell, CallControllerProvider và component consumer thật; authority/command response giả lập, không có auth/server/capture/RTP. Không dùng dữ liệu người dùng.

Đã thao tác và quan sát: chọn Bình đang ở GROUP cho transfer, mở confirm, nhận thông báo stale giả lập; mở form nhóm thấy tên/mục đích/roster tách số người hiện diện; chuyển Người tham gia → Chat → Bảng; chọn Everyone đúng MAIN rồi đưa projection về syncing, đích biến mất và khi phục hồi ở Chưa chọn; board/provider vắng hiển thị chưa khả dụng. Kiểm theme sáng/tối, panel cuộn và focus heading. Không có console error trong lượt UI này. Fixture luôn ghi rõ không có server/media thật.

Sau lượt UI, hot reload trong lúc sửa source phát hiện root fixture bị tạo lặp. Đã nối HMR dispose để unmount root, abort runtime và shutdown owner cũ. Format/lint/typecheck web chạy lại đạt; mở tab sạch, chủ động chạm mtime module, log Vite xác nhận hot updated và danh sách console error rỗng; Chat còn thao tác được. Thay đổi sau pnpm check này chỉ ở cleanup của browser fixture và evidence, không đổi app runtime. Dev server kiểm thử đã được dừng sau khi kiểm.

## Chưa nghiệm thu

Chưa chạy hai tài khoản qua app auth/production socket cho create/join/leave/close và chuyển host từ GROUP về MAIN; chưa kiểm host mất mạng/hoàn quyền qua mạng thật, revoke trong lúc chọn trên backend, camera tiếp tục/mic tắt, outsider RTP, năm người, TURN hoặc staging. Các lifecycle server đã có nguồn/test riêng nhưng không được gọi là đã kiểm lại trong delta UI này.

Provider Chat/HostInbox của M2-05 và Board của M5 chưa được mở trong entry hiện tại. Test cặp dùng provider stub, không chứng minh history/read-back/reply/ảnh thật; chưa mở artifact bền mới nên không có bằng chứng hot/cold closer cho consumer thật. Không tự chọn conversation hoặc gọi mọi nhóm từ Workspace roster. M2 sở hữu evidence hai nhóm hỏi/host MAIN đọc bù/trả lời từng cặp khi provider mở.

## Tự kiểm trên app thật trước bàn giao

1. Chạy cặp server/web cùng build, ít nhất host H và member A/B bằng profile/tài khoản riêng còn quyền kênh. Không dùng fixture để xác nhận runtime.
2. Từ Workspace/lobby vào MAIN, tạo DISCUSSION có tên/mục đích/roster. Người được chọn tự Vào nhóm; số người hiện diện không tăng chỉ vì roster. Người ngoài roster không có nút từ canJoin.
3. H mở panel, chọn A đang DISCUSSION và xác nhận chuyển host. Kiểm A về MAIN theo projection, H thành member, host mới hiện đúng và thiết bị không tự bật thêm. H rời không kết thúc phiên sau khi đã bàn giao; host còn giữ quyền rời vẫn phải xác nhận end.
4. Trong lúc picker mở, target rời/revoke hoặc host đổi; kiểm stale, reset selection và tải lại trước gửi mới. Mất ACK/pending giữ cùng request, completed+cleanupPending không tự cấp scope và không bị kẹt như pending.
5. Leave/close một/close tất cả, nhóm từng có người rỗng và disconnect/rejoin: chỉ các nhóm còn được projection cho phép mới có join, mic về MAIN tắt và camera đang bật theo policy hiện hành. Kiểm chat/board cũ bị thu bởi provider tương ứng trước khi mở artifact thật.
6. Mở/đóng panel nhiều lần, giảm chiều rộng, reconnect và logout; media/controller không nhân đôi, callback đời cũ không thay call mới. Chỉ ghi log đã che credential; không đính cookie/ticket/token.

Bàn giao interface: [RoomShell controls](../contracts/room-shell-controls.md). Reviewer M4/M5; M2 xác nhận dùng slot. Chưa chuyển ticket Done hoặc tự commit/push/deploy.

## Rà bug sau triển khai — 03/12/2026

Người dùng yêu cầu rà lại và sửa ngay nếu có lỗi. Đã tái hiện bằng regression trước khi sửa:

1. Ready → syncing/error → closed đều đưa cursor về null; so sánh key trước status làm bỏ sót terminal. ACK trễ vẫn gọi resync và có thể giữ intent retry. Sửa status closed trước key, giữ cờ terminal và bỏ intent/read/ACK cũ; kiểm lại sau notify và trước emit để teardown đồng bộ không gửi thêm request.
2. Đồng bộ lại phòng giữ nguyên policy revision xóa eligibility nhưng lastReadKey ngăn đọc lại. Sửa explicit resync cho phép một read mới khi snapshot về ready, vẫn dedupe và không polling khi read lỗi.
3. Slot giữ tham chiếu object cặp do provider cung cấp. Provider sửa cache rồi rerender có thể đổi conversation/người nhận mà chưa có lựa chọn mới. Regression đổi object cache xác nhận lỗi; sửa copy/freeze conversationId và metadata hai bên, readonly các participant trong type bàn giao.

Sau sửa: bốn file regression liên quan đạt 25/25, exit 0; gồm các ca mới syncing/error → closed, refresh cùng revision, cache mutation và teardown trong notify. Native media smoke chạy lại đạt. pnpm check toàn repo đạt, exit 0: 115 file/1460 test, harness/format/lint/typecheck/build qua; cảnh báo chunk web >500 kB giữ như trước. Không coi regression provider giả là bằng chứng chat/ACL/media thật. Không đổi server/schema/env, không commit/push, giữ GR2.

## Sửa sau review PR 186 — 04/12/2026

Nền 0cbb51c, nhánh feat/SCRUM-120-discussion-host-ui cộng working-tree delta; chưa commit/push. Reviewer chỉ ra resync tự động cùng revision: clearEligibility xóa danh sách/read nhưng giữ lastReadKey, khác với đường runtime.resync chủ động đã được kiểm trước. Hai regression runtime chạy trước sửa đều tái hiện lỗi: danh sách vẫn idle và read mới không được phát khi read cũ còn pending.

Sửa clearEligibility để reset marker cùng data/token. Thêm regression UI tái hiện React gộp syncing → ready vào cùng lượt render; riêng reset marker vẫn để select disabled. Effect panel nay xét eligibility idle khi projection ready, không chỉ key/ready prop; loading/ready/error không tự gửi request mới.

Regression gần thay đổi: bốn file đạt 29/29, exit 0. Bao gồm resync tự động không gọi runtime.resync, cùng binding/revision, read mới được gộp, ACK/finally cũ không ghi đè hoặc xóa pending mới, read lỗi không tự retry và picker trở lại khả dụng khi React coalesce. pnpm check đạt, exit 0: 115 file/1464 test, harness/format/lint/typecheck/build qua; native media smoke chạy lại đạt. Cảnh báo chunk web >500 kB giữ như trước. Không thay server/ACL/schema/env; giữ nguyên GR2 và .review-artifacts. Lượt này không chạy lại browser hay hai tài khoản/media/TURN thật; các giới hạn nghiệm thu nêu trên tiếp tục có hiệu lực.

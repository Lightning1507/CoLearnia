# PRIVATE access — provisioning và kiểm SCRUM-103

[Contract](../contracts/private-channel-access.md), [evidence và giới hạn](../test-evidence/2026-12-02-scrum103-private-access.md).

## Cấu hình / áp dụng

Không có env mới hoặc thay image/proxy. Tái sử dụng SESSION_SECRET, auth/CSRF, Mongo replica set, TEXT và MAIN/media runtime hiện hành. Không bật provider giả để vượt admission. Startup chỉ đọc index/validator; thiếu preflight thì PRIVATE API 503, không tự migrate dữ liệu.

Grant giữ schema/index SCRUM-26, thêm optional grantOperation và hai index `uq_grant_operation` (partial unique operationId), `ix_grant_pending` (state/_id). Trước vận hành cần người có quyền review delta, backup/quy trình rollback và đúng database. Lệnh **check chỉ đọc**, không in URI/receipt/nội dung:

```sh
pnpm --filter @colearnia/server exec tsx --env-file-if-exists=../../.env scripts/private-access-preflight.ts check
```

`check` trả exit **0** khi cả hai index và validator đều sẵn sàng, **1** nếu thiếu/sai một trong hai hoặc kiểm tra lỗi. Khi exit khác 0, dừng rollout để đối soát/provision; không chỉ dựa vào việc script đã in trạng thái. Chế độ `check` không tạo/sửa collection, index, validator hoặc grant.

Sau review, operator chạy `apply` cùng cách cấp env và xác nhận APPLY. Script chỉ collMod validator +tạo hai index trên collection đã tồn tại; không reset/seed/update grant. Dừng khi validator custom hoặc dữ liệu không phù hợp. Không tự drop index để ép xanh. Chạy check lại và restart reviewed build. Agent không chạy apply trên local/staging của người dùng trong task.

Không downgrade về build bỏ qua grantOperation.PENDING khi còn intent. Đối soát/drain trước downgrade; không xóa receipt/fence để mở quyền. API quản trị mới yêu cầu grant validator/index mới, nội dung vẫn kiểm PENDING ngay trước recovery. Bật thực TEXT/LIVE và bind adapter trước REMOVE; chưa bind trả 503 trước chấp nhận intent. Upload/File consumer cần R2 private và upload preflight riêng theo runbook M2.

## Kiểm và bàn giao

OWNER/ADMIN mở Workspace → Quản lý kênh → PRIVATE → Quản lý quyền. Người quản trị chưa có grant xem danh sách được nhưng nội dung bị chặn; thêm chính mình để mở nội dung. Hai tài khoản kiểm thêm/gỡ/re-add, revision cũ, mất response và kiểm kết quả. Hai trang list khác revision phải tải lại trước mutation. Membership cũ/PENDING bị từ chối, rejoin không hồi PRIVATE.

Khi gỡ người đang TEXT/LIVE: thu đúng channel, auth/Workspace khác vẫn dùng. Re-add không mở transport hoặc STAGED upload cũ; lịch sử/READY attachment còn lưu được xem theo quyền mới. Kiểm DOM và browser riêng, không coi native transport là bằng chứng mic/camera/TURN.

Test dùng Mongo test UUID riêng (port ví dụ 27039), không MONGO_URI ứng dụng, không mount volume người dùng:

```sh
COLEARNIA_DB_TEST_PORT=27039 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/private-access.integration.ts tests/integration/private-access-runtime.integration.ts apps/server/test/attachment-upload.integration.ts tests/integration/workspace-members-runtime.integration.ts
COLEARNIA_DB_TEST_PORT=27039 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/private-access-preflight.integration.ts
pnpm exec vitest run packages/contracts/src/private-channel-access.test.ts apps/server/src/workspaces/private-access-service.test.ts apps/web/src/features/channels/PrivateChannelAccess.test.ts
pnpm check
pnpm media:smoke
```

M2 nhận privateGrantRevision/writer fence/bind regression; phải kiểm kho private thật và stream download/Range tại consumer. M4 nhận PRIVATE_CHANNEL_ACCESS đúng membership incarnation/channel cutoff, receipt completed/cleanupPending, ca MAIN native và đầu vào S2-M4-08. Những ca chưa chạy ở provider/gate không được đánh dấu đã đạt từ fixture storage.

## Fixture browser thủ công (opt-in)

Chỉ chạy trên Mongo test riêng, không mount volume ứng dụng:

```sh
COLEARNIA_PRIVATE_BROWSER=1 COLEARNIA_DB_TEST_PORT=27039 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/private-access-browser.integration.ts
PORT=3107 pnpm --filter @colearnia/web exec vite --host 127.0.0.1 --port 5182 --strictPort
```

Tài khoản tổng hợp của fixture: `scrum103-owner@example.test`, mật khẩu `Test103Browser!2026`; không phải credential người dùng/local/staging. Dừng bằng tạo file `/tmp/colearnia-scrum103-browser-stop`, chờ fixture tự dọn DB rồi dừng Vite. Nếu sentinel còn từ lượt chạy trước, người chạy kiểm và xóa đúng sentinel đó trước lượt mới. Fixture có native media test port 40188: không chạy cùng suite MAIN khác đang giữ cổng này; không tăng timeout hoặc bỏ assertion khi gặp port conflict.

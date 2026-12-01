# Vận hành link mời Workspace — SCRUM-100

[Contract](../contracts/workspace-invitations.md). Một process app, shared coordinator và pool hiện hành;
không thêm Redis/worker/queue độc lập. Ghi/query có maxTimeMS 5 giây, transaction dùng budget nền.

## Cấu hình

- `INVITATION_ACTIVE_KEY_ID`: ID khóa ghi mới, ASCII chữ/số/underscore/dash, 1–64 ký tự.
- `INVITATION_KEYS_JSON`: JSON object map keyId -> 32 byte khóa AES, base64url canonical không padding;
  tối đa 32 khóa, JSON tối đa 16 KiB. Cấp qua secret management của server. Không dùng SESSION_SECRET
  làm khóa AES, không sinh lại ở mỗi restart và không đặt dưới VITE_*.
- Thiếu/sai cấu hình: app vẫn chạy các tính năng khác, Invitation API trả503. Không log input lỗi.
- Không đổi APP_ORIGIN để tạo link từ dữ liệu client. UI dùng origin trang hiện hành, fragment `/invite#token=…`.

Cấp khóa bằng công cụ mật mã/secret manager của người vận hành; không dán giá trị vào chat, repo hoặc PR.
Khi đổi khóa ghi, giữ các ID khóa cũ còn được envelope tham chiếu. Thay activeKeyId không đổi link cũ;
rotate link chủ động dùng khóa mới và token mới. Chưa có job re-encrypt toàn bộ kho hoặc xóa khóa cũ tự động.
Mất khóa không thể khôi phục plaintext từ hash; cần phục hồi backup khóa hoặc quyết định thay link có thông báo.

## Compose staging

`docker-compose.staging.yml` truyền hai biến trên từ file `--env-file .env.staging` vào
`services.server.environment`; file env dùng để nội suy Compose, không tự đưa mọi biến vào container.
Chỉ service server nhận keyring, không truyền qua build args, image layers hoặc service web.
Sau khi cấp hoặc đổi keyring, recreate server từ build được review; restart container cũ không nạp
lại environment. Không in `docker compose config` đầy đủ, `env` hoặc inspect environment vì chúng
có thể chứa khóa/URI. Kiểm cấu hình mà không in giá trị:

```sh
docker compose --env-file .env.staging -f docker-compose.staging.yml config --quiet
```

Thiếu cả hai biến vẫn giữ hành vi Invitation API 503, các tính năng khác không bị chặn.
Smoke web/API thông thường không chứng minh keyring đã vào container hoặc Invitation dùng được;
sau provision DB được review, kiểm tạo/đọc/rotate/disable bằng auth và CSRF thật trong container
với key tổng hợp trên DB test riêng trước khi bàn giao. Không dùng key staging thật trong test.

## Preflight và áp validator

Dùng shell đã được người vận hành cấp `MONGO_URI` và keyring; các lệnh không nhận secret trên argv.
Tại root:

```sh
pnpm --filter @colearnia/contracts build
pnpm --filter @colearnia/server invitation:preflight check
```

Check chỉ đọc collection hiện có: đúng validator nền SCRUM-30 hoặc bản receipt mới, các document hợp
validator mới, hai unique index hiện hành, keyId đã lưu có trong keyring được cung cấp. Chỉ in trạng thái;
không in URI/token/khóa/document. Exit khác0 khi thiếu đầu vào. Không tạo database hoặc collection.

Sau review thay đổi schema và ủy quyền áp dụng lên đúng môi trường:

```sh
pnpm --filter @colearnia/server invitation:preflight apply
```

Gõ APPLY để thêm field receipt optional vào validator và bảo đảm đúng hai index đã thiết kế;
không thay token, backfill, reset/seed, xóa dữ liệu hoặc sửa membership. Script từ chối validator khác
baseline hoặc document không hợp lệ; không dùng syncIndexes. Không chạy apply tự động ở startup/CI.
Receipt optional để link mã hóa cũ vẫn đọc được; mutation kế tiếp ghi receipt atomically.

Restart build được review rồi kiểm thao tác với OWNER/ADMIN và ca MEMBER/outsider. Startup chỉ đọc
index + exact strict validator; sai/thiếu trả503 tại API. Keys/envelope lỗi lúc đọc tiếp tục fail closed.
Không cần image tool/native media/proxy endpoint mới; proxy `/api/v1/workspaces` hiện hành phải giữ
cookie/Origin/body DELETE và no-store, HTTPS cho Clipboard. Không log response/body chứa token.

## Rollback

Có thể rollback app trước tính năng Invitation mà giữ validator mở rộng và dữ liệu. Không tự rollback
validator về bản cấm receipt khi document đã có receipt; không bỏ receipt/hủy link để ép schema cũ.
Giữ toàn bộ khóa đang được dùng. Schema rollback hoặc re-encrypt cần review riêng có đối soát dữ liệu.

## Kiểm local

Unit/UI, DB integration trong database UUID riêng trên replica set; `COLEARNIA_DB_TEST_PORT` trỏ container
Mongo tạm không volume. Browser opt-in:

```sh
COLEARNIA_INVITATION_BROWSER=1 COLEARNIA_DB_TEST_PORT=27027 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/workspace-invitations-browser.integration.ts
PORT=3102 pnpm --filter @colearnia/web exec vite --host 127.0.0.1 --port 5178
```

Fixture tạo identity và khóa tổng hợp trong RAM, API3102/web5178; chỉ dùng DB test tự sở hữu. Dừng bằng
file `/tmp/colearnia-scrum100-browser-stop`, fixture đóng server và drop đúng database test. Nếu file đã
có từ lượt cũ, người chạy xóa đúng marker đó trước lượt mới. Không dùng fixture làm endpoint production.

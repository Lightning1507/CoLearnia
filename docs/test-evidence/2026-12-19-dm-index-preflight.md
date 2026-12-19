# Sửa kiểm tra index danh sách DM trên local

## Lỗi và thay đổi

- Sau khi có hội thoại DIRECT, startup từ chối `ix_conv_direct_member` với `UNSUPPORTED_INDEX`: preflight scalar coi mảng `scope.participantUserIds` hợp lệ là dữ liệu không hỗ trợ. API DM trả 503 DEPENDENCY_UNAVAILABLE.
- Manifest index danh sách khai báo một trường `objectIdArrayField`. Preflight chỉ hỗ trợ đúng leaf đã khai báo, yêu cầu array và mọi phần tử là ObjectId. Không cho phép áp dụng với unique/TTL hoặc path ngoài key; mảng ở ancestor/field khác, mảng lồng và phần tử sai kiểu vẫn bị chặn.
- Giữ kiểm tên/thứ tự key, unique, partial filter, sparse/hidden/collation và duplicate check cho index scalar unique. Index unique cặp DIRECT không đổi. Đây là metadata kiểm tra trong code, không phải thay schema hay định nghĩa index MongoDB.
- Chỉ dùng listCollections/listIndexes/findOne/aggregate đọc dữ liệu. Không chạy migration, seed/reset, create/drop/rebuild index hoặc cập nhật/xóa tin nhắn trong DB ứng dụng.

## Kiểm thử

```powershell
$env:COLEARNIA_DB_TEST_PORT='27127'
pnpm exec vitest run --config vitest.database.config.ts apps/server/test/direct-index-preflight.integration.ts apps/server/test/database.integration.ts apps/server/test/conversation.integration.ts
pnpm exec vitest run --config vitest.database.config.ts apps/server/test/direct-conversation.integration.ts apps/server/test/workspace-access.integration.ts
pnpm --filter @colearnia/server typecheck
pnpm --filter @colearnia/server build
pnpm exec eslint apps/server/src/lib/database-preflight.ts apps/server/src/messaging/conversation.ts apps/server/test/direct-index-preflight.integration.ts
```

- 35/35 test index/database/conversation và 20/20 test DIRECT/Workspace access đạt; typecheck/build/ESLint đạt. Test tạo DB có tên UUID riêng, chỉ dọn DB test do chính lượt chạy sở hữu; không dùng tên DB ứng dụng.
- Vitest toàn repo: 172 file đạt, 1.872 test đạt, 2 skip hiện hành. Có thông báo jsdom canvas chưa triển khai như các lượt trước; không thêm ignore hoặc giảm test.
- `pnpm check` đạt toàn bộ harness, format, lint, typecheck, unit và build contracts/server/web. Giữ nguyên cảnh báo bundle web lớn hiện hành.
- Regression MongoDB thật xác nhận fail trước sửa đối với DIRECT hợp lệ và scalar leaf sai kiểu. Sau sửa: 8/8 ca mới đạt, gồm chạy lại preflight không thay document/index, ancestor array, nested array, object/string element, missing/wrong index, unique/undeclared/invalid array declaration.

## Kiểm local sau cập nhật

- Image dẫn xuất `colearnia-recording-local-server:playback-admission-local`, giữ các sửa playback trước đó; thêm hai module đã build database-preflight/conversation. Dùng override Compose local hiện có, chỉ recreate server; giữ nguyên Mongo và volumes. Không deploy staging.
- Đối chiếu trước/sau bằng truy vấn chỉ đọc: 2 conversations, 2 messages; counts và toàn bộ định nghĩa index conversations giữ nguyên. Không đọc/in nội dung DM bằng quyền DB quản trị.
- Preflight thật chuyển từ UNSUPPORTED_INDEX sang `{ ready: true, issues: [] }`.
- Tài khoản test là participant đăng nhập qua API thông thường: list DM 200, một hội thoại, history 200 và hai tin nhắn còn truy cập được. Không in nội dung/credential/cookie; đăng xuất session diagnostic khi xong.
- Hai đợt kiểm API auth/Workspace/channels/members/DM/recordings đều 200. Hai đợt 4 request recording list đồng thời đều 200.
- Không suy từ các kiểm này rằng đã nghiệm thu mọi luồng chat/file/reconnect hoặc tải nhiều người. Không thay quyền DM hay cách gửi tin.

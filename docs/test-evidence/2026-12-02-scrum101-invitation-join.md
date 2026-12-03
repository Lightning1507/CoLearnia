# SCRUM-101 — invitation/auth/accept/rejoin

Snapshot: nhánh `feature/SCRUM-101-invitation-join`, snapshot kiểm trước commit trên base
`d30dd1b`, ngày 02/12/2026. Tham chiếu [contract](../contracts/workspace-invitations.md).
Không coi snapshot này là PR đã review, merge hoặc đã deploy.

## Đã nối runtime

- `/invite#token=…` → capture, replace URL → preview → login/register → quay lại lời mời
  → xác nhận → API accept → Workspace hiện hành. Đăng nhập không tự accept.
- POST preview/accept/accept-status được mount trong app/main, dùng cookie/Origin/CSRF.
- Transaction User → Workspace dùng coordinator chung, currentTokenHeld và stamp hiện hành.
  Receipt bền riêng trong Membership; retry cũ sau kick không tạo rejoin; rejoin MEMBER,
  incarnation/revision +1, không sửa PRIVATE hay receipt cleanup cũ.
- Optional auth không biến lỗi đọc session thành anonymous. Accept có expectedActor stale
  check để cookie đổi tài khoản/phiên không cấp membership ngoài màn xác nhận.
- Memory/sessionStorage riêng tab giữ token/unknown operation; hủy/hoàn tất/logout xóa.
  Không token trong query key, URL API, localStorage hoặc evidence. Callback unmount bỏ qua.

## Kết quả thực chạy

Môi trường: Node v26.13.1 qua pnpm runtime; MongoDB 8.0.16, replica set rs0 tạm,
loopback 27039, không volume; database ngẫu nhiên `colearnia_test_*` thuộc riêng từng suite.
Container, API fixture và Vite đã dừng sau kiểm. Không reset/seed/migrate DB người dùng.

| Kiểm                                                                                                                                                                                                                                           | Kết quả                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm check`                                                                                                                                                                                                                                   | Exit 0; harness, format, lint, typecheck, 107 file/1368 unit tests và production build đạt. Vite còn cảnh báo chunk >500kB, không thay ngưỡng. |
| `COLEARNIA_DB_TEST_PORT=27039 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/invitation-join.integration.ts apps/server/test/workspace-invitations.integration.ts apps/server/test/workspace-members.integration.ts` | Exit 0; 3 file/50 test đạt.                                                                                                                    |
| `pnpm exec vitest run apps/web/src/features/workspaces/InvitationPage.test.ts apps/web/src/features/auth/AuthBoundary.test.ts apps/web/src/features/auth/AuthBoundary.effects.test.ts apps/server/src/workspaces/workspace-models.test.ts`     | Exit 0; 4 file/59 test đạt (10 ca InvitationPage). DOM dùng mock transport, không thay browser acceptance.                                     |
| `git diff --check`                                                                                                                                                                                                                             | Exit 0.                                                                                                                                        |
| `pnpm exec node --version` / `pnpm doctor`                                                                                                                                                                                                     | Node đúng pin; doctor trong sandbox không truy cập Docker engine; integration đã chạy được Docker qua quyền loopback tương ứng.                |

Ca DB/API gồm anonymous preview không ghi membership; auth/CSRF từ chối; hai tab accept;
ACTIVE giữ OWNER/counters; stale link/stamp; PENDING removal; rollback; mất ACK sau COMMIT;
readback sau disable/restart service; old accept sau kick; rejoin bỏ ADMIN; PRIVATE grant
incarnation cũ bị từ chối trong policy thật, WORKSPACE channel vẫn dùng được. Operator
script check/apply được chạy trên DB test: nâng đúng validator cũ, giữ data, từ chối
validator tùy biến. Test historical provisioning SCRUM-102 được giữ baseline đúng thời điểm
trước cả memberOperation/joinReceipt; không nới whitelist validator.

Ca DOM gồm StrictMode capture/replace fragment, giữ đích qua màn đăng ký, explicit confirm,
unknown ACK không replay, actor đổi không dùng lệnh cũ, storage denied/malformed fragment,
callback hoàn tất sau unmount không xóa lời mời mới. API tại các ca DOM là mock.

## Browser / G01 chưa hoàn tất

Có mở Chrome Incognito trên web 5178/API fixture 3102, đăng nhập qua form bằng tài khoản
tổng hợp thành công và thấy danh sách Workspace thật. Browser connector của chat không
hoạt động; lượt native tiếp theo gián đoạn khi Chrome chuyển sang công việc khác.
**Chưa có bằng chứng hai tài khoản đi hết G01 trên browser**, chưa gọi task Done.
Test opt-in browser fixture chỉ xác nhận server fixture chạy, không là test hành trình.
Không nhận login hoặc unit/DB test là bằng chứng browser/register/rejoin hoàn chỉnh.

Cách thử tiếp trên test DB replica set riêng đã provision bởi harness:

```sh
COLEARNIA_DB_TEST_PORT=<isolated-port> COLEARNIA_INVITATION_JOIN_BROWSER=1 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/invitation-join-browser.integration.ts
PORT=3102 pnpm --filter @colearnia/web dev --host 127.0.0.1 --port 5178
```

Fixture cấp owner tổng hợp; thông tin test nằm trong source fixture, không dùng tài khoản
thật. Xóa stop marker của lượt test cũ trước khi chạy lại nếu nó vẫn còn. Dùng cửa sổ
browser tách phiên, owner mở Workspace → quản lý link → tạo/sao chép. Người thứ hai mở
link, kiểm fragment đã bỏ, đăng ký qua UI, kiểm quay về đúng preview và chỉ join sau click.
Mở general/kênh WORKSPACE. Thử reload qua auth; đã ACTIVE; owner tắt/rotate trong lúc auth;
loại bằng UI member hiện hành rồi rejoin bằng link mới; xác nhận incarnation tăng và PRIVATE
cũ không mở lại. Thử mất response/kiểm kết quả, hai tab và viewport nhỏ/focus. Ghi build,
bước, kết quả, ca chưa chạy; không sửa membership DB thủ công để làm acceptance.

Stop fixture bằng marker `/tmp/colearnia-scrum101-browser-stop`; harness chỉ dọn DB test
của nó. Các lệnh browser ở trên cần môi trường test riêng, không dùng MONGO_URI người dùng.

## Bàn giao / trước deploy

- M4 review transaction, receipt, rejoin và old cleanup incarnation. M2 phối hợp nếu kiểm
  thêm lịch sử DM/PRIVATE/file thực; task không mở consumer media/file mới.
- Validator memberships thay đổi optional joinReceipt; operator review/apply bằng member
  preflight theo contract, restart build tích hợp. Chưa áp dụng lên local DB người dùng/staging.
- Không env mới, không index/collection mới. Không chạy media smoke vì production media
  logic không đổi; chưa có evidence rejoin đang giữ tài nguyên LIVE/nhóm/file trên staging.
- Hoàn thành browser G01, review/checks và merge trước Done theo workflow. Bằng chứng ghi trước commit/push/PR; trạng thái review và CI được theo dõi trên PR.

## Sửa sau review — expiry và kết quả chưa rõ

- Đọc `authSessions.expiresAt` trong transaction, dùng hạn sớm hơn so với actor projection.
  Kiểm sau auth queries, trước ghi và sau ghi/trước callback kết thúc. Không chỉ kiểm
  sau COMMIT: new/ACTIVE/REMOVED đều rollback toàn bộ khi phát hiện hết hạn trước commit.
- Hết hạn/lỗi xác nhận sau COMMIT trả DEPENDENCY_UNAVAILABLE 503, không trả 401 như bằng
  chứng lệnh chưa ghi. Durable receipt giữ nguyên; UI giữ operation cho cả lỗi 4xx/5xx,
  recheck session khi AUTH_REQUIRED ở accept hoặc read-back, không tự submit lại.
- 7 regression DB bổ sung: ba nhánh hết hạn trong lúc đọc (đồng hồ và hạn DB thật, actor
  projection còn hạn dài hơn); ba nhánh hết hạn sau khi write thật (giả đồng hồ ứng dụng,
  Mongo transaction/rollback thật); HTTP trả 503 khi hết hạn sau commit thật (giả đồng hồ).
  Ca sau commit kiểm receipt/read-back/dedupe, không giả là transaction đã rollback.
- 4 regression DOM bổ sung: 401/409/503 giữ đúng operation qua reload preview và đối soát
  không replay; read-back AUTH_REQUIRED giữ operation và invalidate session. API mock.
- Lượt cuối `pnpm check` exit 0 (107 file/1368 test, build); DB 50 ca, kiểm gần thay đổi
  UI/auth/model 59 ca đều exit 0. Mongo test tạm đã dừng/xóa, không áp validator lên DB người dùng.
- G01 browser hai tài khoản vẫn chưa hoàn tất như phần trên. Không nhận regression DB/DOM
  là bằng chứng browser hoặc phiên thực đang giữ media. Bằng chứng ghi trước commit/push; trạng thái bàn giao được theo dõi trên PR.

## Sửa Dependency audit trên PR #181

CI run `46860705128` tại `b09cbcf` chỉ lỗi job Dependency audit: 18 High và 1 Moderate, thuộc `ws` và `tar` transitive. Job check (gồm DB integration và media smoke), secret scan và commit messages đạt; Docker smoke chưa chạy stack ở lượt đó.

- Override các bản `ws` 8 bị ảnh hưởng lên 8.23.1; riêng `mediasoup>tar` lên 8.0.4. Giữ nguyên mediasoup 3.32.2 và phiên bản Node/pnpm. Không thêm audit ignore hoặc ngoại lệ tuổi phát hành; ngoại lệ cũ trong workspace không đổi.
- `tar` 8 bỏ Node stream API nên kèm patch installer mediasoup: create archive bằng promise/file, extract bằng input/promise; giữ xác minh worker, xử lý lỗi và fallback hiện có. Hai Dockerfile copy patch trước frozen install.
- Tham chiếu: [ws advisory](https://github.com/advisories/GHSA-37g9-w4hg-h9qr), [tar 8 migration](https://github.com/isaacs/node-tar/releases/tag/v8.0.0). Không lấy override phiên bản thay bằng chứng tương thích installer.
- `pnpm install --frozen-lockfile`: đạt; `pnpm audit --audit-level=high`: exit 0. Audit JSON ngày 02/12/2026: 0 info/low/moderate/high/critical.
- Chạy trực tiếp `npm-scripts.mjs postinstall` và `worker:prebuild` trong package mediasoup đã patch: tải/giải nén prebuilt worker macOS arm64, xác minh binary và tạo archive đạt. `pnpm media:smoke`: native worker/Router Opus/VP8 đạt; không chứng minh browser/TURN.

G01 vẫn chưa kiểm hoàn tất như phần giới hạn ở trên; sửa CI không bổ sung bằng chứng hành trình hai tài khoản.

## Sửa preflight theo review M4 ngày 03/12/2026

Đối chiếu `discussion_r4773903095` trên PR #181 tại `9d06c8c`: `member-preflight.ts check` trước đây in `not ready` nhưng vẫn exit 0. Nay trả exit 1 khi thiếu index hoặc validator canonical chưa đạt strict/error, giữ nguyên chế độ chỉ đọc và nhánh `apply` yêu cầu operator xác nhận. Runbook ghi rõ phải dừng rollout khi exit khác 0; không provision DB ứng dụng/staging trong lượt sửa.

Thêm `apps/server/test/member-preflight.integration.ts`, gọi CLI thật bằng subprocess trên MongoDB 8.0.16 replica set riêng, database UUID và container không volume tại loopback 27039:

- Thiếu cả index/validator, chỉ thiếu validator hoặc chỉ thiếu index: exit 1.
- Schema lịch sử chưa có `joinReceipt`, validator `warn` hoặc `moderate`: exit 1.
- Chạy CLI `apply` thật trên DB test rồi `check`: exit 0; dữ liệu membership không thay đổi.
- Mỗi `check` đối chiếu collection metadata, indexes và toàn bộ document trước/sau để xác nhận không ghi.

Test provisioning cũ trong `workspace-members.integration.ts` cũng được cập nhật từ kỳ vọng exit 0 khi chưa ready sang exit 1, bổ sung check exit 0 sau apply. Lượt đầu ba suite bắt được assertion lịch sử này; sau sửa đã chạy lại cả ba suite đạt.

Kiểm trên bản sửa trước commit:

```sh
pnpm install --frozen-lockfile
COLEARNIA_DB_TEST_PORT=27039 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/member-preflight.integration.ts apps/server/test/invitation-join.integration.ts apps/server/test/workspace-members.integration.ts
pnpm check
pnpm audit --audit-level=high
git diff --check
```

Kết quả: install đạt; **3 suites /38 DB tests đạt**; `pnpm check` exit 0, **55 harness tests, 107 files /1368 tests đạt**, format/lint/typecheck/build đạt; audit không báo vulnerability theo cấu hình hiện hành. Cảnh báo Vite chunk >500 kB vẫn giữ. Container test được dọn sau kiểm; không reset/seed/migrate dữ liệu người dùng. Không thay auth/membership transaction, schema, media hoặc dependency trong lượt này. **G01 chưa kiểm hoàn tất**, không dùng CLI/DB/unit làm bằng chứng browser hai tài khoản. CI SHA mới phải kiểm riêng sau push.

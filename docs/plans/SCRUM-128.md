# SCRUM-128 — Chuẩn bị ACTIVITY

## Mục tiêu và nguồn

Triển khai draft/preview nhóm và duration theo [SCRUM-128](https://faker1652005.atlassian.net/browse/SCRUM-128) và [group modes](../product/group-modes.md). Start/cancel ở SCRUM-129; UI ở SCRUM-121. Nhánh từ main, độc lập SCRUM-125.

## Hướng triển khai

Mở rộng registry/socket hiện có. Host ở MAIN trong phase GUIDANCE đọc hoặc lưu một draft hiện hành cho phiên; random dùng tập participant LIVE hợp lệ xuyên scope, Fisher–Yates và phân cân số lượng. Manual cho phép sửa roster trước start. Draft không đổi location, policy revision, group membership, media hoặc deadline.

Draft có UUID và revision riêng, gắn host và fingerprint của eligibility hiện hành. Đọc kiểm stale; lưu lại phải gửi version hiện hành và kiểm roster mới. Cùng request retry không random lại hoặc nhân draft; dữ liệu trả về được copy, không cho caller sửa state. Không thêm schema DB hoặc consumer giả.

## Các bước kiểm chứng

1. Contract: save manual/random, get; duration nguyên 1–120; roster không trùng, nhóm không rỗng; từ chối deadline/role client.
2. Lifecycle: random đủ/cân, sửa preview, CAS revision, stale khi host/participant/quyền/generation thay đổi; thành viên không đọc hoặc sửa; read/start validation dùng cùng state tại gate.
3. Registry và production socket: mount với auth/ACL thật, bounded input/output/replay; kiểm metadata xuyên scope không lộ auth/private; bảo vệ ACK đang chờ khi host mất quyền.
4. Unit/registry/integration DB test riêng; full check và tài liệu bàn giao. Commit/push/PR theo workflow, chưa merge hoặc báo ACTIVITY đã chạy.

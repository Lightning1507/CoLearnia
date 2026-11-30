# SCRUM-125 — Chuyển host trực tiếp

## Mục tiêu và nguồn

Triển khai command chuyển host trên MAIN registry hiện hành theo [SCRUM-125](https://faker1652005.atlassian.net/browse/SCRUM-125), [vòng đời host](../product/live-session.md) và [DISCUSSION](../contracts/discussion-lifecycle.md). UI chọn host thuộc SCRUM-120; kế vị tự động thuộc SCRUM-126.

## Hướng triển khai

- Dùng Workspace gate, authority/read model, repository CAS và cleanup adapters hiện có. Không tạo session model hoặc registry khác.
- Tách cleanup quyền host khỏi cleanup toàn bộ participant để nguồn MAIN của thành viên còn quyền tiếp tục chạy. Người nhận đang nhóm được chuyển về MAIN sau khi thu scope cũ; không thay roster/deadline của người khác.
- Lưu operation để retry cùng command, kiểm lại ownership/generation/quyền trước commit. Kết quả DB chưa rõ được đối soát trước khi cấp host; không ghi lại mù hoặc mở quyền dựa trên ACK cũ.
- Command được mount vào socket thật. Projection hiện có mang host và policy revision; consumer đồng bộ theo projection, không dùng ACK làm grant.

## Các bước và kiểm chứng

1. Mở rộng contract ACK pending/cleanup và cleanup quyền host; kiểm schema hợp lệ/sai identity.
2. Thêm lifecycle chuyển host, nối registry/repository và kiểm retry, đồng thời, target stale/revoke/disconnect, cleanup lỗi, generation mới.
3. Mount socket vào production composition; kiểm MongoDB/native media và quyền host cũ qua endpoint/socket.
4. Cập nhật contract bàn giao cho M3/M2/M5, ghi rõ consumer chưa mở và phần chưa nghiệm thu bằng browser.
5. Chạy kiểm gần thay đổi, `pnpm check`, media smoke; commit/push và gửi review theo workflow. Chưa merge hoặc chuyển Done trước nghiệm thu.

# SCRUM-129 — Vòng đời ACTIVITY

## Mục tiêu và nguồn

Triển khai [SCRUM-129](https://faker1652005.atlassian.net/browse/SCRUM-129) theo [group modes](../product/group-modes.md) và [draft](../contracts/activity-draft.md). Nhánh riêng từ main, không phụ thuộc SCRUM-126. Tự kết thúc lượt tại deadline thuộc SCRUM-130; mọi admission scope nhóm vẫn phải từ chối ngay khi quá hạn.

## Hướng triển khai

Một lifecycle ACTIVITY gắn MAIN registry, dùng Workspace gate, authority, draft validator và cleanup adapters hiện hành. Start nhận draft ID/version, đóng DISCUSSION, thu nguồn/pending của người chuyển; chỉ cấp ACTIVITY sau khi cleanup đã thu quyền. Lượt có token/round/deadline server chung. Hủy chỉ dành cho start chưa hoàn tất/lỗi, không mở command kết thúc lượt đang chạy.

Chuyển nhóm được commit dưới gate sau kiểm lại identity/generation/quyền; một lỗi làm hủy toàn lượt mới, không khôi phục DISCUSSION hoặc tự retry start. Cancellation thu scope nhóm mới, đưa người còn quyền về MAIN sau cleanup; pending/byte cleanup được phản ánh riêng. Thành viên tự về MAIN và chỉ rejoin đúng phân công còn hạn; host dùng luồng hỗ trợ riêng.

## Các bước và kiểm chứng

1. Thêm schema start/cancel/join/leave và metadata round/deadline/server time chung; kiểm input strict và ACK không chứa authority nội bộ.
2. Viết regression start từ draft, đóng DISCUSSION, retry đồng thời/stale, hủy khi lỗi/quyền thay đổi và cleanup chậm. Xác nhận lỗi trước triển khai.
3. Nối lifecycle vào registry/socket thật, cleanup share/scope và maintenance hữu hạn; kiểm deny tại deadline, rejoin/leave và generation mới không bị callback cũ tác động.
4. Kiểm MongoDB/Socket.IO/native media phù hợp; fixture không thay bằng chứng browser/hai mạng. Cập nhật contract cho M3/M2/M5 và ghi phần provider chưa mở.
5. Chạy `pnpm check`, integration và media smoke; review diff, commit/push, mở PR đúng template và request reviewer. Chưa merge/deploy hoặc Done trước nghiệm thu.

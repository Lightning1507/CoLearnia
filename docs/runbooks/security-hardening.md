# Security hardening SEC-01–04

Phạm vi: dependency, frontend headers, admission HTTP/Socket và cấu hình/log.
SEC-05 (scanner/quarantine) chưa triển khai; kiểm MIME/signature/Sharp hiện có
không thay antivirus. Đây không phải chứng nhận không còn lỗ hổng hay chống DDoS
đường truyền. Giữ auth, CSRF, ACL và domain budget hiện hành.

## Dependency và cổng kiểm

Mongoose 9.13.6 dùng MongoDB driver 7.9.1. Lockfile cập nhật semver 6.3.2,
minimatch 11.0.18 trong range của các consumer; không thêm override/ignore.
Bỏ ngoại lệ GHSA-fc5q-39xc-vjpf đã withdrawn; giữ CI audit, frozen lockfile,
Gitleaks và Dependabot. Audit phản ánh advisory database ở thời điểm chạy,
không chứng minh mọi dependency đều an toàn.

```sh
pnpm install --frozen-lockfile
pnpm audit
pnpm check
pnpm test:database
pnpm media:smoke
```

DB suite dùng replica local và DB tên ngẫu nhiên do từng fixture sở hữu. Không
truyền URI staging, không reset/seed dữ liệu người dùng. Các ca cần browser,
failpoint, Linux recorder hoặc R2 thật vẫn cần điều kiện tương ứng.

## Frontend headers

`infra/nginx/default.conf` (HTTP local) và `staging.conf` (HTTPS) trả CSP enforced
trên HTML, SPA fallback và cả phản hồi lỗi (`always`). Helmet tiếp tục bảo vệ API.
Scripts chỉ cùng origin, cấm object, base URI, frame ancestor và worker; forms
chỉ cùng origin. `style-src 'unsafe-inline'` được giữ có chủ đích cho React style
attributes. Ảnh cho phép `self/blob/data`, media `self/blob`, connect `self` và
WebSocket đúng host/port của trang. Không thêm wildcard HTTPS/WSS hay unsafe-eval.

X-Frame-Options DENY, nosniff, no-referrer và Permissions-Policy cho phép camera,
microphone/display-capture cùng origin; tắt geolocation/payment/USB. Không dùng
Permissions-Policy để thay quyền camera của người dùng hoặc ACL cuộc họp.
Staging bật HSTS một ngày, không includeSubDomains/preload. HTTP local không HSTS.

Kiểm Nginx thật (Docker, OpenSSL; fixture synthetic, cert tạm):

```sh
node scripts/security-nginx-smoke.mjs
# Sau pnpm build, thêm Chrome headless đã cài:
COLEARNIA_BROWSER_EXECUTABLE='/path/to/chrome' node scripts/security-nginx-smoke.mjs --browser
```

Có thể đặt `SECURITY_NGINX_IMAGE` và `SECURITY_NODE_IMAGE` trỏ image build đã có.
CI Docker smoke chạy kiểm HTTP/TLS bằng chính hai image vừa build. Browser probe
kiểm CSP và asset; script ngoài có nguồn loopback thứ hai truy cập được, positive
control chạy được script đó khi không có CSP; ca từ chối đối chiếu đúng blockedURI
và directive, không coi lỗi mạng là CSP đạt. Browser probe không thay ca browser auth/media/file/R2 thật. Profile Chrome,
network, container và cert của script là riêng, chỉ mở cổng loopback ngẫu nhiên.

## Admission và timeout

`SECURITY_LIMITS_JSON` server-only, optional; bỏ trống dùng bảng dưới. JSON strict,
chỉ ghi phần cần đổi, ví dụ `{"http":{"read":900},"socket":{"connectionsPerUser":8}}`.
Mỗi hạn mức tốc độ là số request/command mỗi phút, cửa sổ cố định theo process.
Chúng là ngân sách ban đầu cho một process, chưa là kết quả capacity 25/50.

| HTTP bucket theo IP | Mặc định | Phân loại                                                                           |
| ------------------- | -------: | ----------------------------------------------------------------------------------- |
| bootstrap           |      180 | `/api/v1/auth/*`, trừ logout                                                        |
| read                |      900 | GET/HEAD thông thường, gồm history/list                                             |
| write               |      600 | Mutation thông thường                                                               |
| upload              |       60 | Mutation có segment uploads/frames                                                  |
| download            |     1200 | GET/HEAD kết thúc content/playback, gồm Range                                       |
| recovery            |      240 | DELETE, logout, PATCH membership, đọc member/access/invitation-operation, ownership |

Các bucket độc lập, tối đa 4096 IP/bucket; đầy thì từ chối key mới đến cửa sổ sau,
không đẩy counter đang hoạt động ra. Limiter chạy trước JSON parser/auth/DB.
HTTP trả 429, `Retry-After` giây, `error.retryAfterMs`, requestId và no-store.
Health không tiêu hạn mức sản phẩm; OPTIONS tiếp tục CORS. Login/register vẫn có
hạn mức chuyên biệt nghiêm hơn và password-work gate; không được bỏ chúng.

| Socket                                         | Mặc định |
| ---------------------------------------------- | -------: |
| Handshake/IP/phút (trước đọc session DB)       |      120 |
| Tổng handshake/process/phút                    |     1200 |
| Auth lookup đang chờ/IP                        |        8 |
| Auth lookup đang chờ/process                   |       64 |
| Kết nối xác thực/user                          |        8 |
| Kết nối xác thực/process                       |      256 |
| Lệnh/user/phút, dùng chung mọi socket của user |     6000 |
| Lệnh recovery/user/phút riêng                  |      600 |

Origin sai bị từ chối trước DB. Mỗi Engine.IO transport chỉ được thử namespace
auth một lần; thử lại trên cùng transport bị từ chối và đóng kết nối. Namespace
auth còn có counter/IP và counter/process riêng trước DB, dùng cùng mức 120/1200
như handshake (hai bộ counter độc lập). Pending auth được giới hạn bởi
`socket.pendingAuthPerIp`/`socket.pendingAuthTotal`; slot chỉ trả khi session lookup
settle, kể cả transport đã đóng/hết hạn. Đóng kết nối không hủy query đang chạy,
không cho close/reconnect mở thêm query vượt cap. DB deadline/pool timeout hiện
hành vẫn áp dụng; lỗi/CSRF sai không giữ slot sau khi lookup kết thúc.

Engine handshake không được chấp nhận trả lỗi
HTTP của Engine.IO; chưa có namespace ACK ở bước này. Quá số socket sau auth trả
connect_error `data.code=RATE_LIMITED`. Lệnh quá hạn mức có ACK trả error envelope
chung và retryAfterMs; không gọi domain handler. Chỉ ACK khi socket còn kết nối
và transport writable; nếu nghẽn, discard/đóng transport trực tiếp, không xếp thêm
ACK hoặc gói ngắt namespace vào bộ đệm. Không tự retry mutation khi chưa
đối soát kết quả. Slot giải phóng idempotent trên disconnect/Engine close; kết nối
không hoàn tất namespace hết hạn sau 10 giây.

Recovery gồm leave/end/resume/resync, đóng DISCUSSION, ngừng announcement,
unsubscribe, đóng producer/consumer/transport, `screen.release`, media source
resync và `recording.command` chỉ action STOP/CANCEL (START vẫn là lệnh thông
thường). Input vẫn đi qua schema/ACL/context của domain, không được limiter cấp
quyền hoặc suy cleanup hoàn tất. Recovery cũng có giới hạn riêng. Nó không
ăn ngân sách lệnh thông thường. Authority phía server và cleanup do server khởi
xướng tiếp tục dùng coordinator/budget riêng; rate limit không xác nhận cleanup.
Domain ACL, generation, source/stream caps và reserved revocation DB slot giữ nguyên.

Direct mode dùng địa chỉ socket, bỏ qua X-Forwarded-For. Khi AUTH_TRUST_PROXY=true,
API đọc đúng một hop và Socket chỉ nhận một IP hợp lệ do Nginx ghi đè bằng
`$remote_addr`. **Cổng app phải private, chỉ một proxy tin cậy tới được**; không cho
client kết nối trực tiếp rồi tự khai header. Staging Compose không publish 3001.
Các người dùng cùng NAT chia sẻ IP bucket; cần theo dõi 429 và đo workload trước
khi điều chỉnh. Không tăng vô hạn hoặc bỏ guard chỉ để làm xanh demo.

Node: header 15 giây, toàn bộ request body 120 giây, keep-alive 5 giây, tối đa
100 header và 1000 request/connection. Không đặt idle timeout trên socket media
đã upgrade. Nginx: header 15s, body/send inactivity 30s, upstream connect 5s,
send 30s/read 75s. Domain upload/download/recording deadlines vẫn áp dụng; Range
và WebSocket không chuyển sang cùng một blanket idle timeout của HTTP request.

## Cấu hình production và log

NODE_ENV=production yêu cầu APP_ORIGIN là HTTPS origin chính xác, không path,
trailing slash, userinfo, query hoặc fragment; SESSION_SECRET ít nhất 32 ký tự,
không dùng placeholder; AUTH_TRUST_PROXY=true; MONGO_URI có username/password.
Driver kiểm đầy đủ URI, hỗ trợ multi-host và mongodb+srv. Cấp secret ngẫu nhiên
bằng kênh vận hành riêng; không điền ví dụ trong repo thành credential thật.
Compose staging yêu cầu SESSION_SECRET ngay lúc resolve config.

Thiếu cấu hình bắt buộc làm startup thất bại, báo tên biến/validation message,
không dump input. Feature tùy chọn (invitation/media/R2/recording) giữ preflight
riêng, thiếu/invalid thì admission tương ứng đóng; không báo feature sẵn sàng
chỉ vì app start được. Các readiness/index/validator gate hiện hành vẫn bắt buộc.

Logger chỉ nhận các field metadata đã allowlist: ID đúng định dạng, code/stage,
HTTP status, số liệu registry/bootstrap/coordinator và issue tên collection/index.
Không serialize req/res, headers/body/query, Error/stack, URL, env, nội dung chat,
file hoặc nested object tùy ý. Message phải là literal do code kiểm soát, không
truyền user input vào message string. Không mở request auto-logging bằng plugin
mới. Security HTTP outcome lấy từ finish của response, tối đa 30/category/phút
(authentication, authority mutation, denied); không phải audit ledger bền hoặc
bằng chứng transaction đã commit. Trạng thái PENDING/cleanup tiếp tục đọc ACK/receipt.

DB app principal chỉ quyền CRUD/index-inspection cần cho runtime trên đúng DB;
không cấp root/dbAdmin/collMod để chữa preflight. Migration principal riêng mới
có quyền validator/index theo runbook đã review. R2 access token giới hạn đúng
bucket private và thao tác object cần dùng; privacy-check token chỉ quyền đọc
cấu hình cần thiết. Không dùng credential staging cho test local. Đổi quyền,
rotate credential hay migration staging phải có kế hoạch/bàn giao vận hành riêng.

## Rollout và kiểm sau tích hợp

Chưa triển khai staging trong task local này. Khi được phép deploy:

1. Ghi SHA/image/backup cấu hình trước đổi; kiểm biến bằng tên và trạng thái hợp lệ,
   không in giá trị. Build lại cả server/web; không dùng bundle cũ với lockfile mới.
2. Kiểm `nginx -t` và smoke HTTP/TLS. Nếu cần quan sát CSP report-only trong môi
   trường thử, đây chỉ là bước kiểm tạm; bản chốt phải enforced, không để hai policy
   mâu thuẫn hoặc hạ CSP để che lỗi. Không bật HSTS preload/subdomains ngầm.
3. Trên build mới: đăng ký/login → lời mời → Workspace; TEXT/DM/thread gửi ảnh,
   download/Range; PRIVATE revoke khi đang đọc/tải/gọi, retry/unknown commit.
4. Hai người và năm người cùng NAT: LIVE mic/camera/share, reconnect/F5, nhóm,
   board/freeze, recording/playback, leave/logout thu kết nối. Kiểm không có CSP
   violation trên tính năng hợp lệ, không mắc RATE_LIMITED khi dùng bình thường.
5. Kiểm từ chối origin/CSRF, phiên hết hạn, vượt bucket trong test cô lập; không
   flood staging. Kiểm log chỉ metadata. Ghi rõ ca chưa chạy (TURN/hai mạng/R2 thật).
6. Lỗi hồi quy: rollback đồng bộ image/config trước, giữ dữ liệu. Không sửa DB,
   nới ACL, tắt auth/CSP/rate-limit hoặc giảm tests để chữa rollout.

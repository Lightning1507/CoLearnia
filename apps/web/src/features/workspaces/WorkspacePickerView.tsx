import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { AuthenticatedData, WorkspaceSummary, WorkspaceRole } from '@colearnia/contracts';
import { WorkspaceIcon } from './WorkspaceIcon';
import { useWorkspaceTheme, workspaceInitials } from './workspace-appearance';
import { invitationFromFragment } from './invitation-context-storage';

type PickerWorkspace = WorkspaceSummary & { role: WorkspaceRole };

const roles = { OWNER: 'Chủ workspace', ADMIN: 'Quản trị viên', MEMBER: 'Thành viên' };
const roleIcons = { OWNER: 'crown', ADMIN: 'shield', MEMBER: 'user' } as const;
const tones = ['blue', 'teal', 'violet', 'amber', 'rose', 'slate'] as const;

export function PickerDialog({
  open,
  title,
  description,
  busy = false,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  description: string;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const node = dialog.current;
    if (open && node && !node.open) node.showModal();
    if (!open && node?.open) node.close();
  }, [open]);
  return (
    <dialog
      ref={dialog}
      className="picker-dialog"
      aria-labelledby={id}
      aria-describedby={`${id}-description`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="modal-content">
        <div className="modal-head">
          <div>
            <h2 id={id}>{title}</h2>
            <p id={`${id}-description`}>{description}</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={`Đóng ${title.toLocaleLowerCase('vi')}`}
            disabled={busy}
            onClick={onClose}
          >
            <WorkspaceIcon name="close" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

export function WorkspacePickerFrame({
  session,
  account,
  onCreate,
  children,
}: {
  session: AuthenticatedData;
  account: ReactNode;
  onCreate: () => void;
  children: ReactNode;
}) {
  const { theme, toggle } = useWorkspaceTheme();
  const navigate = useNavigate();
  const [joinOpen, setJoinOpen] = useState(false);
  const [invite, setInvite] = useState('');
  const [inviteError, setInviteError] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountRoot = useRef<HTMLDivElement>(null);
  const accountButton = useRef<HTMLButtonElement>(null);
  const accountId = useId();
  useEffect(() => {
    if (!accountOpen) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !accountRoot.current?.contains(event.target))
        setAccountOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [accountOpen]);
  function closeJoin() {
    setJoinOpen(false);
    setInvite('');
    setInviteError(false);
  }
  function join(event: FormEvent) {
    event.preventDefault();
    try {
      const url = new URL(invite.trim());
      const value = invitationFromFragment(url.hash);
      // Only enter our existing preview/confirmation flow; never fetch a pasted URL.
      if (
        url.origin !== window.location.origin ||
        url.pathname.replace(/\/$/, '') !== '/invite' ||
        url.search ||
        !value
      )
        throw new Error('Invalid invitation link');
      navigate(`/invite#token=${encodeURIComponent(value.token)}`);
    } catch {
      setInviteError(true);
    }
  }
  return (
    <div className="workspace-picker workspace-picker-v3" data-workspace-theme={theme}>
      <a className="picker-skip" href="#workspace-list">
        Đến danh sách workspace
      </a>
      <header className="picker-topbar">
        <div className="topbar-inner">
          <Link className="brand" to="/workspaces" aria-label="CoLearnia, danh sách workspace">
            <img src="/colearnia-icon.png" alt="" width="39" height="39" />
            <span>CoLearnia</span>
          </Link>
          <div className="header-right">
            <button
              type="button"
              className="icon-btn"
              onClick={toggle}
              aria-label={
                theme === 'dark' ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối'
              }
            >
              <WorkspaceIcon name={theme === 'dark' ? 'sun' : 'moon'} />
            </button>
            <div className="divider" />
            <div
              className="account-wrap"
              ref={accountRoot}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setAccountOpen(false);
                  accountButton.current?.focus();
                }
              }}
            >
              <button
                type="button"
                ref={accountButton}
                className="account"
                aria-expanded={accountOpen}
                aria-controls={accountId}
                aria-label={`Tài khoản ${session.user.displayName}`}
                onClick={() => setAccountOpen(!accountOpen)}
              >
                <span className="avatar" aria-hidden="true">
                  {workspaceInitials(session.user.displayName)}
                </span>
                <span className="account-copy">
                  <strong>{session.user.displayName}</strong>
                  <small>Tài khoản của tôi</small>
                </span>
                <WorkspaceIcon name="chevron" />
              </button>
              {accountOpen && (
                <div className="popover" id={accountId}>
                  <p className="menu-header">{session.user.email}</p>
                  {account}
                </div>
              )}
            </div>
          </div>
        </div>
      </header>
      <main className="picker-main">
        <section className="hero" aria-labelledby="workspace-picker-title">
          <div>
            <p className="greeting">
              <span className="dot" aria-hidden="true" />
              Chào mừng trở lại, {session.user.displayName}!
            </p>
            <h1 id="workspace-picker-title">Workspace của bạn</h1>
            <p>Chọn không gian học tập để tiếp tục kết nối và cộng tác cùng nhóm.</p>
          </div>
          <div className="actions">
            <button type="button" className="btn btn-secondary" onClick={() => setJoinOpen(true)}>
              <WorkspaceIcon name="link" />
              Tham gia bằng link
            </button>
            <button type="button" className="btn btn-primary" onClick={onCreate}>
              <WorkspaceIcon name="plus" />
              Tạo Workspace
            </button>
          </div>
        </section>
        <div id="workspace-list" tabIndex={-1}>
          {children}
        </div>
      </main>
      <footer className="footer">
        <span className="footbrand">
          <WorkspaceIcon name="spark" />
          Học cùng nhau. Tiến xa hơn.
        </span>
        <span>CoLearnia</span>
      </footer>
      <PickerDialog
        open={joinOpen}
        title="Tham gia workspace"
        description="Dán liên kết mời từ chủ workspace hoặc quản trị viên."
        onClose={closeJoin}
      >
        {joinOpen && (
          <form onSubmit={join} noValidate>
            <label className="field-label" htmlFor="picker-invite-link">
              Liên kết mời
            </label>
            <input
              className="field"
              autoFocus
              id="picker-invite-link"
              type="url"
              autoComplete="off"
              placeholder={`${window.location.origin}/invite#token=…`}
              value={invite}
              aria-invalid={inviteError}
              aria-describedby={
                inviteError ? 'picker-invite-hint picker-invite-error' : 'picker-invite-hint'
              }
              onChange={(event) => {
                setInvite(event.target.value);
                setInviteError(false);
              }}
            />
            <p className="hint" id="picker-invite-hint">
              Bạn sẽ xem thông tin lời mời trước khi xác nhận tham gia.
            </p>
            {inviteError && (
              <p id="picker-invite-error" className="field-error" role="alert">
                Hãy nhập link mời CoLearnia trên cùng trang này, có dạng /invite#token=…
              </p>
            )}
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={closeJoin}>
                Hủy
              </button>
              <button className="btn btn-primary">
                Tiếp tục
                <WorkspaceIcon name="arrow" />
              </button>
            </div>
          </form>
        )}
      </PickerDialog>
    </div>
  );
}

function Cover({ tone }: { tone: (typeof tones)[number] }) {
  return (
    <svg
      viewBox="0 0 190 76"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {tone === 'blue' && (
        <>
          <circle cx="126" cy="6" r="37" />
          <circle cx="126" cy="6" r="23" />
          <circle cx="126" cy="6" r="9" />
          <path d="M44 78 115 7M65 79l70-70" />
        </>
      )}
      {tone === 'teal' && (
        <>
          <path d="m30 80 50-50 50 50M55 80l50-50 50 50M80 80l50-50 50 50" />
          <circle cx="105" cy="30" r="5" fill="currentColor" stroke="none" />
        </>
      )}
      {tone === 'violet' && (
        <>
          <rect x="79" y="-13" width="57" height="57" rx="13" transform="rotate(35 107 15)" />
          <rect x="112" y="17" width="57" height="57" rx="13" transform="rotate(35 140 45)" />
          <rect x="145" y="-13" width="57" height="57" rx="13" transform="rotate(35 173 15)" />
        </>
      )}
      {tone === 'amber' && (
        <>
          <circle cx="110" cy="35" r="39" />
          <circle cx="149" cy="35" r="39" />
          <circle cx="130" cy="35" r="23" />
        </>
      )}
      {tone === 'rose' && (
        <path d="M44 60C65 10 103 10 124 60S183 110 204 60M44 44C65-6 103-6 124 44S183 94 204 44M44 28C65-22 103-22 124 28S183 78 204 28" />
      )}
      {tone === 'slate' && (
        <path d="M83 5h75v58H83zM95-7h75v58M107-19h75v58M95 18h38M95 30h51M95 42h24" />
      )}
    </svg>
  );
}

export function WorkspacePickerGallery({
  items,
  hasMore,
}: {
  items: PickerWorkspace[];
  hasMore: boolean;
}) {
  const [filter, setFilter] = useState<'all' | 'manage' | 'member'>('all');
  const [query, setQuery] = useState('');
  const [descending, setDescending] = useState(false);
  const searchId = useId();
  const search = useRef<HTMLInputElement>(null);
  const normalize = (value: string) =>
    value
      .toLocaleLowerCase('vi')
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .replace(/đ/g, 'd');
  const counts = {
    all: items.length,
    manage: items.filter((item) => item.role !== 'MEMBER').length,
    member: items.filter((item) => item.role === 'MEMBER').length,
  };
  const matches = items
    .filter(
      (item) =>
        (filter === 'all' ||
          (filter === 'manage' ? item.role !== 'MEMBER' : item.role === 'MEMBER')) &&
        normalize(item.name).includes(normalize(query.trim())),
    )
    .sort(
      (a, b) =>
        (descending ? -1 : 1) * (a.name.localeCompare(b.name, 'vi') || a.id.localeCompare(b.id)),
    );
  return (
    <section className="workspace-section" aria-labelledby="picker-gallery-title">
      <div className="section-top">
        <div className="section-title">
          <h2 id="picker-gallery-title">
            {filter === 'manage'
              ? 'Workspace bạn quản lý'
              : filter === 'member'
                ? 'Workspace đã tham gia'
                : 'Tất cả workspace'}
          </h2>
        </div>
        <div className="tools">
          <details
            className="tool-wrap"
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget))
                event.currentTarget.open = false;
            }}
            onToggle={(event) => {
              if (event.currentTarget.open) search.current?.focus();
            }}
            onKeyDown={(event) => {
              if (
                event.key === 'Escape' ||
                (event.key === 'Enter' && event.target === search.current)
              ) {
                event.preventDefault();
                event.currentTarget.open = false;
                event.currentTarget.querySelector('summary')?.focus();
              }
            }}
          >
            <summary className="icon-btn" aria-label="Tìm workspace">
              <WorkspaceIcon name="search" />
            </summary>
            <div className="popover search-pop">
              <label htmlFor={searchId}>Tìm workspace</label>
              <div className="search-field">
                <WorkspaceIcon name="search" />
                <input
                  id={searchId}
                  ref={search}
                  type="search"
                  value={query}
                  placeholder="Nhập tên workspace…"
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
              <small>
                {hasMore ? 'Tìm trong các workspace đã tải.' : 'Tìm theo tên workspace.'}
              </small>
            </div>
          </details>
          <label className="sort-btn">
            <WorkspaceIcon name="sort" />
            <select
              aria-label="Sắp xếp workspace"
              value={descending ? 'desc' : 'asc'}
              onChange={(event) => setDescending(event.target.value === 'desc')}
            >
              <option value="asc">Tên A–Z</option>
              <option value="desc">Tên Z–A</option>
            </select>
          </label>
        </div>
      </div>
      <div className="filter-row">
        <div className="tabs" role="group" aria-label="Lọc theo vai trò">
          {(['all', 'manage', 'member'] as const).map((value) => (
            <button
              key={value}
              type="button"
              className="tab"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {value === 'all' ? 'Tất cả' : value === 'manage' ? 'Quản lý' : 'Thành viên'}
              <span className="tab-num">{counts[value]}</span>
            </button>
          ))}
        </div>
        <span className="filter-note" role="status">
          {matches.length} workspace{hasMore ? ' đã tải' : ''}
        </span>
      </div>
      {hasMore && (
        <p className="picker-pagination-hint">
          Danh sách còn trang tiếp theo. Tìm kiếm, bộ lọc và số lượng hiện chỉ áp dụng cho các
          workspace đã tải.
        </p>
      )}
      {query && (
        <div className="query-chip">
          <span>Tìm: {query}</span>
          <button type="button" aria-label="Xóa tìm kiếm" onClick={() => setQuery('')}>
            <WorkspaceIcon name="close" />
          </button>
        </div>
      )}
      <ul className="grid" aria-label="Danh sách workspace">
        {matches.map((item) => {
          const tone =
            tones[
              Array.from(item.id).reduce((sum, letter) => sum + letter.charCodeAt(0), 0) %
                tones.length
            ]!;
          return (
            <li key={item.id}>
              <Link
                className="workspace-card"
                to={`/workspaces/${item.id}`}
                aria-label={`Mở ${item.name}, ${roles[item.role]}`}
              >
                <div className="card-cover" data-tone={tone} aria-hidden="true">
                  <span className="cover-art">
                    <Cover tone={tone} />
                  </span>
                  <span className="ws-avatar">{workspaceInitials(item.name)}</span>
                </div>
                <div className="card-body">
                  <div className="card-info">
                    <strong className="ws-name" title={item.name}>
                      {item.name}
                    </strong>
                    <span className="ws-role" data-role={item.role}>
                      <WorkspaceIcon name={roleIcons[item.role]} />
                      {roles[item.role]}
                    </span>
                  </div>
                  <span className="open-arrow" aria-hidden="true">
                    <WorkspaceIcon name="arrow" />
                  </span>
                </div>
              </Link>
            </li>
          );
        })}
      </ul>
      {matches.length === 0 && (
        <div className="empty">
          <span className="empty-icon">
            <WorkspaceIcon name="search" />
          </span>
          <h3>Không tìm thấy workspace phù hợp</h3>
          <p>
            {hasMore
              ? 'Thử tải thêm workspace hoặc đổi điều kiện tìm kiếm.'
              : 'Thử từ khóa khác hoặc xóa bộ lọc.'}
          </p>
          <button
            className="btn btn-secondary"
            type="button"
            onClick={() => {
              setQuery('');
              setFilter('all');
            }}
          >
            Xóa tìm kiếm và bộ lọc
          </button>
        </div>
      )}
    </section>
  );
}

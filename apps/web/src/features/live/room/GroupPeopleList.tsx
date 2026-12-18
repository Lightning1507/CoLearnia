import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import type { EligibilityState } from '../runtime/discussionRuntime';
import { workspaceInitials } from '../../workspaces/workspace-appearance';

export type GroupPerson = NonNullable<EligibilityState['result']>['participants'][number];

/** Only eligibility metadata. Selecting a person does not change their scope. */
export function GroupPeopleList({
  people,
  label,
  children,
}: {
  people: GroupPerson[];
  label: string;
  children: (person: GroupPerson) => ReactNode;
}) {
  const [query, setQuery] = useState('');
  const id = useId();
  const matches = people.filter((person) =>
    person.displayName.toLocaleLowerCase('vi').includes(query.trim().toLocaleLowerCase('vi')),
  );
  return (
    <div className="group-people">
      {(people.length > 5 || query.length > 0) && (
        <label className="group-search mb-2!" htmlFor={id}>
          Tìm người tham gia
          <input
            id={id}
            type="search"
            value={query}
            placeholder="Nhập tên để tìm…"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      )}
      {!people.length ? (
        <p className="group-empty px-3.5! py-[22px]! text-center! border! border-dashed! border-[var(--meeting-line,#d9e0e8)]! rounded-xl! text-[var(--meeting-muted,#556377)]!">
          Chưa có thành viên.
        </p>
      ) : (
        <>
          <ul
            aria-label={label}
            className="group-people-list list-none! p-0! m-0! grid! gap-0! [&>li]:flex! [&>li]:items-center! [&>li]:gap-[9px]! [&>li]:py-2.5! [&>li]:px-0! [&>li]:m-0! [&>li]:border-b! [&>li]:border-[var(--meeting-line,#d9e0e8)]! [&>li]:min-w-0! [&>li:last-child]:border-0! max-[440px]:[&>li]:flex-wrap!"
          >
            {matches.map((person) => (
              <li key={person.participantId}>
                <span
                  className="group-person-avatar grid! place-items-center! size-[34px]! shrink-0! basis-[34px]! rounded-full! bg-[var(--meeting-hover,#edf1f7)]! text-[var(--meeting-accent,#3466d6)]! text-xs! font-bold!"
                  aria-hidden="true"
                >
                  {workspaceInitials(person.displayName)}
                </span>
                <div className="group-person-copy flex-1! grid! min-w-0! [&_strong]:wrap-anywhere! [&_strong]:font-medium! [&_small]:text-[13px]! [&_small]:text-[var(--meeting-muted,#556377)]!">
                  <strong>{person.displayName}</strong>
                  <small>{person.scope.type === 'GROUP' ? 'Đang ở nhóm' : 'Phòng chung'}</small>
                </div>
                {children(person)}
              </li>
            ))}
          </ul>
          {!matches.length && (
            <p
              role="status"
              className="group-empty px-3.5! py-[22px]! text-center! border! border-dashed! border-[var(--meeting-line,#d9e0e8)]! rounded-xl! text-[var(--meeting-muted,#556377)]!"
            >
              Không tìm thấy thành viên.
            </p>
          )}
        </>
      )}
    </div>
  );
}

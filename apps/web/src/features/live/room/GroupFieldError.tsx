import type { ReactNode } from 'react';

export function GroupFieldError({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p
      id={id}
      className="group-field-error flex! items-start! gap-[7px]! text-[13px]! leading-normal! m-0! p-0! wrap-anywhere! text-[var(--meeting-danger,#a92d40)]! [&_svg]:shrink-0! [&_svg]:basis-4! [&_svg]:mt-0.5!"
      role="alert"
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.8" />
        <path d="M12 7v6m0 3v1" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
      <span>{children}</span>
    </p>
  );
}

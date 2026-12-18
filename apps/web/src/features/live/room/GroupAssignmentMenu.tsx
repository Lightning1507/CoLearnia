import { useRef, useState } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from '../../../components/ui/dropdown-menu';

/** Local assignment editor, backed by the official shadcn Base UI menu. */
export function GroupAssignmentMenu({
  label,
  names,
  value,
  disabled,
  onChange,
}: {
  label: string;
  names: string[];
  value: number | undefined;
  disabled: boolean;
  onChange(value: number | undefined): void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [theme, setTheme] = useState('light');
  const options = names.map((name, i) => name.trim() || `Nhóm ${i + 1}`);
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open)
          setTheme(
            trigger.current
              ?.closest('[data-workspace-theme]')
              ?.getAttribute('data-workspace-theme') ?? 'light',
          );
      }}
    >
      <DropdownMenuTrigger
        ref={trigger}
        className="group-assignment-trigger w-[min(46%,156px)]! flex! items-center! justify-between! gap-2.5! text-start! text-[13px]! leading-5! [&>span]:truncate! [&>svg]:shrink-0! [&>svg]:basis-4! [&>svg]:text-[var(--meeting-muted,#556377)]! [&_svg]:fill-none! [&_path]:fill-none! max-[440px]:w-[min(100%,156px)]! max-[440px]:ml-[43px]!"
        aria-label={label}
        disabled={disabled}
      >
        <span>{value === undefined ? 'Phòng chung' : (options[value] ?? 'Phòng chung')}</span>
        <ChevronDownIcon size={16} strokeWidth={1.75} fill="none" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className="shadcn-group-menu min-w-[184px] max-w-[calc(100vw-24px)] [font-family:var(--cl-font-sans)] [--popover:#fff] [--popover-foreground:#0a0a0a] [--foreground:#0a0a0a] [--accent:#f5f5f5] [--accent-foreground:#171717] [--muted-foreground:#737373] [--border:#e5e5e5] [--destructive:#dc2626] data-[workspace-theme=dark]:[--popover:#171717] data-[workspace-theme=dark]:[--popover-foreground:#fafafa] data-[workspace-theme=dark]:[--foreground:#fafafa] data-[workspace-theme=dark]:[--accent:#262626] data-[workspace-theme=dark]:[--accent-foreground:#fafafa] data-[workspace-theme=dark]:[--muted-foreground:#a3a3a3] data-[workspace-theme=dark]:[--border:#404040] [&_[data-slot=dropdown-menu-radio-item]]:text-[13px] [&_[data-slot=dropdown-menu-radio-item]]:leading-5"
        data-workspace-theme={theme}
        align="end"
        sideOffset={6}
        aria-label={label}
      >
        <DropdownMenuRadioGroup
          value={value === undefined ? 'MAIN' : String(value)}
          onValueChange={(next) => onChange(next === 'MAIN' ? undefined : Number(next))}
        >
          <DropdownMenuRadioItem value="MAIN" disabled={disabled} closeOnClick>
            Phòng chung
          </DropdownMenuRadioItem>
          {options.map((name, index) => (
            <DropdownMenuRadioItem
              key={index}
              value={String(index)}
              disabled={disabled}
              closeOnClick
            >
              {name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

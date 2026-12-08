import { useContext } from 'react';
import { DirectNavigationContext } from './direct-navigation';
export function NavigateDirect({
  id,
  onSelect,
  children,
  selected,
}: {
  id: string;
  onSelect(id: string): void;
  children: React.ReactNode;
  selected: boolean;
}) {
  const close = useContext(DirectNavigationContext);
  return (
    <button
      type="button"
      className="channel-list-button"
      aria-current={selected ? 'page' : undefined}
      onClick={() => {
        close();
        onSelect(id);
      }}
    >
      {children}
    </button>
  );
}
export function OpenDirect({
  action,
  children,
  trigger,
}: {
  action(close: () => void): void;
  children: React.ReactNode;
  trigger: React.RefObject<HTMLButtonElement | null>;
}) {
  const close = useContext(DirectNavigationContext);
  return (
    <button
      ref={trigger}
      type="button"
      className="ws-icon-button ws-small"
      aria-label="Bắt đầu trò chuyện riêng"
      aria-haspopup="dialog"
      onClick={() => action(close)}
    >
      {children}
    </button>
  );
}

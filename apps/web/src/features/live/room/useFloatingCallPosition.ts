import { useLayoutEffect } from 'react';
import type { RefObject } from 'react';

// Position the floating view above visible composers; never touch their draft or runtime.
export function useFloatingCallPosition(ref: RefObject<HTMLElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const card = ref.current;
    if (!enabled || !card) return;
    let frame: number | undefined;
    const watched = new Set<Element>();
    const update = () => {
      const current = new Set(document.querySelectorAll('.text-composer'));
      for (const element of watched)
        if (!current.has(element)) {
          resize.unobserve(element);
          watched.delete(element);
        }
      for (const element of current)
        if (!watched.has(element)) {
          resize.observe(element);
          watched.add(element);
        }
      frame = undefined;
      const edge = 12;
      const composers = [...document.querySelectorAll('.text-composer')]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0 && r.top < innerHeight && r.bottom > 0);
      const bottom = composers.length
        ? Math.max(18, ...composers.map((r) => innerHeight - r.top + edge))
        : 18;
      const context = document.querySelector('.ws-context')?.getBoundingClientRect();
      const right = innerWidth > 1120 && context && context.width > 0 ? context.width + 18 : 20;
      card.style.setProperty(
        '--mini-bottom',
        Math.min(bottom, Math.max(edge, innerHeight - card.offsetHeight - edge)) + 'px',
      );
      card.style.setProperty('--mini-right', right + 'px');
    };
    const schedule = () => {
      if (frame === undefined) frame = requestAnimationFrame(update);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(document.documentElement);
    resize.observe(card);
    const changes = new MutationObserver(schedule);
    changes.observe(document.body, { subtree: true, childList: true });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    update();
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      resize.disconnect();
      changes.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [ref, enabled]);
}

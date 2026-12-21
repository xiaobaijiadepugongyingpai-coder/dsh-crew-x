import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { S } from '../styles';

export interface SelectOption<T extends string = string> {
  value: T;
  label?: string;
}

interface MenuCoords {
  left: number;
  top: number;
  bottom: number;
  width: number;
  up: boolean;
}

export function CustomSelect<T extends string = string>({
  value,
  options,
  onChange,
  minWidth,
  disabled = false,
  id,
}: {
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (v: T) => void;
  minWidth?: number;
  disabled?: boolean;
  id?: string;
}) {
  const [open, setOpen] = useState<MenuCoords | null>(null);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();

  const computeCoords = useCallback((): MenuCoords | null => {
    const el = triggerRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const width = Math.max(r.width, 130);
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    const left = Math.max(8, Math.min(r.left, maxLeft));
    const spaceBelow = window.innerHeight - r.bottom;
    const up = spaceBelow < 240 && r.top > spaceBelow;
    return {
      left,
      top: r.bottom + 4,
      bottom: window.innerHeight - r.top + 4,
      width,
      up,
    };
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) return;
    const coords = computeCoords();
    if (!coords) return;
    const selectedIdx = options.findIndex((o) => o.value === value);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : (options.length > 0 ? 0 : -1));
    setOpen(coords);
  }, [disabled, computeCoords, options, value]);

  const closeMenu = useCallback(() => {
    setOpen(null);
    setActiveIndex(-1);
  }, []);

  useEffect(() => {
    if (disabled && open) closeMenu();
  }, [disabled, open, closeMenu]);

  useEffect(() => {
    if (!open) return;

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      const trigger = triggerRef.current;
      if (target) {
        if (trigger?.contains(target) || menuRef.current?.contains(target)) {
          return;
        }
        // Clicking a wrapping or `for`-associated <label> synthesizes a click on
        // the trigger button; ignore its mousedown to avoid close-then-reopen bounce.
        const enclosingLabel = trigger?.closest?.('label');
        if (enclosingLabel?.contains(target)) return;
        const labels = trigger?.labels;
        if (labels) {
          for (let i = 0; i < labels.length; i += 1) {
            if (labels[i]?.contains(target)) return;
          }
        }
      }
      closeMenu();
    };

    // M-38: capture Escape at window level before React root / row-level onKeyDown
    // handlers so pressing Escape inside an open dropdown closes ONLY the dropdown
    // and never reverts the enclosing CustomTiersSection row.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        triggerRef.current?.focus();
      }
    };

    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      closeMenu();
    };

    const onResize = () => closeMenu();

    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, closeMenu]);

  const safeActiveIndex = activeIndex >= 0 && activeIndex < options.length ? activeIndex : -1;

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openMenu();
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      return;
    }
    if (options.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((idx) => (idx >= 0 && idx < options.length - 1 ? idx + 1 : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((idx) => (idx > 0 && idx < options.length ? idx - 1 : options.length - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(options.length - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const chosen = safeActiveIndex >= 0 ? options[safeActiveIndex] : undefined;
      if (chosen) onChange(chosen.value);
      closeMenu();
    } else if (e.key === 'Tab') {
      closeMenu();
    }
  };

  const current = options.find((o) => o.value === value);
  const activeOptionId = open && safeActiveIndex >= 0 ? `${listboxId}-opt-${safeActiveIndex}` : undefined;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={!!open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        aria-disabled={disabled || undefined}
        aria-activedescendant={activeOptionId}
        disabled={disabled}
        style={{
          ...S.input,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.55 : 1,
          minWidth: minWidth ?? 92,
          width: '100%',
          boxSizing: 'border-box' as const,
          justifyContent: 'space-between',
        }}
        onClick={() => {
          if (disabled) return;
          if (open) closeMenu();
          else openMenu();
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{current?.label ?? value}</span>
        <span aria-hidden="true" style={{ opacity: 0.5, fontSize: 10 }}>▾</span>
      </button>
      {open && !disabled && createPortal(
        <div
          ref={menuRef}
          id={listboxId}
          role="listbox"
          style={{
            position: 'fixed', left: open.left, ...(open.up ? { bottom: open.bottom } : { top: open.top }),
            minWidth: open.width, zIndex: 9999, background: 'Canvas', color: 'CanvasText',
            border: '1px solid rgba(128,128,128,0.3)', borderRadius: 8,
            boxShadow: '0 8px 28px rgba(0,0,0,0.22)', padding: 4, maxHeight: 240, overflowY: 'auto',
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {options.map((o, idx) => {
            const isSelected = o.value === value;
            const isActive = idx === safeActiveIndex;
            return (
              <div
                key={o.value}
                id={`${listboxId}-opt-${idx}`}
                role="option"
                aria-selected={isSelected}
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onClick={(e) => { e.stopPropagation(); onChange(o.value); closeMenu(); triggerRef.current?.focus(); }}
                style={{
                  padding: '5px 10px', borderRadius: 5, cursor: 'pointer', fontSize: 12.5, whiteSpace: 'nowrap',
                  background: isActive ? 'rgba(128,128,128,0.24)' : (isSelected ? 'rgba(128,128,128,0.16)' : 'transparent'),
                  display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center',
                }}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseLeave={() => setActiveIndex(options.findIndex((item) => item.value === value))}
              >
                <span>{o.label ?? o.value}</span>
                {isSelected && <span aria-hidden="true" style={{ opacity: 0.6, fontSize: 11 }}>✓</span>}
              </div>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}

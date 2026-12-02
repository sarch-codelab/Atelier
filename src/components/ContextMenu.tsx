import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export type ContextMenuItem =
  | {
      label: string;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    }
  | { separator: true };

type MenuState = {
  x: number;
  y: number;
  header?: string;
  items: ContextMenuItem[];
};

type MenuTrigger = {
  clientX: number;
  clientY: number;
  preventDefault?: () => void;
  stopPropagation?: () => void;
};

/**
 * Un solo sumidero: el host montado en App escucha acá. Evita context y
 * prop drilling para algo que es, por definición, global y efímero.
 */
let sink: ((state: MenuState) => void) | null = null;

export function openContextMenu(trigger: MenuTrigger, items: ContextMenuItem[], header?: string) {
  trigger.preventDefault?.();
  trigger.stopPropagation?.();
  if (!items.length) return;
  sink?.({ x: trigger.clientX, y: trigger.clientY, items, header });
}

function isTextField(target: EventTarget | null): HTMLInputElement | HTMLTextAreaElement | null {
  if (!(target instanceof HTMLElement)) return null;
  const field = target.closest('input, textarea');
  if (!(field instanceof HTMLInputElement) && !(field instanceof HTMLTextAreaElement)) return null;
  if (field.disabled || field.readOnly) return null;
  if (field instanceof HTMLInputElement && ['checkbox', 'radio', 'range', 'color', 'file'].includes(field.type)) {
    return null;
  }
  return field;
}

function setFieldValue(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function replaceSelection(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? start;
  setFieldValue(field, field.value.slice(0, start) + text + field.value.slice(end));
  const caret = start + text.length;
  field.setSelectionRange(caret, caret);
  field.focus();
}

const copyText = (text: string) => {
  if (!text) return;
  void navigator.clipboard?.writeText(text).catch(() => {});
};

function clipboardItems(field: HTMLInputElement | HTMLTextAreaElement): ContextMenuItem[] {
  const start = field.selectionStart ?? 0;
  const end = field.selectionEnd ?? 0;
  const selected = field.value.slice(start, end);
  const secret = field instanceof HTMLInputElement && field.type === 'password';
  const items: ContextMenuItem[] = [];

  // En un campo de contraseña el portapapeles solo puede pegar: copiar el
  // secreto desde un menú es una fuga que nadie pidió.
  if (!secret) {
    items.push({
      label: 'Cortar',
      shortcut: 'Ctrl+X',
      disabled: !selected,
      onSelect: () => {
        copyText(selected);
        replaceSelection(field, '');
      },
    });
    items.push({ label: 'Copiar', shortcut: 'Ctrl+C', disabled: !selected, onSelect: () => copyText(selected) });
  }
  items.push({
    label: 'Pegar',
    shortcut: 'Ctrl+V',
    onSelect: () => {
      void navigator.clipboard
        ?.readText()
        .then((text) => replaceSelection(field, text))
        .catch(() => {});
      field.focus();
    },
  });
  items.push({ separator: true });
  items.push({ label: 'Seleccionar todo', shortcut: 'Ctrl+A', onSelect: () => field.select() });

  return items;
}

export function ContextMenuHost() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    sink = setMenu;
    return () => {
      if (sink === setMenu) sink = null;
    };
  }, []);

  /**
   * Menú por defecto: campos de texto y selección. Los componentes con
   * acciones propias marcan su zona con `data-ctx` y abren el suyo, para que
   * el menú del campo no pise el de la fila.
   */
  useEffect(() => {
    const handler = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-ctx]')) return;
      event.preventDefault();
      const field = isTextField(target);
      if (field) {
        openContextMenu(event, clipboardItems(field), field.tagName === 'TEXTAREA' ? 'Texto' : 'Campo');
        return;
      }
      const selected = window.getSelection()?.toString() ?? '';
      if (selected) {
        openContextMenu(event, [{ label: 'Copiar', shortcut: 'Ctrl+C', onSelect: () => copyText(selected) }]);
        return;
      }
      setMenu(null);
    };
    window.addEventListener('contextmenu', handler);
    return () => window.removeEventListener('contextmenu', handler);
  }, []);

  useLayoutEffect(() => {
    if (!menu || !ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(menu.x, window.innerWidth - rect.width - 8)),
      top: Math.max(8, Math.min(menu.y, window.innerHeight - rect.height - 8)),
    });
    ref.current.querySelector<HTMLButtonElement>('.ctx-item:not(:disabled)')?.focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  if (!menu) return null;

  const move = (direction: 1 | -1) => {
    const nodes = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('.ctx-item:not(:disabled)') || []);
    if (!nodes.length) return;
    const current = nodes.indexOf(document.activeElement as HTMLButtonElement);
    const next = current === -1 ? 0 : (current + direction + nodes.length) % nodes.length;
    nodes[next].focus({ preventScroll: true });
  };

  return (
    <>
      <div className="ctx-scrim" onPointerDown={() => setMenu(null)} onContextMenu={(event) => event.preventDefault()} />
      <div
        className="ctx-menu"
        role="menu"
        aria-label={menu.header || 'Menú contextual'}
        ref={ref}
        style={{ left: pos.left, top: pos.top }}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            move(event.key === 'ArrowDown' ? 1 : -1);
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            setMenu(null);
          }
          event.stopPropagation();
        }}
      >
        {menu.header && <div className="ctx-head">{menu.header}</div>}
        {menu.items.map((item, index) =>
          'separator' in item ? (
            <div key={`sep-${index}`} className="ctx-sep" role="separator" />
          ) : (
            <button
              key={`${item.label}-${index}`}
              type="button"
              role="menuitem"
              className={`ctx-item ${item.danger ? 'is-danger' : ''}`}
              disabled={item.disabled}
              onClick={() => {
                setMenu(null);
                item.onSelect();
              }}
            >
              <span>{item.label}</span>
              {item.shortcut && <em>{item.shortcut}</em>}
            </button>
          ),
        )}
      </div>
    </>
  );
}

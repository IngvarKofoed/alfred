import { useEffect, useRef, useState } from 'react';

/** X11 keysyms for keys a phone keyboard doesn't type as text. */
export const KEYS = {
  BackSpace: 0xff08,
  Tab: 0xff09,
  Return: 0xff0d,
  Escape: 0xff1b,
  Left: 0xff51,
  Up: 0xff52,
  Right: 0xff53,
  Down: 0xff54,
  Page_Up: 0xff55,
  Page_Down: 0xff56,
} as const;

/** The keysym of a typed character: Latin-1 as itself, anything else as 0x01000000 + code point. */
export function keysymOf(char: string): number {
  if (char === '\n') return KEYS.Return;
  if (char === '\t') return KEYS.Tab;
  const cp = char.codePointAt(0)!;
  return cp < 0x100 ? cp : 0x01000000 + cp;
}

/**
 * What to send when a text field changes from `before` to `after`: Backspaces for the characters
 * removed from the end, then the characters added. Phone keyboards report text through `input`
 * events (with autocorrect rewriting words), not through reliable key events, so the field's
 * value is compared instead.
 */
export function diffKeys(before: string, after: string): number[] {
  const a = Array.from(before);
  const b = Array.from(after);
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  return [...Array<number>(a.length - same).fill(KEYS.BackSpace), ...b.slice(same).map(keysymOf)];
}

/**
 * A field kept non-empty, so a Backspace on "nothing" still deletes something we can see.
 * A space, not a zero-width character: some keyboards skip those.
 */
const SENTINEL = ' ';
/** The field is emptied (back to the sentinel) past this length, so it never grows. */
const MAX_LENGTH = 64;

/** The key row, in order; Done follows it. */
export const SPECIAL: { label: string; keysym: number }[] = [
  { label: 'Esc', keysym: KEYS.Escape },
  { label: 'Tab', keysym: KEYS.Tab },
  { label: 'PgUp', keysym: KEYS.Page_Up },
  { label: 'PgDn', keysym: KEYS.Page_Down },
  { label: '←', keysym: KEYS.Left },
  { label: '↑', keysym: KEYS.Up },
  { label: '↓', keysym: KEYS.Down },
  { label: '→', keysym: KEYS.Right },
  { label: '⌫', keysym: KEYS.BackSpace },
  { label: 'Enter', keysym: KEYS.Return },
];

type Props = {
  /** Sends one key press and release to the browser; false when there was no connection to send it on. */
  send: (keysym: number) => boolean;
  /** Told when the keyboard opens or closes, so the picture stops taking the focus meanwhile. */
  onOpenChange?: (open: boolean) => void;
};

/**
 * Typing on a phone during takeover: noVNC opens no on-screen keyboard, so a hidden text field
 * does, and what is typed into it goes to the browser as key presses.
 */
export function MobileKeyboard({ send, onOpenChange }: Props) {
  const field = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const last = useRef(SENTINEL);
  const [open, setOpenState] = useState(false);
  const setOpen = (value: boolean) => {
    setOpenState(value);
    onOpenChange?.(value);
  };

  const reset = () => {
    if (field.current) field.current.value = SENTINEL;
    last.current = SENTINEL;
  };
  useEffect(reset, []);

  // A tap on the page while typing can move the browser's caret or focus to another field: the
  // field's text no longer matches what the browser holds, so start afresh.
  useEffect(() => {
    if (!open) return;
    const onTap = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) reset();
    };
    document.addEventListener('pointerdown', onTap, { capture: true });
    return () => document.removeEventListener('pointerdown', onTap, { capture: true });
  }, [open]);

  const onInput = () => {
    const el = field.current!;
    // While a keyboard builds a word (composition), each change is sent as it comes: a rewritten
    // word shows up as Backspaces and the new letters, which ends in the same text.
    // A key that couldn't be sent (no connection) leaves the field ahead of the browser: start afresh.
    if (!diffKeys(last.current, el.value).every((keysym) => send(keysym))) return reset();
    last.current = el.value;
    if (el.value.length === 0 || el.value.length > MAX_LENGTH || el.value.includes('\n')) reset();
  };

  // Enter on keyboards that don't type a newline into a textarea, as a keydown.
  const onKeyDown = (e: React.KeyboardEvent) => {
    // Not while composing: there Enter confirms the word, which arrives as input.
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send(KEYS.Return);
      reset();
    }
  };

  // Always opens, even when it thinks it's open: Android's back key hides the keyboard without
  // blurring the field. Blur, then focus, inside the tap itself (phones open the keyboard only for
  // a user gesture). Done hides it.
  const show = () => {
    reset();
    field.current?.blur();
    field.current?.focus();
    setOpen(true);
  };
  const hide = () => {
    field.current?.blur();
    setOpen(false);
  };

  return (
    <div className="mobile-keyboard" ref={box}>
      <textarea
        ref={field}
        className="mobile-keyboard-field"
        aria-label="Type into the browser"
        autoCapitalize="off"
        // No rewriting of what is typed (sign-ins), and on Android no suggestions learned from it.
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        onInput={onInput}
        onKeyDown={onKeyDown}
        onBlur={() => setOpen(false)}
      />
      <button type="button" onPointerDown={(e) => e.preventDefault()} onClick={show}>
        Keyboard
      </button>
      {open && (
        <div className="mobile-keys" role="group" aria-label="Special keys">
          {SPECIAL.map((k) => (
            // preventDefault on pointerdown keeps the focus, and so the keyboard, in the field.
            <button
              key={k.label}
              type="button"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                // The browser's caret or focus may now be elsewhere: the field's text no longer matches it.
                send(k.keysym);
                reset();
              }}
            >
              {k.label}
            </button>
          ))}
          <button type="button" onPointerDown={(e) => e.preventDefault()} onClick={hide}>
            Done
          </button>
        </div>
      )}
    </div>
  );
}

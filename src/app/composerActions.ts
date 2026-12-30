import type { PointerEvent } from "react";

// Blurring the editor can resize the phone viewport before the browser
// dispatches click. Keep the controls in place through the tap. The click
// still owns the action, including keyboard and assistive activation.
export function keepComposerFocus(event: PointerEvent<HTMLElement>) {
  if (event.pointerType !== "touch" || !event.isPrimary || event.button !== 0) return;
  const active = event.currentTarget.ownerDocument.activeElement;
  if (!active?.matches("textarea, input:not([type]), input[type=text], [contenteditable=true]") ||
      !event.currentTarget.contains(active)) return;
  if (event.target instanceof Element &&
      event.target.closest("button, summary, a, input[type=checkbox], label:has(input[type=checkbox])")) {
    event.preventDefault();
  }
}

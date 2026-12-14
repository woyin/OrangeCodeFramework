import { nextTick, type Ref } from "vue";

/** One form control whose validation message must stay reachable from the keyboard. */
export interface FocusTarget {
  key: string;
  input: Ref<HTMLElement | null>;
}

/**
 * Recovers focus after an invalid submit: the first invalid control in document order, or
 * the form's alert surface when no field is known to be at fault. Nothing is focused when
 * both are absent, because a blind move would hide which field the message is about. The
 * surface needs tabindex="-1" to accept focus without joining the tab order.
 */
export async function focusFirstInvalid(
  targets: readonly FocusTarget[],
  invalidKeys: readonly string[],
  surface: Ref<HTMLElement | null>,
): Promise<void> {
  // The alert element only exists once the rendered error state is patched in.
  await nextTick();
  const firstInvalid = targets.find((target) => invalidKeys.includes(target.key));
  (firstInvalid?.input.value ?? surface.value)?.focus();
}

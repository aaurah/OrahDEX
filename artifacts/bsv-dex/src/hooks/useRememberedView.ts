import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { readViewChoice, rememberViewChoice } from "@/lib/navigationMemory";

/** For non-sensitive view choices only. Never use for approvals or transactions. */
export function useRememberedView<T extends string | null>(
  key: string, initial: T, allowed: readonly T[], explicit?: T,
): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => explicit !== undefined ? explicit : readViewChoice(key, initial, allowed));
  const current = useRef(value);
  const update: Dispatch<SetStateAction<T>> = useCallback(next => {
    const resolved = typeof next === "function" ? next(current.current) : next;
    if (!allowed.includes(resolved)) return;
    current.current = resolved;
    rememberViewChoice(key, resolved);
    setValue(resolved);
  }, [key, allowed]);
  useEffect(() => {
    if (explicit !== undefined) {
      current.current = explicit;
      setValue(explicit);
      rememberViewChoice(key, explicit);
    }
  }, [key, explicit]);
  return [value, update];
}
